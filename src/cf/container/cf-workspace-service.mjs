// What the cf-workspace-server serves in the agent's Cloudflare Container: it restores and saves
// /workspace, launches the agent, and adds to the end of a file for the agent's actor. The
// container's disk is empty on every start, so AgentDurableObject (src/cf/objects/cloudflare-agent.ts)
// restores /workspace through here, then launches the agent. Files live in R2, one object per
// file at its path, reached at the store (http://workspace.internal, served in the Worker).
// cf-workspace-server.mjs runs this in the container; nothing here starts by itself, so a test can run it
// on a folder and a store of its own.
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { inPool, scan, seen, seenFolder, seenLink, unchanged, watchTree } from './workspace-scan.mjs'

// Top-level folders that are rebuilt, not kept.
const EXCLUDED = new Set(['.bun-cache'])
// Changes are saved in batches, this long after the first change of a batch.
const BATCH_MS = 2_000
// A batch that failed is tried again after a wait that doubles up to this.
const RETRY_MAX_MS = 60_000
// A folder that cannot be watched is scanned this often instead.
const POLL_MS = 30_000
// On a stop: how long the agent gets to exit before it is killed, and how long the last save may take.
const AGENT_EXIT_MS = 10_000
const LAST_SAVE_MS = 5 * 60_000
const LAST_SAVE_TRIES = 3

const end = (res, status, text) => res.writeHead(status, { 'content-type': 'text/plain' }).end(text)
const json = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
const readJson = async (req) => JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'))
// The store removes at most this many entries in one request, as R2 does.
const REMOVE_BATCH = 1000
const urlPath = (rel) => rel.split('/').map(encodeURIComponent).join('/')
const parent = (rel) => rel.slice(0, Math.max(rel.lastIndexOf('/'), 0))

/**
 * `workspace` is the folder restored and saved, `store` the origin its files go to.
 * `launch` starts the agent and returns its process, and `exit` ends this one. A test passes its
 * own `fetch` as the store and a short `batchMs`. `mountCold` shows files in the workspace without
 * copying them (cold-files.mjs).
 */
