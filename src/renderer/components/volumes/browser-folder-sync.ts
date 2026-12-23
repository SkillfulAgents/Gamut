import binaryExtensions from 'binary-extensions'
import { z } from 'zod'
import { apiFetch } from '@renderer/lib/api'
import { findPotentialSecrets } from '@renderer/lib/secret-detection'
import {
  EMPTY_HASH, RECOVERY, SYNC_BYTES, SYNC_LIMIT, SYNC_TOTAL, SYNC_HEADER, SYNC_DEPTH,
  syncLimits, excluded, syncSegment, ignoreSyncEntry, uploadHeader, syncExclusions, planSync, syncFile, syncListing, syncName, syncSource,
  type LocalEntry, type SyncFile, type SyncPlan, type SyncRequest,
} from '@shared/lib/volumes/drive-sync'

const binary = new Set(binaryExtensions)

interface Directory extends FileSystemDirectoryHandle {
  requestPermission(options: { mode: 'read' | 'readwrite' }): Promise<PermissionState>
}

const pairingSchema = z.strictObject({
  directory: z.custom<Directory>(value => value instanceof FileSystemDirectoryHandle),
  exclusions: syncExclusions.optional(),
  revision: z.string(), lastSync: z.number().optional(),
  recoveryId: z.uuid(),
  baseline: z.array(z.object({ name: syncName, file: syncFile })).max(SYNC_LIMIT),
})
export type Pairing = z.infer<typeof pairingSchema>
export type Source = z.infer<typeof syncSource> & { url: string }

// A structured clone keeps the handle and its baseline together, scoped to this browser origin.
export async function pairing(key: string, save?: Pairing | null): Promise<Pairing | null> {
  const result = await new Promise<unknown>((resolve, reject) => {
    const open = indexedDB.open('gamut-drive-sync', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('pairs')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const storage = open.result
      try {
        const transaction = storage.transaction('pairs', save === undefined ? 'readonly' : 'readwrite')
        const store = transaction.objectStore('pairs')
        const read = save === undefined ? store.get(key) : undefined
        if (save === null) store.delete(key)
        else if (save) store.put(save, key)
        transaction.oncomplete = () => resolve(read?.result ?? save)
        transaction.onabort = () => reject(transaction.error)
      } catch (error) { reject(error) } finally { storage.close() }
    }
  })
  return result ? pairingSchema.parse(result) : null
}

// A damaged record cannot pass the usual revision check. Never remove a valid
// record another tab has saved since we offered to reset.
export function resetInvalidPairing(key: string) {
  return navigator.locks.request(`drive-sync-${key}`, async () => {
    try {
      if (await pairing(key)) throw new Error('Pairing changed in another tab. Reload this page.')
    } catch (cause) {
      if (!(cause instanceof z.ZodError)) throw cause
      await pairing(key, null)
    }
  })
}

export async function chooseDirectory() {
  const browser = window as typeof window & { showDirectoryPicker(options: { mode: 'readwrite' }): Promise<Directory> }
  return pairingSchema.parse({ directory: await browser.showDirectoryPicker({ mode: 'readwrite' }), revision: crypto.randomUUID(), recoveryId: crypto.randomUUID(), baseline: [] })
}

export class SyncError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

interface Operation {
  signal?: AbortSignal
  progress?: (message: string) => void
}

async function request(url: string, input?: SyncRequest, signal?: AbortSignal, bytes?: ArrayBuffer) {
  const response = await apiFetch(url, input && {
    method: 'POST', signal,
    headers: bytes ? { 'Content-Type': 'application/octet-stream', [SYNC_HEADER]: uploadHeader(input) }
      : { 'Content-Type': 'application/json' },
    body: bytes ? new Blob([bytes]) : JSON.stringify(input),
  })
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null))
    throw new SyncError(error.success ? error.data.error : 'Transfer failed. Try again.', response.status)
  }
  if (input?.action === 'download') return response
  const value: unknown = await response.json()
  return value
}

export async function getSource(id: string): Promise<Source> {
  const url = `/api/volume-definitions/${encodeURIComponent(id)}/sync`
  return { url, ...syncSource.parse(await request(url)) }
}

