// Run in a disposable agent image:
// docker run --rm --init --network none -i IMAGE node < agent-container/test-browser-preview.cjs
const assert = require('node:assert/strict')
const { on, once } = require('node:events')
const { createServer } = require('node:http')
const sharp = require('sharp')
const WebSocket = require('ws')
const { SessionManager } = require('./dist/session-manager')

async function run() {
  const active = Promise.withResolvers()
  const imageRequested = Promise.withResolvers()
  const broadcast = SessionManager.prototype.broadcast
  SessionManager.prototype.broadcast = function (id, event) {
    if (id === 'preview' && event.type === 'browser_active' && event.active) active.resolve()
    return broadcast.call(this, id, event)
  }
  require('./dist/server')

  const site = createServer((req, res) => {
    if (req.url === '/slow.png') {
      imageRequested.resolve(res)
      return
    }
    res.setHeader('content-type', 'text/html')
    res.end('<body style="background:lime"><button>Ready</button><img src="/slow.png">')
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')

  function open(sessionId, url) {
    return fetch('http://127.0.0.1:3000/browser/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, url, location: 'container' }),
    }).then(res => res.json())
  }

  // Another session already has a tab. Only the new session's tab paints green.
  assert.equal((await open('other', 'data:text/html,<body style="background:red">Other')).success, true)
  const opening = open('preview', `http://127.0.0.1:${site.address().port}/`)
  const image = await imageRequested.promise
  let completed = false
  opening.then(() => { completed = true })
  await Promise.race([
    active.promise,
    opening.then(result => assert.fail(`open finished before browser_active: ${JSON.stringify(result)}`)),
  ])
  const viewer = new WebSocket('ws://127.0.0.1:3000/browser/stream?sessionId=preview')
  for await (const [bytes, binary] of on(viewer, 'message')) {
    if (!binary) continue
    const [r, g, b] = await sharp(bytes).extract({ left: 50, top: 50, width: 1, height: 1 }).raw().toBuffer()
    if (g > 220 && r < 30 && b < 30) break
  }
  assert.equal(completed, false, 'the preview must show this page before open finishes')
  image.writeHead(204).end()
  assert.equal((await opening).success, true)
  viewer.close()
  console.log('PASS: received browser_active and a frame of the new tab while navigation was pending')
}

const deadline = setTimeout(() => { console.error('Timed out waiting for the preview'); process.exit(1) }, 45_000)
run().then(() => { clearTimeout(deadline); process.exit(0) }, error => { console.error(error); process.exit(1) })
