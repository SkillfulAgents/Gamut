import { verifiedDownload } from '../volumes/drive-sync-download'
import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { captureException } from '@shared/lib/error-reporting'
import { getAccountProviderByName } from '../account-providers/provider-factory'
import { withRemoteAttribution } from '../volumes/remote-account'
import { db } from '@shared/lib/db'
import { volumeDefinitions } from '@shared/lib/db/schema'
import { driveRequest, driveUpload, stageDriveChunks, MULTIPART_MAX_BYTES, requireGoogleDriveAccount, withGoogleDriveAccount } from '../volumes/google-drive-client'
import { checkDriveRoot, driveChildren, driveFolderKey, googleDriveListingCache } from '../volumes/google-drive-mountable-volume'
import { type DriveFile, driveIdSchema, googleDriveVolumeConfigSchema, FOLDER_MIME_TYPE } from '../volumes/google-drive-schema'
import { EMPTY_HASH, SYNC_BYTES, SYNC_DEPTH, SYNC_LIMIT, SYNC_TOTAL, syncLimits, excluded, foldedPath, ignoreSyncEntry, syncFile, syncSegment, type SyncFile, type SyncRequest } from '../volumes/drive-sync'
import { throwIfUploadAborted, uploadChunks } from '../volumes/remote-transfer'
import { serialize } from '../volumes/remote-listing-cache'
import { manageableVolumes, storedDefinition, VolumeError, type VolumeViewer } from './volume-service'
import { logAuditEvent } from './audit-log-service'

const changed = () => new VolumeError('Google Drive changed. Try again to check the latest version.', 409)

async function source(id: string, viewer: VolumeViewer) {
  if (!viewer.userId) throw new VolumeError('Sign in to sync a private drive.', 403)
  const row = await db.select().from(volumeDefinitions).where(and(
    eq(volumeDefinitions.id, id), eq(volumeDefinitions.visibility, 'private'),
    eq(volumeDefinitions.type, 'googledrive'), manageableVolumes(viewer),
  )).get()
  if (!row) throw new VolumeError('Drive not found', 404)
  const config = googleDriveVolumeConfigSchema.parse(storedDefinition(row)?.config)
  const account = await requireGoogleDriveAccount(config.accountId, viewer)
  const key = createHash('sha256').update(JSON.stringify([viewer.userId, id, account.id, account.providerConnectionId, config.folderId])).digest('hex')
  return { ...config, key, account: account.displayName, connection: account.providerConnectionId }
}

// Only offer two-way sync on a reported full Drive grant. File permissions
// can still be narrower and are enforced by Google on every request.
async function canUpload(accountId: string) {
  return withRemoteAttribution(accountId, 'googledrive', async account => {
    const provider = getAccountProviderByName(account.providerName)
    const connection = await provider.getConnection(account.providerConnectionId, 'googledrive')
    return connection.status === 'ACTIVE' && !!connection.oauthScopes?.includes('https://www.googleapis.com/auth/drive')
  }).catch((error: unknown) => {
    reportSyncFailure(error, 'grant')
    throw new VolumeError('Could not check Google permissions. Retry shortly.', 503)
  })
}

// Upstream messages and schema issues can contain file contents, names or credentials.
// Keep the original call frames for diagnostics without forwarding their message.
export function reportSyncFailure(cause: unknown, action: string) {
  const error = new Error('Drive sync request failed')
  if (cause instanceof Error && cause.stack) {
    error.name = cause instanceof z.ZodError ? 'DriveResponseError' : 'DriveSyncError'
    const frames = cause.stack.split('\n').filter(line => /^\s+at /.test(line))
    error.stack = [`${error.name}: ${error.message}`, ...frames].join('\n')
  }
  captureException(error, { tags: { service: 'drive-sync', action } })
}

