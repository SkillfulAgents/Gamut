import path from 'node:path'
import pLimit from 'p-limit'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { entries as tarEntries } from 'tar/core'
import { db } from '@shared/lib/db'
import { changesOf } from '@shared/lib/db/batch'
import { agents, agentVolumes, volumeDefinitions } from '@shared/lib/db/schema'
import { Task, taskManager, type TaskContext, type TaskResult } from '@shared/lib/background-work'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { captureException } from '@shared/lib/error-reporting'
import { githubBlob, githubCommitInfo, githubHeadIfChanged, githubTarball, githubTree } from './github-client'
import { githubOidSchema, githubVolumeConfigSchema, type GithubVolumeConfig } from './github-schema'
import { decodeCommit, decodeTree, encodeCommit, encodeTree, objectSha, type TreeEntry } from './git/objects'
import { gitStore, type GitStore } from './git/store'
import { VolumeError } from './volume-error'

/** A read never shows the branch older than this (main's `FRESH_MS`). */
const FRESH_MS = 30_000
/** Changes this small cost less as single files than as the repository's whole archive (main's rule). */
const BLOB_FILES = 32
const BLOB_BYTES = 8_000_000
export const GITHUB_DRIVE_IMPORT_TASK = 'github-drive.import'
/** The committer of every snapshot, so an import of the same GitHub commit always makes the same commit. */
const SNAPSHOT_COMMITTER = { name: 'Gamut', email: 'drive@gamut.so' }

export type GithubDrive = { id: string; config: GithubVolumeConfig }

/**
 * The drive's sync state, kept under `sync` in its config beside what the person chose. Every write is one
 * `json_set`, conditioned on the fields it read where a race matters.
 */
const stateSchema = z.object({
  hostHead: githubOidSchema.nullable(),
  githubHead: githubOidSchema.nullable(),
  etag: z.string().nullable(),
  checkedAt: z.number().nullable(),
  /** The GitHub commit an import copies: it lets one that was cut off resume where it stopped. */
  importing: githubOidSchema.nullable(),
  status: z.enum(['preparing', 'ready', 'paused']),
  error: z.string().nullable(),
})
export type GithubDriveState = z.infer<typeof stateSchema>
const reportSchema = z.object({ ahead: z.number().int(), behind: z.number().int(), dirty: z.number().int(), reportedAt: z.number() })
const reportsSchema = z.record(z.string(), reportSchema).catch({})
export type GithubDriveReport = z.infer<typeof reportSchema> & { agentSlug: string }

const field = (name: keyof GithubDriveState) => sql`json_extract(${volumeDefinitions.config}, ${`$.sync.${name}`})`
/** Matches a row whose `name` is still `value`, null included. */
export const stateIs = <K extends keyof GithubDriveState>(name: K, value: GithubDriveState[K]) => sql`${field(name)} IS ${value}`

/** Writes `values` into the drive's state where `conditions` still hold. Returns whether it wrote. */
export async function writeGithubDrive(volumeId: string, values: Partial<GithubDriveState>, ...conditions: SQL[]): Promise<boolean> {
  const pairs = Object.entries(values).map(([name, value]) => sql`${`$.sync.${name}`}, ${value}`)
  return changesOf(await db.update(volumeDefinitions).set({ config: sql`json_set(${volumeDefinitions.config}, ${sql.join(pairs, sql`, `)})` })
    .where(and(eq(volumeDefinitions.id, volumeId), eq(volumeDefinitions.type, 'github'), ...conditions)).run()) > 0
}

/** The last state this process read per drive, for the drive card, whose summary cannot wait on the database. */
export const lastGithubDriveState = new Map<string, GithubDriveState>()
const state = async (volumeId: string) => {
  const row = await db.select({ sync: sql<string | null>`json_extract(${volumeDefinitions.config}, '$.sync')` })
    .from(volumeDefinitions).where(eq(volumeDefinitions.id, volumeId)).get()
  const parsed = stateSchema.safeParse(parseJson(row?.sync))
  if (parsed.success) lastGithubDriveState.set(volumeId, parsed.data)
  return parsed.success ? parsed.data : undefined
}
export const readGithubDrive = state

/** Each agent's last report per drive this process read, for the drive card as `lastGithubDriveState` is. */
export const lastGithubDriveReports = new Map<string, GithubDriveReport[]>()

/**
 * What each agent's container last said about its copy, from the agents that still have the drive (as
 * `agentsWithVolume` decides): a report that lands after a detach, or after global access ends, is left out.
 */
