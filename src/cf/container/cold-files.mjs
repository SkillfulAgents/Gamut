// Files that a start leaves in the store ("cold" files) still show at their paths in /workspace.
// This serves them read-only over WebDAV from the file list of the start, rclone mounts that, and
// the kernel lays the local disk over the mount (overlayfs), so the agent sees one /workspace:
// a cold file's bytes come from the store when it is read, and every write lands on the local disk.
// The list is fixed for the life of the mount: overlayfs needs the files under it to stay as they are.
import fs from 'node:fs'
import http from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { Readable, pipeline } from 'node:stream'
import { promisify } from 'node:util'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

// Dockerfile makes these folders and names them in the /workspace line of /etc/fstab.
const DIR = '/var/lib/gamut/cold'
const MOUNT_MS = 20_000
// Bytes of cold files that rclone keeps on the local disk after a read.
const CACHE_MAX = '1G'

const escapeXml = (text) => text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])

/** What an HTTP Range header asks of a file of `size` bytes: its first and last byte, null for the whole file. */
function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!match || (match[1] === '' && match[2] === '')) return null
  if (match[1] === '') return { start: Math.max(size - Number(match[2]), 0), end: size - 1 }
  return { start: Number(match[1]), end: match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1) }
}

/**
 * The request handler of a read-only WebDAV server for `files` (entries of the saved file list),
 * as rclone's client speaks it: PROPFIND of a path or a folder's children, and GET of a file,
 * whole or by range, from `store`.
 */
export function coldFilesHandler({ files, store, fetch = globalThis.fetch }) {
  const byPath = new Map(files.map((file) => [file.path, file]))
  // Folder -> the paths right under it. A file's folders exist because the file does.
  const children = new Map([['', new Set()]])
  for (const file of files) {
    for (let child = file.path; child !== ''; ) {
      const parent = child.slice(0, Math.max(child.lastIndexOf('/'), 0))
      const known = children.has(parent)
      if (!known) children.set(parent, new Set())
      children.get(parent).add(child)
      if (known) break
      child = parent
    }
  }
  const prop = (rel) => {
    const file = byPath.get(rel)
    const href = `/${rel.split('/').map(encodeURIComponent).join('/')}${file || rel === '' ? '' : '/'}`
    const props = file
      ? `<d:resourcetype/><d:getcontentlength>${file.size}</d:getcontentlength><d:getlastmodified>${new Date(file.mtimeMs ?? 0).toUTCString()}</d:getlastmodified>`
      : '<d:resourcetype><d:collection/></d:resourcetype>'
    return `<d:response><d:href>${escapeXml(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  }

  return async (req, res) => {
    try {
      const rel = decodeURIComponent(new URL(req.url, 'http://local').pathname).replace(/^\/+|\/+$/g, '')
      const file = byPath.get(rel)
      if (!file && !children.has(rel)) return res.writeHead(404).end()
      if (req.method === 'PROPFIND') {
        const listed = [rel, ...(req.headers.depth === '0' ? [] : (children.get(rel) ?? []))]
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' })
        return res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${listed.map(prop).join('')}</d:multistatus>`)
      }
      if ((req.method !== 'GET' && req.method !== 'HEAD') || !file) return res.writeHead(405).end()
      const range = byteRange(req.headers.range, file.size)
      if (range && range.start > range.end) return res.writeHead(416, { 'content-range': `bytes */${file.size}` }).end()
      const headers = { 'accept-ranges': 'bytes', 'content-length': String(range ? range.end - range.start + 1 : file.size) }
      if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${file.size}`
      if (req.method === 'HEAD') return res.writeHead(200, headers).end()
      const stored = await fetch(`${store}/blobs/${file.hash}`, range ? { headers: { range: `bytes=${range.start}-${range.end}` } } : undefined)
      // A store that answers a range with the whole file would hand the reader the wrong bytes.
      if (stored.status !== (range ? 206 : 200) || !stored.body) {
        await stored.body?.cancel()
        return res.writeHead(stored.status === 404 ? 404 : 502).end()
      }
      res.writeHead(range ? 206 : 200, headers)
      // When the reader (rclone) drops the response early, pipeline destroys the source, which
      // cancels the store body and its Worker and R2 read; a bare pipe() would leave them open.
      pipeline(Readable.fromWeb(stored.body), res, (error) => {
        if (error) res.destroy()
      })
    } catch (error) {
      console.error('[cold-files] request failed:', error)
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    }
  }
}

/**
 * Shows `files` under `workspace` without their bytes on the local disk. Once it returns, the
 * workspace is the local disk laid over the cold files: a restore of the other files, and the
 * agent, write through it. Meant to run once, on a workspace that is still empty.
 */
export async function mountColdFiles({ files, workspace, store }) {
  // The server runs on a thread of its own: a blocking file call of this thread on a cold path
  // (the folder watches make them) waits for rclone, which may wait for the server.
  const worker = new Worker(import.meta.filename, { workerData: { files, store } })
  const port = await new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject))
  const unmounted = (await fs.promises.stat(`${DIR}/files`)).dev
  const rclone = spawn('rclone', [
    'mount2', ':webdav:', `${DIR}/files`,
    '--webdav-url', `http://127.0.0.1:${port}`,
    // The kernel reads the files for the overlay as root, and rclone runs as the agent's user.
    '--read-only', '--allow-other',
    '--vfs-cache-mode', 'full', '--vfs-cache-max-size', CACHE_MAX, '--cache-dir', `${DIR}/cache`,
    // The list never changes, so nothing is asked twice.
    '--dir-cache-time', '8760h', '--attr-timeout', '1h',
    '--file-perms', '0644', '--dir-perms', '0755',
  ], { stdio: ['ignore', 'inherit', 'inherit'] })
  const exited = new Promise((_, reject) => {
    rclone.once('error', reject)
    rclone.once('exit', (code) => reject(new Error(`rclone exited with code ${code}`)))
  })
  exited.catch(() => {})
  const mounted = (async () => {
    for (const deadline = Date.now() + MOUNT_MS; (await fs.promises.stat(`${DIR}/files`)).dev === unmounted; ) {
      if (Date.now() > deadline) throw new Error('the mount of the cold files timed out')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })()
  await Promise.race([mounted, exited])
  // The /workspace line of /etc/fstab lets the agent's user make this one mount.
  await promisify(execFile)('mount', [workspace])
}

// As the thread mountColdFiles starts: serve the files, and say on which port.
if (!isMainThread && workerData?.files) {
  const server = http.createServer(coldFilesHandler(workerData))
  server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port))
}