const about = z.object({ user: z.object({ permissionId: z.string().min(1) }) })
export async function syncSourceFor(id: string, viewer: VolumeViewer) {
  const { key, account, folderName, accountId, folderId, connection } = await source(id, viewer)
  return withGoogleDriveAccount(accountId, async current => {
    if (current.providerConnectionId !== connection) throw changed()
    // A renewed grant invalidates previews, but only a different Google user, root
    // or local owner should lose access to this browser's pairing.
    const [grant, info] = await Promise.all([
      canUpload(accountId),
      driveRequest(accountId, { method: 'GET', path: 'drive/v3/about', query: { fields: 'user(permissionId)' } }),
    ])
    const { user } = about.parse(await info.json())
    const pairKey = createHash('sha256').update(JSON.stringify([viewer.userId, id, accountId, user.permissionId, folderId])).digest('hex')
    return { key, pairKey, account, folder: folderName, canUpload: grant }
  })
}

const exceeds = (limit: string) => new VolumeError(`Drive folder exceeds ${limit}. Exclude files or choose a smaller folder.`, 400)
function regular(item: DriveFile) {
  const { name, id, version, sha256Checksum: hash, size } = item
  if (!syncSegment.safeParse(name).success || item.mimeType.startsWith('application/vnd.google-apps.') ||
      item.capabilities?.canDownload !== true || size === undefined || size > SYNC_BYTES || !hash || !version) return
  return syncFile.parse({ id, version, hash, size })
}

function children(account: string, folder: string, signal?: AbortSignal, name?: string) {
  return driveChildren(account, folder, { name, signal, maxItems: SYNC_LIMIT * 2, sha256: true })
}

async function root(account: string, folder: string, signal?: AbortSignal) {
  const response = await driveRequest(account, { method: 'GET', path: `drive/v3/files/${folder}`, query: { fields: 'mimeType,trashed' } }, { signal })
  const item = z.object({ mimeType: z.string(), trashed: z.boolean() }).parse(await response.json())
  if (item.trashed || item.mimeType !== FOLDER_MIME_TYPE) throw changed()
}

async function scan(account: string, folder: string, rules: string[], signal?: AbortSignal) {
  await root(account, folder, signal)
  const result: { name: string; file?: SyncFile; oversizedBytes?: number }[] = []
  const visited = new Set<string>()
  let total = 0
  const pending = [{ id: folder, prefix: '', ancestors: [] as string[] }]
  // Drive accepts multiple parent predicates. Bound the query length and
  // group by the returned parent so names in sibling folders stay independent.
  for (let start = 0; start < pending.length;) {
    const batch = pending.slice(start, start + 16)
    start += batch.length
    const ids = batch.map(dir => dir.id)
    for (const id of ids) {
      if (visited.has(id)) throw changed()
      visited.add(id)
    }
    const files = await driveChildren(account, ids[0], {
      signal, sha256: true, additionalParents: batch.slice(1).map(({ id }) => ({ id })), maxItems: SYNC_LIMIT * 2 * ids.length,
    })
    const byParent = Map.groupBy(files, file => {
      if (ids.length === 1) return ids[0]
      if (file.parents?.length !== 1 || !ids.includes(file.parents[0])) throw changed()
      return file.parents[0]
    })
    for (const { id, prefix, ancestors } of batch) {
      const items = byParent.get(id) ?? []
      if (items.length > SYNC_LIMIT * 2) throw exceeds('2,000 items in one folder before exclusions')
      const groups = Map.groupBy(items, item => foldedPath(item.name))
      for (const item of items) {
        // Drive permits slashes inside a single name. Never interpret them as descendants.
        if (item.name.includes('/') || ignoreSyncEntry(item.name)) continue
        const name = prefix + item.name
        if (excluded(name, rules)) continue
        const directory = item.mimeType === FOLDER_MIME_TYPE
        if (directory && syncSegment.safeParse(item.name).success && groups.get(foldedPath(item.name))?.length === 1) {
          if (ancestors.length >= SYNC_DEPTH) throw exceeds(syncLimits.depth)
          if (pending.length > SYNC_LIMIT) throw exceeds(syncLimits.folders)
          pending.push({ id: item.id, prefix: name + '/', ancestors: [...ancestors, item.id] })
          continue
        }
        const file = regular(item)
        if (file && ancestors.length && ancestors.every(id => id.length <= 128)) file.ancestors = ancestors
        total += file?.size ?? 0
        if (total > SYNC_TOTAL) throw exceeds(syncLimits.total)
        if (result.length >= SYNC_LIMIT) throw exceeds(syncLimits.files)
        const oversizedBytes = !directory && item.size !== undefined && item.size > SYNC_BYTES ? item.size : undefined
        result.push({ name, file, oversizedBytes })
      }
    }
  }
  return result
}

