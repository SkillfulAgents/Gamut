// Looks through the workspace for a save. What a look finds replaces what was saved, so a read
// error fails it: a folder or file left out would be deleted from the saved workspace.
import fs from 'node:fs'
import path from 'node:path'

const PARALLEL = 32

/**
 * Runs `fn` on every item, `parallel` at a time. After a failure no further item starts, and the
 * failure is thrown only once the calls that were running have ended: a caller that tries again
 * never runs beside a call of the failed try (an upload still on its way to the store).
 */
export async function inPool(items, fn, parallel = PARALLEL) {
  let next = 0
  let failure
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, async () => {
    while (next < items.length && !failure) {
      try {
        await fn(items[next++])
      } catch (error) {
        failure ??= { error }
      }
    }
  }))
  if (failure) throw failure.error
}

/** As inPool, on a queue that grows: `fn(item, add)` can add items, which then run as the first ones do. */
export async function inQueue(items, fn, parallel = PARALLEL) {
  const queue = [...items]
  let running = 0
  let failure
  await new Promise((resolve) => {
    const next = () => {
      while (!failure && running < parallel && queue.length > 0) {
        running++
        fn(queue.shift(), (more) => queue.push(...more))
          .catch((error) => {
            failure ??= { error }
          })
          .finally(() => {
            running--
            next()
          })
      }
      if (running === 0) resolve()
    }
    next()
  })
  if (failure) throw failure.error
}

// Removed while the look ran, or under a folder that is a file now: no longer part of the
// workspace. Any other error fails the look.
const removed = (error) => {
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
  throw error
}

/**
 * What a look remembers about a file, a folder and a link, to tell whether it changed since. A
 * file by its size, times and inode: size and mtime alone miss a file replaced by one of the same
 * size whose mtime was kept (an atomic save, `touch -r`), while a replace, a write or a change of
 * mode always changes the inode or ctime. A folder by its mode, a link by its target.
 */
export const seen = (stat) => ({ kind: 'file', size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o777 })
export const seenFolder = (mode) => ({ kind: 'dir', mode })
export const seenLink = (target) => ({ kind: 'symlink', target })

/** True when what is at a path now is what a last look remembers there. */
export function unchanged(known, now) {
  if (!known || known.kind !== now.kind) return false
  if (now.kind === 'symlink') return known.target === now.target
  if (now.kind === 'dir') return known.mode === now.mode
  return known.size === now.size && known.mtimeMs === now.mtimeMs && known.ctimeMs === now.ctimeMs && known.ino === now.ino
}

/**
 * What is at `rel` under `root` now, by path: the file or link there, or the folder with every
 * folder, file and link under it. A folder is an entry too, with its mode: a restore makes a
 * folder's parents with the default mode, so a folder's own mode is kept only by its own entry.
 * Empty when nothing is there. `rel` '' is the root, which is no entry, without its `excluded` folders.
 */
export async function scan(root, excluded, rel = '') {
  const found = new Map()
  if (rel) {
    const stat = await fs.promises.lstat(path.join(root, rel)).catch(removed)
    if (stat?.isSymbolicLink()) {
      const target = await fs.promises.readlink(path.join(root, rel)).catch(removed)
      if (target !== null) found.set(rel, seenLink(target))
    } else if (stat?.isFile()) found.set(rel, seen(stat))
    if (!stat?.isDirectory()) return found
  }
  const files = []
  const links = []
  const dirs = []
  const walk = async (dir) => {
    const entries = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true }).catch(removed)
    if (!entries) return
    if (dir) dirs.push(dir)
    for (const entry of entries) {
      const child = dir ? `${dir}/${entry.name}` : entry.name
      if (!dir && excluded.has(entry.name)) continue
      if (entry.isSymbolicLink()) links.push(child)
      else if (entry.isDirectory()) await walk(child)
      else if (entry.isFile()) files.push(child)
    }
  }
  await walk(rel)
  await inPool(files, async (file) => {
    const stat = await fs.promises.stat(path.join(root, file)).catch(removed)
    if (stat) found.set(file, seen(stat))
  })
  for (const link of links) {
    const target = await fs.promises.readlink(path.join(root, link)).catch(removed)
    if (target !== null) found.set(link, seenLink(target))
  }
  for (const dir of dirs) {
    const stat = await fs.promises.stat(path.join(root, dir)).catch(removed)
    if (stat) found.set(dir, seenFolder(stat.mode & 0o777))
  }
  return found
}

/**
 * Calls `onChange` with the path of each file or folder that changes under `root`, top-level
 * `excluded` folders left out. One watch per folder: Node's recursive watch on Linux stops
 * reporting a file once a rename has replaced it twice, and a safe write (a temp file renamed over
 * the file) replaces it every time. A folder that cannot be watched for any reason but its removal
 * (the system's watch limit) is handed to `onUnwatched`, as nothing reports changes under it.
 * Returns a function that stops watching.
 */
export function watchTree(root, excluded, onChange, onUnwatched = () => {}) {
  const watchers = new Map()
  const unwatch = (rel) => {
    for (const [key, watcher] of watchers) {
      if (key === rel || key.startsWith(`${rel}/`)) {
        watcher.close()
        watchers.delete(key)
      }
    }
  }
  const watchFolder = (rel) => {
    const abs = path.join(root, rel)
    let watcher
    try {
      watcher = fs.watch(abs, (_event, name) => {
        if (!name || (!rel && excluded.has(String(name)))) return
        const child = rel ? `${rel}/${name}` : String(name)
        onChange(child)
        // A folder appears, goes or is replaced: its watches start over.
        let isFolder = false
        try {
          isFolder = fs.lstatSync(path.join(root, child)).isDirectory()
        } catch {}
        if (isFolder || watchers.has(child)) {
          unwatch(child)
          if (isFolder) watchFolder(child)
        }
      })
    } catch (error) {
      // Removed before it could be watched; anything else leaves a folder nobody watches.
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') onUnwatched(rel, error)
      return
    }
    watcher.on('error', () => unwatch(rel))
    watchers.set(rel, watcher)
    let entries = []
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory() || (!rel && excluded.has(entry.name))) continue
      watchFolder(rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  watchFolder('')
  return () => unwatch('')
}