export async function readGithubDriveReports(volumeId: string): Promise<GithubDriveReport[]> {
  const live = sql<string | null>`(SELECT json_group_object(r.key, json(r.value)) FROM json_each(${volumeDefinitions.config}, '$.reports') r
    WHERE r.key IN (SELECT ${agentVolumes.agentSlug} FROM ${agentVolumes} WHERE ${agentVolumes.volumeId} = ${volumeId})
      OR (${volumeDefinitions.globalAccess} IS NOT NULL AND ${volumeDefinitions.visibility} = 'public' AND r.key IN (SELECT ${agents.slug} FROM ${agents})))`
  const row = await db.select({ reports: live }).from(volumeDefinitions).where(eq(volumeDefinitions.id, volumeId)).get()
  const rows = Object.entries(reportsSchema.parse(parseJson(row?.reports) ?? {})).map(([agentSlug, report]) => ({ agentSlug, ...report }))
  lastGithubDriveReports.set(volumeId, rows)
  return rows
}

const reportPath = (agentSlug: string) => `$.reports.${JSON.stringify(agentSlug)}`

/** Records where an agent's copy of the drive stands. */
export async function reportGithubDrive(agentSlug: string, volumeId: string, report: Omit<z.infer<typeof reportSchema>, 'reportedAt'>): Promise<void> {
  const value = JSON.stringify({ ...report, reportedAt: Date.now() })
  await db.update(volumeDefinitions).set({ config: sql`json_set(${volumeDefinitions.config}, ${reportPath(agentSlug)}, json(${value}))` })
    .where(and(eq(volumeDefinitions.id, volumeId), eq(volumeDefinitions.type, 'github'))).run()
  await readGithubDriveReports(volumeId)
}

/** Drops an agent's report when its copy of the drive goes. */
export async function forgetGithubDriveReport(agentSlug: string, volumeId: string): Promise<void> {
  await db.update(volumeDefinitions).set({ config: sql`json_remove(${volumeDefinitions.config}, ${reportPath(agentSlug)})` })
    .where(and(eq(volumeDefinitions.id, volumeId), eq(volumeDefinitions.type, 'github'), sql`json_valid(${volumeDefinitions.config})`)).run()
}

const parseJson = (text: string | null | undefined): unknown => {
  try { return text ? JSON.parse(text) : null } catch { return null }
}
/** Drive cards read the state's status and error. */
const announce = (before: GithubDriveState, after: GithubDriveState | undefined) => {
  if (after && (after.status !== before.status || after.error !== before.error)) globalFeed.publish({ type: 'volume_attention_changed' })
}

async function queueImport(volumeId: string) {
  await taskManager().at(Date.now(), `${GITHUB_DRIVE_IMPORT_TASK}:${volumeId}`, { taskType: GITHUB_DRIVE_IMPORT_TASK, payload: { volumeId } })
}

export const INITIAL_GITHUB_DRIVE_STATE: GithubDriveState = { hostHead: null, githubHead: null, etag: null, checkedAt: null, importing: null, status: 'preparing', error: null }

/**
 * The drive's state after checking GitHub, at most once per interval. Callers that lose the race to
 * check read the state as it is. A moved branch queues an import, a refusal pauses sync and keeps the copy.
 */
export async function checkGithubDrive(drive: GithubDrive, force = false): Promise<GithubDriveState> {
  const now = Date.now()
  await db.update(volumeDefinitions).set({ config: sql`json_set(${volumeDefinitions.config}, '$.sync', json(${JSON.stringify(INITIAL_GITHUB_DRIVE_STATE)}))` })
    .where(and(eq(volumeDefinitions.id, drive.id), sql`json_extract(${volumeDefinitions.config}, '$.sync') IS NULL`)).run()
  const row = await state(drive.id)
  if (!row) throw new WorkspaceFileError('not-found', 'The drive was removed.')
  if (!force && row.checkedAt && now - row.checkedAt < FRESH_MS) return row
  if (!await writeGithubDrive(drive.id, { checkedAt: now }, stateIs('checkedAt', row.checkedAt))) return row
  const settled = row.hostHead ? 'ready' : 'preparing'
  try {
    const seen = await githubHeadIfChanged(drive.config, row.etag)
    const target = seen ? (seen.sha === row.githubHead ? null : seen.sha) : row.importing
    // An import queued for this commit keeps its job, its retries and the error it last met.
    if (target && target === row.importing) {
      if (seen) await writeGithubDrive(drive.id, { etag: seen.etag })
      return (await state(drive.id)) ?? row
    }
    const written = await writeGithubDrive(drive.id, { ...(seen ? { etag: seen.etag } : {}), importing: target, status: settled, error: null },
      stateIs('importing', row.importing), stateIs('githubHead', row.githubHead))
    if (written && target) await queueImport(drive.id)
  } catch (error) {
    // GitHub busy or down: serve the copy, and check again next interval.
    if (error instanceof VolumeError && (error.status === 429 || error.status === 503)) return row
    if (!(error instanceof WorkspaceFileError)) throw error
    await writeGithubDrive(drive.id, { status: 'paused', error: error.message })
  }
  const after = await state(drive.id)
  announce(row, after)
  return after ?? row
}