async function hash(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function readLocal(file: File) {
  if (file.size > SYNC_BYTES) return
  const bytes = await file.arrayBuffer()
  return { bytes, hash: await hash(bytes) }
}

// Only inspect proposed text uploads. The apply path verifies the preview
// digest again, so unchanged bytes need no second credential scan.
function sensitive(bytes: ArrayBuffer) {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return true }
  return text.includes('\0') || /-----BEGIN .*PRIVATE KEY-----/.test(text) || findPotentialSecrets(text).length > 0
}

class LocalSaveDetected extends Error {}
const stale = () => new Error('Local folder changed. Try again.')
const absent = (error: unknown) => error instanceof DOMException && error.name === 'NotFoundError'

async function parentOf(root: FileSystemDirectoryHandle, path: string, create = false) {
  const parts = syncName.parse(path).split('/')
  const leaf = parts.pop()!
  let directory = root
  for (const part of parts) {
    directory = await directory.getDirectoryHandle(part, { create })
    if (directory.name !== part) throw stale()
  }
  return { directory, leaf }
}

async function localHandle(root: FileSystemDirectoryHandle, name: string) {
  const { directory, leaf } = await parentOf(root, name)
  const file = await directory.getFileHandle(leaf)
  if (file.name !== leaf) throw stale()
  return file
}

async function assertAbsent(root: FileSystemDirectoryHandle, name: string) {
  try { await localHandle(root, name) }
  catch (error) {
    if (absent(error)) return
    throw stale()
  }
  throw stale()
}

// A quiet period catches recent saves, not open editors or pending writes.
const recentlySaved = (file: File) => Date.now() - file.lastModified < 3000

export type Direction = 'Push' | 'Pull' | 'Sync'

// Scan once for both counts. Only pass the requested subset to applySync.
export function selectedChanges(plan: SyncPlan, direction: Direction) {
  return plan.filter(row => {
    if (row.action === 'Upload') return direction !== 'Pull'
    if (row.action === 'Download') return direction !== 'Push'
    return row.action === 'Match' || row.action === 'Forget'
  })
}