async function lookup(account: string, parent: string, name: string, signal?: AbortSignal) {
  const matches = await children(account, parent, signal, name)
  if (matches.length > 1 || (matches.length && matches[0].name !== name)) throw changed()
  return matches.at(0)
}

// Resolve from the authorized root every time. Never trust a caller-provided parent ID.
async function parentFor(account: string, folder: string, parts: string[], create: boolean, signal?: AbortSignal, ancestors?: string[]) {
  // Scan IDs are hints only. Check every parent/name edge (including duplicates)
  // in one fresh listing. Resolve long or newly created paths step by step.
  if (parts.length > 1 && ancestors?.length === parts.length && encodeURIComponent(parts.join('/')).length < 1024) {
    const edges = parts.map((name, i) => ({ id: i ? ancestors[i - 1] : folder, name }))
    const matches = await driveChildren(account, folder, {
      name: parts[0], signal, additionalParents: edges.slice(1), sha256: true, maxItems: SYNC_LIMIT * 2,
    })
    if (matches.length !== parts.length || new Set([folder, ...ancestors]).size !== parts.length + 1) throw changed()
    for (const [i, edge] of edges.entries()) {
      const item = matches.find(file => file.parents?.length === 1 && file.parents[0] === edge.id && file.name === edge.name)
      if (item?.id !== ancestors[i] || item.mimeType !== FOLDER_MIME_TYPE) throw changed()
    }
    return ancestors[ancestors.length - 1]
  }
  let parent = folder
  for (const name of parts) {
    const id = parent
    const resolve = async () => {
      let item = await lookup(account, id, name, signal)
      if (!item && create) {
        const response = await driveRequest(account, { method: 'POST', path: 'drive/v3/files',
          json: { name, mimeType: FOLDER_MIME_TYPE, parents: [id] }, query: { fields: 'id' } }, { signal })
        googleDriveListingCache.forget(driveFolderKey(account, id))
        const made = z.object({ id: driveIdSchema }).parse(await response.json())
        item = await lookup(account, id, name, signal)
        if (item?.id !== made.id) throw changed()
      }
      if (item?.mimeType !== FOLDER_MIME_TYPE) throw changed()
      return item.id
    }
    // Reads must not acquire another lock from inside a locked publication.
    parent = create ? await serialize([driveFolderKey(account, id)], resolve) : await resolve()
  }
  return parent
}

const revision = z.object({ version: z.string(), etag: z.string().min(1), parents: z.array(z.object({ id: driveIdSchema })) })
const storedId = z.object({ id: driveIdSchema })

// Hash while streaming. The final chunk cannot reach Drive until the entire
// request matches both the byte count and digest that the browser reviewed.
function checkedStream(body: ReadableStream<Uint8Array>, size: number, hash: string) {
  let length = 0
  const digest = createHash('sha256')
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      length += chunk.byteLength
      if (length > size) throw changed()
      digest.update(chunk)
      controller.enqueue(chunk)
    },
    flush() {
      if (length !== size || digest.digest('hex') !== hash) throw changed()
    },
  }))
}

// The mount uses v3 PATCH (including conversions). A stale v2 ETag was accepted
// on that path in live testing. Only v2 PUT rejected it for both media and resumable writes.
async function replace(account: string, file: SyncFile, tag: string, body: ReadableStream<Uint8Array>, size: number,
  authorize: () => Promise<void>, signal?: AbortSignal) {
  const path = `upload/drive/v2/files/${file.id}`
  const headers = { 'If-Match': tag, 'Content-Type': 'application/octet-stream' }
  if (size <= MULTIPART_MAX_BYTES) {
    const bytes = await new Response(body).arrayBuffer()
    await authorize()
    return driveRequest(account, { method: 'PUT', path, bytes, query: { uploadType: 'media', fields: 'id' }, headers }, { signal })
  }
  const session = await driveRequest(account, { method: 'PUT', path, json: {},
    query: { uploadType: 'resumable', fields: 'id' },
    headers: { 'If-Match': tag, 'X-Upload-Content-Type': 'application/octet-stream' },
  }, { staging: true, signal })
  const { total, commit } = await stageDriveChunks(session, uploadChunks(body, 4 * 1024 * 1024, signal),
    (request, staging) => driveRequest(account, request, { staging, signal }), { etag: tag, signal })
  if (total !== size) throw changed()
  await authorize()
  return commit()
}