/** How long the ref listing waits for an import in progress, so a pull after a refused push brings GitHub's commit. */
const IMPORT_WAIT_MS = 10_000

/** The head a client should see: after the check, and after an import it started or found running, if that ends soon. */
export async function githubDriveHead(drive: GithubDrive, waitMs = IMPORT_WAIT_MS): Promise<string | null> {
  let row = await checkGithubDrive(drive)
  for (const deadline = Date.now() + waitMs; row.importing && row.status !== 'paused' && Date.now() < deadline;) {
    await new Promise(resolve => setTimeout(resolve, 250))
    row = (await state(drive.id)) ?? row
  }
  return row.hostHead
}

/** Git writes a folder's mode as 40000; GitHub's REST listing pads it to 040000. */
const gitMode = (mode: string) => mode === '040000' ? '40000' : mode

/** The drive's folders from GitHub's listing, each as the tree git would store, children before parents. */
function folders(listing: { path: string; mode: string; type: string; sha: string }[], root: string) {
  const byFolder = new Map<string, TreeEntry[]>([['', []]])
  for (const entry of listing) {
    if (root && !entry.path.startsWith(`${root}/`)) continue
    const relative = root ? entry.path.slice(root.length + 1) : entry.path
    const parent = path.posix.dirname(relative)
    const folder = parent === '.' ? '' : parent
    if (!byFolder.has(folder)) byFolder.set(folder, [])
    byFolder.get(folder)?.push({ mode: gitMode(entry.mode), name: path.posix.basename(relative), sha: entry.sha })
    if (entry.type === 'tree' && !byFolder.has(relative)) byFolder.set(relative, [])
  }
  return byFolder
}

/** Blobs of the new tree whose folder changed since the host's tree, with the path GitHub has them at. */
async function missingBlobs(store: GitStore, byFolder: Map<string, TreeEntry[]>, folder: string, oldSha: string | null, missing: Map<string, string>) {
  const old = oldSha ? decodeTree((await store.get(oldSha))?.body ?? Buffer.alloc(0)) : []
  const oldByName = new Map(old.map(entry => [entry.name, entry]))
  for (const entry of byFolder.get(folder) ?? []) {
    const before = oldByName.get(entry.name)
    if (before?.sha === entry.sha) continue
    const child = folder ? `${folder}/${entry.name}` : entry.name
    if (entry.mode === '40000') await missingBlobs(store, byFolder, child, before?.mode === '40000' ? before.sha : null, missing)
    else if (entry.mode !== '160000') missing.set(entry.sha, child)
  }
}

async function storeFromTarball(store: GitStore, drive: GithubDrive, target: string, missing: Map<string, string>) {
  const root = drive.config.path
  const response = await githubTarball(drive.config, target)
  if (!response.body) return
  for await (const entry of tarEntries(response.body)) {
    if (entry.type !== 'File' && entry.type !== 'SymbolicLink') continue
    // GitHub's archive puts everything under one owner-repo-sha folder.
    const repoPath = entry.path.split('/').slice(1).join('/')
    if (root && !repoPath.startsWith(`${root}/`)) continue
    const bytes = entry.type === 'File' ? Buffer.from(await entry.bytes()) : Buffer.from(entry.linkpath ?? '')
    const sha = objectSha({ type: 'blob', body: bytes })
    // A file .gitattributes rewrites or leaves out of archives does not match: it is fetched alone below.
    if (!missing.has(sha)) continue
    await store.put({ type: 'blob', body: bytes })
    missing.delete(sha)
  }
}

async function stored(store: GitStore, sha: string) {
  const object = await store.get(sha)
  if (!object) throw new Error(`The drive's copy is missing object ${sha}`)
  return object
}