export function createWorkspaceService({ workspace: WORKSPACE, store: STORE, launch, exit, mountCold, fetch = globalThis.fetch, batchMs = BATCH_MS }) {
  let agent = null
  // Set once the container is told to stop: the agent's exit then waits for the last changes to be saved.
  let stopping = false
  let flushChanges = async () => {}
  let saveAll = async () => ({ stored: 0, removed: 0 })
  let stopWatching = () => {}
  // path -> what the store holds there, as this container restored or last saved it (workspace-scan.mjs seen*).
  const saved = new Map()
  // Paths of the files this start left in the store. The mount reads each one's object there for
  // as long as the container runs, also after the agent moves or replaces the file, so the object
  // stays as it is: a change at such a path is held beside it, until the container is gone.
  const cold = new Set()
  let coldMounted = false

  // A folder above a saved entry is a saved entry too, so that what was under a path is found from the path's own entry.
  function remember(rel, entry) {
    saved.set(rel, entry)
    for (let above = parent(rel); above && saved.get(above)?.kind !== 'dir'; above = parent(above)) saved.set(above, seenFolder(null))
  }

  // Returns the paths whose bytes the store does not have: those files are left out, so one lost file does not keep the agent from starting.
  async function restore(entries) {
    const missing = []
    await inPool(entries, async (entry) => {
      const abs = path.join(WORKSPACE, entry.path)
      const kind = entry.kind ?? 'file'
      if (kind === 'dir') {
        await fs.promises.mkdir(abs, { recursive: true, mode: entry.mode })
        // A folder made earlier as a file's parent has the default mode, which mkdir leaves as it is.
        await fs.promises.chmod(abs, entry.mode)
        return remember(entry.path, seenFolder(entry.mode))
      }
      await fs.promises.mkdir(path.dirname(abs), { recursive: true })
      if (kind === 'symlink') {
        // A restore tried again finds the link it made the first time.
        await fs.promises.rm(abs, { force: true })
        await fs.promises.symlink(entry.target, abs)
        return remember(entry.path, seenLink(entry.target))
      }
      const response = await fetch(`${STORE}/files/${urlPath(entry.path)}`)
      if (response.status === 404) {
        await response.body?.cancel()
        missing.push(entry.path)
        return
      }
      if (!response.ok) throw new Error(`file ${entry.path}: ${response.status}`)
      await fs.promises.writeFile(abs, Readable.fromWeb(response.body))
      await fs.promises.chmod(abs, entry.mode)
      // The time it was last changed, not the time of this restore: tools and the file list compare it.
      if (entry.mtimeMs) await fs.promises.utimes(abs, new Date(), new Date(entry.mtimeMs))
      remember(entry.path, seen(await fs.promises.stat(abs)))
    })
    return missing
  }

  // Leaves these files in the store: they show in the workspace, and their bytes are read when used.
  // Each counts as saved the way it shows, so a save does not read it. A file's saved mode and time
  // are set only where the mount shows another: it shows one mode for every file, and times in whole
  // seconds. Setting them copies no bytes, but it makes the file's entry on the local disk, and a
  // change that then fails for lack of space leaves the bytes it had copied there.
  async function keepCold(entries) {
    if (!coldMounted) await mountCold(entries)
    coldMounted = true
    await inPool(entries, async (entry) => {
      const abs = path.join(WORKSPACE, entry.path)
      const shown = await fs.promises.stat(abs)
      const otherMode = (shown.mode & 0o777) !== entry.mode
      const otherTime = !!entry.mtimeMs && Math.floor(shown.mtimeMs / 1000) !== Math.floor(entry.mtimeMs / 1000)
      if (otherMode) await fs.promises.chmod(abs, entry.mode)
      if (otherTime) await fs.promises.utimes(abs, new Date(), new Date(entry.mtimeMs))
      cold.add(entry.path)
      remember(entry.path, seen(otherMode || otherTime ? await fs.promises.stat(abs) : shown))
    })
  }

  // A cold file's object is the one at its path: a folder there has a key of its own.
  const held = (rel, entry) => cold.has(rel) && entry.kind !== 'dir'
  const place = (rel, entry) => `${STORE}/${held(rel, entry) ? 'held' : 'files'}/${urlPath(rel)}${entry.kind === 'dir' ? '/' : ''}`

  // Stores what a look found at `rel`. 'ok'; 'changed' when the file is no longer as the look
  // found it; 'refused' when the store cannot hold the entry (a path longer than an R2 key).
  async function put(rel, entry) {
    let request = { headers: { 'x-mode': entry.mode?.toString(8) } }
    if (entry.kind === 'symlink') request = { headers: { 'x-link': encodeURIComponent(entry.target) } }
    if (entry.kind === 'file') {
      request.headers['x-mtime'] = String(Math.round(entry.mtimeMs))
      request.headers['x-content-length'] = String(entry.size)
      // Only the bytes the look found, streamed: a file that is added to meanwhile (a session's
      // transcript) is saved as it was, and whole with the next batch.
      if (entry.size > 0) Object.assign(request, { body: Readable.toWeb(fs.createReadStream(path.join(WORKSPACE, rel), { end: entry.size - 1 })), duplex: 'half' })
    }
    const response = await fetch(place(rel, entry), { method: 'PUT', ...request })
    await response.body?.cancel()
    if (response.status === 409) return 'changed'
    if (response.status === 400) {
      console.error(`[cf-workspace-server] the store cannot hold ${rel}, so it is not saved`)
      return 'refused'
    }
    if (!response.ok) throw new Error(`saving ${rel}: ${response.status}`)
    return 'ok'
  }

  // Removes saved entries from the store, and holds the removal of a cold file.
  async function remove(entries) {
    const keys = []
    await inPool(entries, async ([rel, entry]) => {
      if (!held(rel, entry)) return keys.push(entry.kind === 'dir' ? `${rel}/` : rel)
      const response = await fetch(place(rel, entry), { method: 'PUT', headers: { 'x-removed': '1' } })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`holding the removal of ${rel}: ${response.status}`)
    })
    for (let i = 0; i < keys.length; i += REMOVE_BATCH) {
      const response = await fetch(`${STORE}/remove`, { method: 'POST', body: JSON.stringify({ keys: keys.slice(i, i + REMOVE_BATCH) }) })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`removing saved files: ${response.status}`)
    }
    for (const [rel] of entries) saved.delete(rel)
  }

  // The saved entries at `rel` and, when a folder is saved there, under it.
  function savedAt(rel) {
    if (!rel) return saved
    const at = new Map()
    const entry = saved.get(rel)
    if (entry) at.set(rel, entry)
    if (entry?.kind === 'dir') for (const [p, e] of saved) if (p.startsWith(`${rel}/`)) at.set(p, e)
    return at
  }

  // Saves what differs between the workspace and the store, at these paths and under them ('' is
  // the whole workspace). A changed path is looked through whole: a folder moved in brings files no
  // event names, and a folder nobody watches is looked through every time. Returns how many
  // entries it stored and removed.
  async function saveBatch(paths, again) {
    const stores = new Map()
    // Saved entries that are in the way of one to store (a file where a folder is now, what was
    // under a folder that is a file now) go first, and those of what left the workspace go last:
    // a moved file is in the store at its new path before it leaves its old one.
    const inTheWay = new Map()
    const gone = new Map()
    for (const rel of paths) {
      const now = await scan(WORKSPACE, EXCLUDED, rel)
      const underFile = (p) => {
        for (let above = parent(p); above; above = parent(above)) if (now.has(above)) return now.get(above).kind !== 'dir'
        return false
      }
      for (const [p, entry] of now) if (!unchanged(saved.get(p), entry)) stores.set(p, entry)
      for (const [p, entry] of savedAt(rel)) {
        const current = now.get(p)
        // Stored again at the same key, or as it was.
        if (current && (current.kind === 'dir') === (entry.kind === 'dir')) continue
        ;(current || underFile(p) ? inTheWay : gone).set(p, entry)
      }
    }
    // A file or link saved above a path to store is a folder now, also when no event named it.
    for (const p of stores.keys()) {
      // Back since an earlier look of this batch found it gone.
      gone.delete(p)
      for (let above = parent(p); above && saved.get(above)?.kind !== 'dir'; above = parent(above)) {
        if (saved.has(above) && !stores.has(above)) inTheWay.set(above, saved.get(above))
      }
    }
    await remove([...inTheWay])
    let stored = 0
    let changed = 0
    await inPool([...stores], async ([rel, entry]) => {
      // A file removed since the look is saved, as removed, with the next batch.
      const outcome = await put(rel, entry).catch((error) => ((error.code ?? error.cause?.code) === 'ENOENT' ? 'changed' : Promise.reject(error)))
      if (outcome === 'changed') {
        changed++
        return again(rel)
      }
      remember(rel, entry)
      if (outcome === 'ok') stored++
    })
    // A file that changed while it was uploaded is saved with the next batch, and so is what left
    // the workspace: the file may be one that moved from there.
    if (changed > 0) {
      for (const rel of gone.keys()) again(rel)
      return { stored, removed: inTheWay.size }
    }
    await remove([...gone])
    return { stored, removed: inTheWay.size + gone.size }
  }

  // Saves each change a moment after it happens, so a crash loses seconds of work. Batches go one at a time.
  // Returns a flush that saves what is still waiting at once, for a stop.
  function saveChanges() {
    const changed = new Set()
    let timer = null
    let saving = Promise.resolve()
    let wait = batchMs
    const mark = (rel) => {
      changed.add(rel)
      timer ??= setTimeout(() => {
        timer = null
        const batch = [...changed]
        changed.clear()
        saving = saving.then(() => saveBatch(batch, mark)).then(() => {
          wait = batchMs
        }, (error) => {
          wait = Math.min(wait * 2, RETRY_MAX_MS)
          console.error(`[cf-workspace-server] saving changes failed; trying again in ${wait / 1000} s:`, error)
          for (const rel of batch) mark(rel)
        })
      }, wait)
    }
    // Past the system's watch limit a folder gets no watch, and nothing would report its changes.
    const unwatched = new Set()
    const unwatch = watchTree(WORKSPACE, EXCLUDED, mark, (rel, error) => {
      if (unwatched.size === 0) console.error(`[cf-workspace-server] cannot watch /${rel} (${error?.code ?? error}); folders like it are scanned every ${POLL_MS / 1000} s instead`)
      unwatched.add(rel)
    })
    const poll = setInterval(() => {
      for (const rel of unwatched) {
        if (!rel || !fs.existsSync(path.join(WORKSPACE, rel))) unwatched.delete(rel)
        else mark(rel)
      }
    }, POLL_MS)
    poll.unref()
    stopWatching = () => {
      unwatch()
      clearInterval(poll)
      clearTimeout(timer)
    }
    // The whole workspace, after the batch that is being saved: a change no event named is saved too.
    saveAll = () => {
      const all = saving.then(() => saveBatch([''], mark))
      saving = all.catch(() => {})
      return all
    }
    return async () => {
      clearTimeout(timer)
      timer = null
      let batch = [...changed]
      changed.clear()
      await saving
      // The agent has exited, so a file that changed while it was uploaded is as it stays: it is saved once more.
      for (let tries = 0; batch.length > 0 && tries < LAST_SAVE_TRIES; tries++) {
        const again = []
        await saveBatch(batch, (rel) => again.push(rel))
        batch = again
      }
    }
  }

  /** The absolute path of a relative path inside the workspace; null for anything else. */
  function insideWorkspace(rel) {
    if (!rel || rel.includes('\0') || rel.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
    return path.join(WORKSPACE, rel)
  }

  /** The server's requests: /state, /restore, /save, /launch and /append. */
  async function handle(req, res) {
    const route = `${req.method} ${new URL(req.url, 'http://local').pathname}`
    try {
      if (route === 'GET /state') return json(res, { launched: agent !== null })

      if (route === 'POST /restore') {
        if (agent) return end(res, 409, 'the agent is already running')
        // `cold` names the files to leave in the store: the caller picks them (it knows the disk's size).
        const { files, cold: coldPaths = [] } = await readJson(req)
        const leave = new Set(coldPaths)
        const cold = files.filter((file) => leave.has(file.path))
        const hot = files.filter((file) => !leave.has(file.path))
        if (cold.length) await keepCold(cold)
        const missing = await restore(hot)
        if (missing.length) console.error(`[workspace] restored without ${missing.length} files whose bytes are missing: ${missing.join(', ')}`)
        return end(res, 200, `restored ${hot.length - missing.length} files${cold.length ? `; kept ${cold.length} in the store` : ''}${missing.length ? `; left out ${missing.length} whose bytes are missing` : ''}`)
      }

      // Before launch, /workspace is not (yet) the agent's: saving it could replace a good one.
      if (route === 'POST /save') {
        if (!agent) return end(res, 409, 'the agent has not been launched')
        const { stored, removed } = await saveAll()
        return end(res, 200, `${stored} stored, ${removed} removed`)
      }

      if (route === 'POST /launch') {
        if (!agent) {
          agent = launch()
          agent.on('exit', (code) => {
            console.error(`[cf-workspace-server] agent exited with ${code}`)
            if (stopping) return
            // It ended by itself: the changes of its last seconds are saved before the container goes with them.
            stopping = true
            setTimeout(() => exit(code ?? 1), LAST_SAVE_MS).unref()
            flushChanges()
              .catch((error) => console.error('[cf-workspace-server] saving the last changes failed:', error))
              .finally(() => exit(code ?? 1))
          })
          flushChanges = saveChanges()
        }
        return end(res, 200, 'launched')
      }

      // One write at the end of the file, so the bytes land whole next to what the agent's own
      // process appends to the same file (a session's transcript). A caller that read the file and
      // wrote it back would lose the lines written in between.
      if (route === 'POST /append') {
        const abs = insideWorkspace(new URL(req.url, 'http://local').searchParams.get('path'))
        if (!abs) return end(res, 400, 'not a path inside the workspace')
        const bytes = Buffer.concat(await Array.fromAsync(req))
        await fs.promises.mkdir(path.dirname(abs), { recursive: true })
        try {
          await fs.promises.appendFile(abs, bytes)
        } catch (error) {
          if (error?.code === 'EISDIR') return end(res, 409, 'not a file')
          throw error
        }
        return end(res, 200, 'appended')
      }

      end(res, 404, 'not found')
    } catch (error) {
      end(res, 500, String(error))
    }
  }

  // The container's first request to the store is slow (~1 s); made while AgentDurableObject still
  // waits for the server's port, the restore does not pay for it.
  function warm() {
    fetch(`${STORE}/warm`).then((response) => response.body?.cancel()).catch(() => {})
  }

  // Cloudflare sends SIGTERM when the agent's object stops the container: the agent stops, then the
  // changes of the last seconds are saved before this process exits.
  function stop(signal) {
    if (!agent) return exit(0)
    // A second signal does not cut the last save short.
    if (stopping) return
    stopping = true
    const saveAndExit = () => {
      // The save gets the time a large file needs, but a store that never answers does not keep the container up.
      setTimeout(() => exit(1), LAST_SAVE_MS).unref()
      flushChanges()
        .catch((error) => console.error('[cf-workspace-server] saving the last changes failed:', error))
        .finally(() => exit(0))
    }
    if (agent.exitCode !== null || agent.signalCode !== null) return saveAndExit()
    agent.once('exit', saveAndExit)
    agent.kill(signal)
    setTimeout(() => agent.kill('SIGKILL'), AGENT_EXIT_MS).unref()
  }

  /** Stops watching the workspace, without a last save: for a test that is done with it. */
  const close = () => stopWatching()

  return { handle, warm, stop, close }
}