export async function syncDrive(id: string, viewer: VolumeViewer, input: SyncRequest, signal?: AbortSignal, body?: ReadableStream<Uint8Array>) {
  const { accountId, folderId, key, connection } = await source(id, viewer)
  if (input.key !== key) throw changed()
  return withGoogleDriveAccount(accountId, async current => {
    if (current.providerConnectionId !== connection) throw changed()
    if (input.action === 'scan') return scan(accountId, folderId, input.exclusions ?? [], signal)
    return transferFile(id, viewer, input, accountId, folderId, signal, body)
  })
}

async function transferFile(id: string, viewer: VolumeViewer, input: Exclude<SyncRequest, { action: 'scan' }>,
  accountId: string, folderId: string, signal?: AbortSignal, body?: ReadableStream<Uint8Array>) {
  const { key, expected } = input
  const parts = input.name.split('/')
  const name = parts.pop()!
  const writing = input.action === 'upload'
  if (writing && !await canUpload(accountId)) throw new VolumeError('This Google connection is download only.', 403)
  await checkDriveRoot(driveFolderKey(accountId, folderId), () => root(accountId, folderId, signal))
  const parent = await parentFor(accountId, folderId, parts, writing && !expected, signal, expected?.ancestors)
  const folderKey = driveFolderKey(accountId, parent)
  const run = async () => {
    const item = await lookup(accountId, parent, name, signal)
    const current = item && regular(item)
    if ((item && !current) || current?.id !== expected?.id || current?.hash !== expected?.hash) throw changed()
    if (input.action === 'download') {
      if (!current || current.size === undefined) throw changed()
      if (!current.size) return new Response(new Uint8Array())
      const bytes = await verifiedDownload(current.size, current.hash, Range => driveRequest(accountId, {
        method: 'GET', path: `drive/v3/files/${current.id}`, query: { alt: 'media' }, headers: { Range },
      }, { signal }))
      return new Response(bytes)
    }
    if (current?.version !== expected?.version || !body) throw changed()
    if (current && current.hash !== EMPTY_HASH && !input.size && !input.confirmEmpty) {
      throw new VolumeError('Confirm replacing this Drive file with an empty file.', 409)
    }
    const stream = checkedStream(body, input.size, input.hash)
    const authorize = async () => {
      if ((await source(id, viewer)).key !== key || await parentFor(accountId, folderId, parts, false, signal, expected?.ancestors) !== parent) throw changed()
      throwIfUploadAborted(signal)
    }
    let stored: string
    try {
      if (current) {
        const meta = await driveRequest(accountId, { method: 'GET', path: `drive/v2/files/${current.id}`,
          query: { fields: 'etag,version,parents(id)' } }, { signal })
        const target = revision.parse(await meta.json())
        if (target.version !== current.version || !target.parents.some(p => p.id === parent)) throw changed()
        const response = await replace(accountId, current, target.etag, stream, input.size, authorize, signal)
        stored = storedId.parse(await response.json()).id
        if (stored !== current.id) throw changed()
      } else {
        const made = await driveUpload(accountId, { method: 'POST', path: 'upload/drive/v3/files', json: { name, parents: [parent] } },
          stream, { signal, publish: async send => {
            await authorize()
            if (await lookup(accountId, parent, name, signal)) throw changed()
            return send()
          } })
        stored = made.id
      }
    } finally {
      googleDriveListingCache.forget(folderKey)
    }
    await logAuditEvent({ userId: viewer.userId, object: 'volume', objectId: id, action: 'updated', details: { operation: 'sync' } })
    const result = await lookup(accountId, parent, name, signal)
    const file = result && regular(result)
    if (!file || file.id !== stored || file.hash !== input.hash || file.size !== input.size) throw changed()
    return file
  }
  if (!writing) return run()
  const keys = expected ? [folderKey, driveFolderKey(accountId, expected.id)] : [folderKey]
  return serialize(keys, run)
}
