import sanitizeFilename from 'sanitize-filename'
import { z } from 'zod'
import { driveIdSchema } from './google-drive-schema'

export const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
export const SYNC_LIMIT = 1000
export const SYNC_BYTES = 25 * 1024 * 1024
export const SYNC_TOTAL = 1024 ** 3
export const SYNC_DEPTH = 16
export const syncLimits = {
  files: `${SYNC_LIMIT.toLocaleString('en-US')} files`,
  folders: `${SYNC_LIMIT.toLocaleString('en-US')} subfolders`,
  depth: `${SYNC_DEPTH} levels of subfolders`,
  fileSize: `${SYNC_BYTES / 1024 ** 2} MiB`,
  total: `${SYNC_TOTAL / 1024 ** 3} GiB`,
}

export const SYNC_HEADER = 'X-Gamut-Sync'
export const RECOVERY = 'Gamut recovery'
export function ignoreSyncEntry(name: string) {
  return name.startsWith('.') || RECOVERY.toLowerCase() === name.toLowerCase()
}

// Never silently rename an invalid component. Two names might sanitize to the same path.
export const syncSegment = z.string().min(1).max(255).refine(name =>
  name.isWellFormed() && !ignoreSyncEntry(name) && sanitizeFilename(name) === name)
export const syncName = z.string().max(1024).refine(path => {
  const parts = path.split('/')
  return parts.length <= SYNC_DEPTH + 1 && parts.every(part => syncSegment.safeParse(part).success)
})

// HTTP headers only accept byte strings. Escape JSON code units, including surrogate pairs.
// This keeps arbitrary names out of query logs and leaves the upload body streamable.
export function uploadHeader(input: SyncRequest) {
  return JSON.stringify(input).replace(/[^ -~]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

export const foldedPath = (path: string) => path.normalize().toLowerCase()

// A plain name applies anywhere. Paths are relative to the pairing, and *.ext
// only matches filenames. No regular expressions from user input.
export const syncExclusions = z.array(z.string().trim().min(1).max(256)).max(100)
export function excluded(path: string, rules: string[]) {
  const lower = foldedPath(path)
  return rules.some(rule => {
    const value = foldedPath(rule).replace(/\/+$/, '')
    if (value.startsWith('*.')) return lower.endsWith(value.slice(1))
    return value.includes('/') ? lower === value || lower.startsWith(value + '/') : lower.split('/').includes(value)
  })
}

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const syncFile = z.object({
  id: driveIdSchema, ancestors: z.array(driveIdSchema.max(128)).max(SYNC_DEPTH).optional(),
  size: z.number().int().nonnegative().max(SYNC_BYTES).optional(), version: z.string().min(1), hash: hashSchema,
})
export type SyncFile = z.infer<typeof syncFile>
export const syncSource = z.object({ key: z.string(), pairKey: z.string(), account: z.string(), folder: z.string(), canUpload: z.boolean() })
export const syncEntry = z.object({ name: z.string(), file: syncFile.optional(), oversizedBytes: z.number().int().gt(SYNC_BYTES).optional() })
export const syncListing = z.array(syncEntry).max(SYNC_LIMIT)
export const syncUpload = z.object({ key: z.string(), action: z.literal('upload'), confirmEmpty: z.literal(true).optional(),
  name: syncName, expected: syncFile.optional(), size: z.number().int().min(0).max(SYNC_BYTES), hash: hashSchema })
export const syncRequest = z.discriminatedUnion('action', [
  z.object({ key: z.string(), action: z.literal('scan'), exclusions: syncExclusions.optional() }),
  z.object({ key: z.string(), action: z.literal('download'), name: syncName, expected: syncFile }),
])
export type SyncRequest = z.infer<typeof syncRequest> | z.infer<typeof syncUpload>
export interface LocalEntry { name: string; hash?: string; size?: number; recent?: boolean; oversizedBytes?: number }
export interface Baseline { name: string; file: SyncFile }

function decide(local: string | undefined, remote: SyncFile | undefined, base: SyncFile | undefined, upload: boolean) {
  if (base && (!local || !remote)) return 'Missing'
  if (local && local === remote?.hash) return base?.hash === local && base.id === remote.id ? 'Unchanged' : 'Match'
  if (base && remote?.id !== base.id) return 'Conflict'
  if (local && remote && local !== base?.hash && remote.hash !== base?.hash) return 'Conflict'
  if (!local || local === base?.hash) return upload ? 'Drive only' : 'Download'
  return upload ? 'Upload' : 'Local only'
}

export function planSync(local: LocalEntry[], remote: z.infer<typeof syncListing>, baseline: Baseline[], upload: boolean) {
  const here = Map.groupBy(local, entry => entry.name)
  const there = Map.groupBy(remote, entry => entry.name)
  const previous = new Map(baseline.map(item => [item.name, item.file]))
  const paths = new Map(baseline.map(item => [item.file.id, item.name]))
  const names = new Set([...here.keys(), ...there.keys(), ...previous.keys()])
  const spelling = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const name of names) {
    let prefix = ''
    for (const part of name.split('/')) {
      prefix = prefix ? prefix + '/' + part : part
      const folded = foldedPath(prefix)
      if ((spelling.has(folded) && spelling.get(folded) !== prefix) || (prefix !== name && names.has(prefix))) ambiguous.add(folded)
      spelling.set(folded, prefix)
    }
  }
  // Only retire a moved ID when both sides agree on the destination. A
  // one-sided rename must stay blocked across repeated scans.
  const moved = new Map(remote.flatMap(row => row.file ? [[row.file.id, row.name] as const] : []))
  const retired = new Set<string>()
  for (const { name, file } of baseline) {
    if (here.has(name) || there.has(name)) continue
    const parts = foldedPath(name).split('/')
    if (parts.some((_, i) => ambiguous.has(parts.slice(0, i + 1).join('/')))) continue
    const dest = moved.get(file.id)
    if (dest && (here.get(dest)?.length !== 1 || there.get(dest)?.length !== 1 ||
        here.get(dest)?.[0].hash !== there.get(dest)?.[0].file?.hash)) continue
    retired.add(name)
    paths.delete(file.id)
  }
  const missingHashes = new Set(baseline.filter(old => !here.has(old.name) && !retired.has(old.name)).map(old => old.file.hash))
  return [...names].sort().map(name => {
    const left = here.get(name) ?? []
    const right = there.get(name) ?? []
    const hash = left[0]?.hash
    const file = right[0]?.file
    const base = previous.get(name)
    const parts = foldedPath(name).split('/')
    const oversizedBytes = left[0]?.oversizedBytes ?? right[0]?.oversizedBytes
    const unsafe = oversizedBytes !== undefined || !syncName.safeParse(name).success || left.length > 1 || right.length > 1 ||
      (left.length && !hash) || (right.length && !file) ||
      (hash && !file && !base && missingHashes.has(hash)) ||
      (file && paths.has(file.id) && paths.get(file.id) !== name) ||
      parts.some((_, i) => ambiguous.has(parts.slice(0, i + 1).join('/')))
    const decision = unsafe ? 'Skipped' : retired.has(name) ? 'Forget' : decide(hash, file, base, upload)
    const action = decision === 'Download' && left[0]?.recent ? 'Recently saved' : decision
    const confirmEmpty = (action === 'Upload' && hash === EMPTY_HASH && !!file) ||
      (action === 'Download' && file?.hash === EMPTY_HASH && !!hash)
    return { name, hash, file, action, confirmEmpty, oversizedBytes, localSize: left[0]?.size } as const
  })
}
export type SyncPlan = ReturnType<typeof planSync>