/** Copies GitHub's commit `target` into the host as a snapshot on top of the host's head. */
export async function importGithubDrive(drive: GithubDrive): Promise<void> {
  const row = await state(drive.id)
  const target = row?.importing
  if (!row || !target) return
  const store = gitStore(drive.id)
  const [info, listing] = await Promise.all([githubCommitInfo(drive.config, target), githubTree(drive.config, target)])
  const byFolder = folders(listing, drive.config.path)
  const hostTree = row.hostHead ? decodeCommit((await stored(store, row.hostHead)).body).tree : null

  const missing = new Map<string, string>()
  await missingBlobs(store, byFolder, '', hostTree, missing)
  const sizes = new Map(listing.map(entry => [entry.sha, entry.size ?? 0]))
  const bytes = [...missing.keys()].reduce((sum, sha) => sum + (sizes.get(sha) ?? 0), 0)
  if (missing.size && (!row.hostHead || missing.size > BLOB_FILES || bytes > BLOB_BYTES)) await storeFromTarball(store, drive, target, missing)
  const limit = pLimit(4)
  await Promise.all([...missing.keys()].map(sha => limit(async () => store.put({ type: 'blob', body: await githubBlob(drive.config, sha) }))))

  // Children first: a folder's tree names its subfolders by the SHA computed here.
  const shas = new Map<string, string>()
  for (const folder of [...byFolder.keys()].sort((a, b) => b.split('/').length - a.split('/').length)) {
    const children = (byFolder.get(folder) ?? []).map(entry => {
      const child = folder ? `${folder}/${entry.name}` : entry.name
      return entry.mode === '40000' ? { ...entry, sha: shas.get(child) ?? entry.sha } : entry
    })
    shas.set(folder, await store.put({ type: 'tree', body: encodeTree(children) }))
  }
  const tree = shas.get('') ?? ''
  let hostHead = row.hostHead
  if (tree !== hostTree) {
    const time = (date: string) => Math.floor(Date.parse(date) / 1000)
    hostHead = await store.put({ type: 'commit', body: encodeCommit({
      tree, parents: row.hostHead ? [row.hostHead] : [],
      author: { name: info.author.name, email: info.author.email, time: time(info.author.date), tz: '+0000' },
      committer: { ...SNAPSHOT_COMMITTER, time: time(info.committer.date), tz: '+0000' },
      message: `${info.message.trimEnd()}\n\nGitHub-Commit: ${target}\n`,
    }) })
  }
  if (!await writeGithubDrive(drive.id, { hostHead, githubHead: target, status: 'ready', error: null }, stateIs('hostHead', row.hostHead))) {
    throw new Error(`The drive ${drive.id} moved while it was importing`)
  }
  // A check may have seen GitHub move again meanwhile: its target stays, and is copied next.
  if (!await writeGithubDrive(drive.id, { importing: null }, stateIs('importing', target))) {
    // GitHub moved again meanwhile, perhaps back to the commit it had: the next check reads its ref whole.
    await writeGithubDrive(drive.id, { etag: null })
    await queueImport(drive.id)
  }
  announce(row, await state(drive.id))
}

/** Queues again every import a drive row still holds. */
export async function resumeGithubDriveImports(): Promise<void> {
  const rows = await db.select({ id: volumeDefinitions.id }).from(volumeDefinitions)
    .where(and(eq(volumeDefinitions.type, 'github'), sql`json_extract(CASE WHEN json_valid(${volumeDefinitions.config}) THEN ${volumeDefinitions.config} END, '$.sync.importing') IS NOT NULL`)).all()
  for (const { id } of rows) await queueImport(id)
}

/** Pauses the drive with the import's error, and returns whether that error is new to it. */
async function importFailed(volumeId: string, target: string, error: unknown): Promise<boolean> {
  const row = await state(volumeId)
  if (!row) return false
  const message = `Copying GitHub's latest commit failed: ${error instanceof Error ? error.message : 'unknown error'}`
  if (!await writeGithubDrive(volumeId, { status: 'paused', error: message }, stateIs('importing', target))) return false
  announce(row, await state(volumeId))
  return row.error !== message
}

export async function loadGithubDrive(volumeId: string): Promise<GithubDrive | null> {
  const row = await db.select().from(volumeDefinitions).where(eq(volumeDefinitions.id, volumeId)).get()
  const config = githubVolumeConfigSchema.safeParse(row?.type === 'github' ? parseJson(row.config) : null)
  return config.success ? { id: volumeId, config: config.data } : null
}

