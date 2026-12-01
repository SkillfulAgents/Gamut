// Run by test-browser-integration.sh inside the running agent container.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { createBrowserTools } = require('./dist/tools/browser')

async function run() {
  const site = createServer((req, res) => {
    if (req.url === '/image') return // held until the test closes the site
    if (req.url === '/go') return res.writeHead(302, { location: '/landing' }).end()
    res.setHeader('content-type', 'text/html')
    res.end(req.url === '/landing'
      ? '<title>Landing</title><button>Continue</button><img src="/image">'
      : '<title>Previous document</title>')
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const base = `http://127.0.0.1:${site.address().port}`
  const tools = createBrowserTools(() => 'load-timeout')
  const call = (name, args) => tools.find(tool => tool.name === name).handler(args)
  const open = path => call('browser_open', { url: base + path, location: 'container' })
  try {
    assert.equal((await open('/before')).isError, undefined)
    const result = await open('/go')
    const text = result.content[0].text
    assert.equal(result.isError, undefined, text)
    assert.match(text, /timed out after 25s/)
    assert.ok(text.includes(base + '/landing'))
    assert.match(text, /HTTP 200/)
    assert.match(text, /1 visible control/)
    assert.match(text, /page still interactive/)
    const snapshot = await call('browser_snapshot', {})
    assert.match(snapshot.content[0].text, /button "Continue"/)
  } finally {
    site.closeAllConnections()
    await new Promise(resolve => site.close(resolve))
  }

  const failed = await open('/offline')
  assert.equal(failed.isError, true)
  assert.match(failed.content[0].text, /ERR_CONNECTION_REFUSED/)
  await call('browser_close', {})
  console.log('PASS: a readable landing was available after the load deadline and a refused connection was reported as an error')
}

run().catch(error => { console.error(error); process.exit(1) })