export async function preview(source: Source, pair: Pairing, direction: Direction | 'Check', operation: Operation = {}) {
  if ((direction === 'Push' || direction === 'Sync') && !source.canUpload) throw new Error('This connection is download only.')
  const { signal, progress } = operation
  if (await pair.directory.requestPermission({ mode: direction === 'Check' ? 'read' : 'readwrite' }) !== 'granted') throw new Error('Allow access to the local folder to sync.')
  const rules = pair.exclusions ?? []
  progress?.('Listing Google Drive…')
  const remote = syncListing.parse(await request(source.url, { key: source.key, action: 'scan', exclusions: rules }, signal))
  const remoteBytes = remote.reduce((sum, row) => sum + (row.file?.size ?? 0), 0)
  if (remoteBytes > SYNC_TOTAL) throw new Error(`Drive folder exceeds ${syncLimits.total}. Exclude files or choose a smaller folder.`)
  const byName = new Map(remote.map(row => [row.name, row.file]))
  const baseline = pair.baseline.filter(entry => !excluded(entry.name, rules))
  const tracked = new Map(baseline.map(entry => [entry.name, entry]))
  const exceeds = (limit: string) => new Error(`Local folder exceeds ${limit}. Exclude files or choose a smaller folder.`)
  const local: LocalEntry[] = []
  let total = 0
  let directories = 0
  const add = async (name: string, handle?: FileSystemFileHandle) => {
    signal?.throwIfAborted()
    if (local.length >= SYNC_LIMIT) throw exceeds(syncLimits.files)
    progress?.(`Checking ${local.length + 1} · ${name}`)
    const file = handle && syncName.safeParse(name).success ? await handle.getFile() : undefined
    const data = file && await readLocal(file)
    const oversizedBytes = file && file.size > SYNC_BYTES ? file.size : undefined
    total += data?.bytes.byteLength ?? 0
    if (total > SYNC_TOTAL) throw exceeds(syncLimits.total)
    const original = tracked.get(name)?.file
    const current = byName.get(name)
    const candidate = source.canUpload && data && data.hash !== current?.hash &&
      (original ? current?.id === original.id && current.hash === original.hash : !byName.has(name))
    const extension = name.split('.').at(-1)!.toLowerCase()
    const skip = candidate && !(name.includes('.') && binary.has(extension)) && sensitive(data.bytes)
    local.push({ name, oversizedBytes, recent: file && recentlySaved(file), hash: skip ? undefined : data?.hash, size: data?.bytes.byteLength })
  }
  async function visit(directory: FileSystemDirectoryHandle, prefix: string, depth: number) {
    if (depth > SYNC_DEPTH) throw exceeds(syncLimits.depth)
    if (directories++ > SYNC_LIMIT) throw exceeds(syncLimits.folders)
    for await (const entry of directory.values()) {
      signal?.throwIfAborted()
      const name = prefix + entry.name
      if (ignoreSyncEntry(entry.name) || excluded(name, rules)) continue
      if (entry.kind === 'directory') {
        if (!syncSegment.safeParse(entry.name).success) continue
        await visit(entry, name + '/', depth + 1)
      } else await add(name, entry)
    }
  }
  await visit(pair.directory, '', 0)
  signal?.throwIfAborted()
  const plan = planSync(local, remote, baseline, source.canUpload)
  if (direction === 'Check') return plan
  const selected = selectedChanges(plan, direction)
  checkPairCapacity(pair, selected)
  for (const action of ['Upload', 'Download'] as const) {
    const upload = action === 'Upload'
    const transfers = selected.filter(row => row.action === action)
    const creates = transfers.filter(row => upload ? !row.file : !row.hash)
    if ((upload ? remote.length : local.length) + creates.length > SYNC_LIMIT) {
      throw new Error(`These changes would exceed ${syncLimits.files}. Exclude more files.`)
    }
    // A shrinking replacement can fail independently. Never count on it to free space.
    const growth = transfers.reduce((sum, row) => {
      const delta = (row.localSize ?? 0) - (row.file?.size ?? 0)
      return sum + Math.max(0, upload ? delta : -delta)
    }, 0)
    if ((upload ? remoteBytes : total) + growth > SYNC_TOTAL) {
      throw new Error(`These changes would exceed ${syncLimits.total}. Exclude more files.`)
    }
  }
  return plan
}

// Missing and excluded paths retain their baseline to protect against an
// unintended re-upload. Check the full pairing even when the scan is smaller.
function checkPairCapacity(pair: Pairing, plan: SyncPlan) {
  const paths = new Set(pair.baseline.map(entry => entry.name))
  for (const row of plan) {
    if (row.action === 'Forget') paths.delete(row.name)
    else if (actionable(row)) paths.add(row.name)
  }
  if (paths.size > SYNC_LIMIT) {
    throw new Error(`This pairing would exceed ${SYNC_LIMIT.toLocaleString('en-US')} tracked paths. Missing files still count. Exclude new files.`)
  }
}

async function checkedLocal(directory: FileSystemDirectoryHandle, name: string, expected: string, replacing = false) {
  const handle = await localHandle(directory, name)
  const file = await handle.getFile()
  if (replacing && recentlySaved(file)) throw new Error('Recently saved. Wait a few seconds and pull again.')
  const data = await readLocal(file)
  if (!data || data.hash !== expected) throw stale()
  if (replacing) {
    // Re-read metadata after hashing. Large hashes should not widen the final race.
    const latest = await (await localHandle(directory, name)).getFile()
    if (latest.lastModified !== file.lastModified || latest.size !== file.size) throw stale()
  }
  return data
}