/**
 * Deletes every object reachable from `head`, the drive's last host head. The drive's row is already gone.
 * Children go before the objects that name them, so a retry after a failure still reaches what is left.
 */
async function deleteObjects(volumeId: string, head: string): Promise<void> {
  const store = gitStore(volumeId)
  const seen = new Set<string>()
  const queue = [head]
  while (queue.length) {
    const sha = queue.pop() ?? ''
    if (seen.has(sha)) continue
    seen.add(sha)
    const object = await store.get(sha)
    if (object?.type === 'commit') {
      const commit = decodeCommit(object.body)
      queue.push(commit.tree, ...commit.parents)
    } else if (object?.type === 'tree') {
      queue.push(...decodeTree(object.body).filter(entry => entry.mode !== '160000').map(entry => entry.sha))
    }
  }
  for (const sha of [...seen].reverse()) await store.remove(sha)
}

export const GITHUB_DRIVE_DELETE_TASK = 'github-drive.delete'

/** Queues the removal of a drive's stored objects, from the config its deleted row held. */
export async function removeGithubDrive(volumeId: string, config: string): Promise<void> {
  const head = z.object({ sync: z.object({ hostHead: githubOidSchema }) }).safeParse(parseJson(config)).data?.sync.hostHead
  lastGithubDriveState.delete(volumeId)
  if (head) await taskManager().at(Date.now(), `${GITHUB_DRIVE_DELETE_TASK}:${volumeId}`, { taskType: GITHUB_DRIVE_DELETE_TASK, payload: { volumeId, head } })
}

const deletePayloadSchema = z.object({ volumeId: z.string(), head: githubOidSchema })

class GithubDriveDeleteTask extends Task<z.infer<typeof deletePayloadSchema>> {
  readonly type = GITHUB_DRIVE_DELETE_TASK
  readonly payloadSchema = deletePayloadSchema
  readonly retryPolicy = { delaysMs: [30_000, 300_000] }

  async execute({ volumeId, head }: z.infer<typeof deletePayloadSchema>): Promise<TaskResult<z.infer<typeof deletePayloadSchema>>> {
    await deleteObjects(volumeId, head)
    return { kind: 'done' }
  }
}
export const githubDriveDeleteTask = new GithubDriveDeleteTask()

const payloadSchema = z.object({ volumeId: z.string() })
/** Retries a failed import runs before the drive shows it as paused: about 2 minutes, past a GitHub cooldown. */
const QUICK_RETRIES = 5
const FIRST_RETRY_MS = 5_000
const MAX_RETRY_MS = 15 * 60_000

/** The wait after a failed import: doubling to a cap, with equal jitter so drives that failed together retry apart. */
export function importRetryDelay(attempt: number, random = Math.random): number {
  const ceiling = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (attempt - 1))
  return ceiling / 2 + random() * (ceiling / 2)
}

class GithubDriveImportTask extends Task<z.infer<typeof payloadSchema>> {
  readonly type = GITHUB_DRIVE_IMPORT_TASK
  readonly payloadSchema = payloadSchema

  // Until it lands, or GitHub moves on and a new job replaces it.
  async execute({ volumeId }: z.infer<typeof payloadSchema>, { attempt, now }: TaskContext): Promise<TaskResult<z.infer<typeof payloadSchema>>> {
    let target: string | null = null
    try {
      const [drive, row] = await Promise.all([loadGithubDrive(volumeId), state(volumeId)])
      target = row?.importing ?? null
      if (drive) await importGithubDrive(drive)
    } catch (error) {
      const refused = error instanceof WorkspaceFileError
      const report = (failure: unknown) => captureException(failure, { tags: { area: 'gamut-drives', op: 'github-import' } })
      // Refusals are the user's to fix and outages pass, so only another failure reaches Sentry, once per new error.
      const expected = refused || error instanceof VolumeError
      if (target && (refused || attempt > QUICK_RETRIES)) {
        const isNew = await importFailed(volumeId, target, error)
          .catch(failure => { report(new Error(`Pausing a failed GitHub import failed: ${failure instanceof Error ? failure.name : 'unknown'}`)); return false })
        if (isNew && !expected) report(error)
      } else if (!target && attempt === QUICK_RETRIES + 1) report(error)
      return { kind: 'retry', at: Math.round(now() + importRetryDelay(attempt)) }
    }
    return { kind: 'done' }
  }
}
export const githubDriveImportTask = new GithubDriveImportTask()