// Chrome swaps in the staged file on close. Exclusive mode prevents a second browser
// writer. A native editor can still race the final check, so keep the verified backup.
async function writeLocal(directory: FileSystemDirectoryHandle, name: string, bytes: ArrayBuffer,
  digest: string, previous: string | undefined, signal?: AbortSignal) {
  const { directory: parent, leaf } = await parentOf(directory, name, true)
  if (!previous) await assertAbsent(directory, name)
  signal?.throwIfAborted()
  const handle = await parent.getFileHandle(leaf, { create: !previous })
  if (handle.name !== leaf) throw stale()
  const options = { mode: 'exclusive', keepExistingData: false }
  const stream = await handle.createWritable(options)
  try {
    await stream.write(bytes)
    try {
      await checkedLocal(directory, name, previous ?? EMPTY_HASH, !!previous)
    } catch (error) {
      if (error instanceof Error && !(error instanceof DOMException)) throw new LocalSaveDetected(error.message, { cause: error })
      throw error
    }
    signal?.throwIfAborted()
    await stream.close()
  } catch (error) {
    // Removing a failed first create could delete someone else's intervening save.
    await stream.abort().catch(() => undefined)
    throw error
  }
  await checkedLocal(directory, name, digest)
}

async function newBatch(root: FileSystemDirectoryHandle) {
  const time = new Date().toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '-')
  const name = `${time} UTC ${crypto.randomUUID().slice(0, 8)}`
  try {
    await root.getDirectoryHandle(name)
    throw stale()
  } catch (error) {
    if (!absent(error)) throw error
  }
  return root.getDirectoryHandle(name, { create: true })
}

// A fresh batch preserves earlier backups if a replacement fails or the user retries.
async function recoveryStore(pair: Pairing, changes: SyncPlan) {
  const root = await pair.directory.getDirectoryHandle(RECOVERY, { create: true })
  const folder = await root.getDirectoryHandle(pair.recoveryId, { create: true })
  let used = 0
  async function measure(dir: FileSystemDirectoryHandle, depth: number) {
    if (depth > SYNC_DEPTH + 2) throw new Error('Unexpected folders in Gamut recovery. Move them out and retry.')
    for await (const entry of dir.values()) {
      if (entry.kind === 'directory') await measure(entry, depth + 1)
      else used += (await entry.getFile()).size
    }
  }
  await measure(folder, 0)
  // Mixed transfers share one quota, but keep each original on its own side.
  const batches = new Map<string, FileSystemDirectoryHandle>()
  for (const row of changes) {
    if (!row.hash || !row.file || (row.action !== 'Upload' && row.action !== 'Download')) continue
    const side = row.action === 'Upload' ? 'Drive' : 'Local'
    if (!batches.has(side)) batches.set(side, await newBatch(await folder.getDirectoryHandle(side, { create: true })))
  }
  return async (side: 'Drive' | 'Local', name: string, bytes: ArrayBuffer, digest: string, signal?: AbortSignal) => {
    const batch = batches.get(side)
    if (!batch) throw stale()
    if (used + bytes.byteLength > SYNC_TOTAL) throw new Error(`Recovery would exceed ${syncLimits.total}. Move older backups out of Gamut recovery and retry.`)
    // Reserve before awaiting the other concurrent transfer.
    used += bytes.byteLength
    await writeLocal(batch, name, bytes, digest, undefined, signal)
  }
}

async function fetchBytes(source: Source, name: string, expected: SyncFile, signal?: AbortSignal) {
  const response = await request(source.url, { key: source.key, name, action: 'download', expected }, signal)
  if (!(response instanceof Response)) throw stale()
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength > SYNC_BYTES || await hash(bytes) !== expected.hash) throw new Error('Downloaded contents changed. Try again.')
  return bytes
}

async function transfer(source: Source, pair: Pairing, item: SyncPlan[number],
  backup: Awaited<ReturnType<typeof recoveryStore>> | undefined, signal?: AbortSignal) {
  const { directory } = pair
  const { name, file: expected } = item
  const local = item.hash ? await checkedLocal(directory, name, item.hash) : undefined
  if (item.action === 'Match') return expected

  if (item.action === 'Download' && expected) {
    const bytes = await fetchBytes(source, name, expected, signal)
    if (local) {
      if (!backup) throw stale()
      await backup('Local', name, local.bytes, local.hash, signal)
    }
    await writeLocal(directory, name, bytes, expected.hash, local?.hash, signal)
    return expected
  }

  if (item.action !== 'Upload' || !source.canUpload || !local) throw stale()
  if (expected) {
    if (!backup) throw stale()
    const bytes = await fetchBytes(source, name, expected, signal)
    await backup('Drive', name, bytes, expected.hash, signal)
    await checkedLocal(directory, name, local.hash)
  }
  signal?.throwIfAborted()
  const stored = syncFile.parse(await request(source.url, { key: source.key, name, action: 'upload', expected, size: local.bytes.byteLength, hash: local.hash,
    ...(item.confirmEmpty && { confirmEmpty: true as const }) }, signal, local.bytes))
  if (stored.hash !== item.hash || (expected && stored.id !== expected.id)) throw new Error('Could not verify upload. Try again.')
  return stored
}

function actionable(item: SyncPlan[number]) {
  return ['Upload', 'Download', 'Match', 'Forget'].includes(item.action)
}

// Serialize across tabs and reject a stale tab after a disconnect, re-pair or partial sync.
export function withPairLock<T>(source: Source, pair: Pairing | null, run: () => Promise<T>) {
  return navigator.locks.request(`drive-sync-${source.pairKey}`, async () => {
    if ((await pairing(source.pairKey))?.revision !== pair?.revision) throw new Error('Pairing changed in another tab. Reload this page.')
    return run()
  })
}

export async function applySync(source: Source, pair: Pairing, plan: SyncPlan, saved: (next: Pairing) => void,
  operation: Operation & { confirmed?: boolean } = {}) {
  if (!operation.confirmed && plan.some(row => row.action === 'Download' || row.confirmEmpty)) {
    throw new Error('Confirm these changes before replacing files.')
  }
  return withPairLock(source, pair, async () => {
    const baseline = new Map(pair.baseline.map(item => [item.name, item]))
    checkPairCapacity(pair, plan)
    for (const row of plan) if (row.action === 'Forget') baseline.delete(row.name)
    const changes = plan.filter(row => actionable(row) && row.action !== 'Forget')
    const replacing = changes.some(row => row.action !== 'Match' && row.hash && row.file)
    const backup = replacing ? await recoveryStore(pair, changes) : undefined
    const failures: { name: string; reason: string; preClose: boolean }[] = []
    // Wait for both in-flight requests even on failure. Checkpoint successes
    // serially so an interrupted sibling cannot lose a verified result.
    for (let i = 0; i < changes.length; i += 2) {
      operation.signal?.throwIfAborted()
      const group = changes.slice(i, i + 2)
      operation.progress?.(`${i} of ${changes.length} complete · ${group.map(row => row.name).join(', ')}`)
      const results = await Promise.allSettled(group.map(item => transfer(source, pair, item, backup, operation.signal)))
      let fatal: Error | undefined
      for (const [index, result] of results.entries()) {
        const item = group[index]
        if (result.status === 'rejected') {
          const cause: unknown = result.reason
          const reason = cause instanceof Error ? cause.message : 'Sync interrupted.'
          if ((cause instanceof SyncError && cause.status !== 409 && cause.status !== 404) ||
              cause instanceof TypeError || (cause instanceof DOMException && ['NotAllowedError', 'QuotaExceededError'].includes(cause.name))) {
            fatal ??= new Error(`${item.name} — ${reason}`)
          }
          failures.push({ name: item.name, reason, preClose: cause instanceof LocalSaveDetected })
          continue
        }
        const file = result.value
        if (!file) continue
        baseline.set(item.name, { name: item.name, file })
        const next = { ...pair, revision: crypto.randomUUID(), baseline: Array.from(baseline.values()) }
        await pairing(source.pairKey, next)
        saved(next)
        pair = next
      }
      operation.signal?.throwIfAborted()
      if (fatal) throw fatal
    }
    const finished = { ...pair, baseline: Array.from(baseline.values()), revision: crypto.randomUUID(), lastSync: Date.now() }
    await pairing(source.pairKey, finished)
    saved(finished)
    return failures
  })
}
