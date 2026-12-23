import { reportSyncFailure, syncDrive, syncSourceFor } from '@shared/lib/services/drive-sync-service'
import { SYNC_BYTES, SYNC_HEADER, syncRequest, syncUpload } from '@shared/lib/volumes/drive-sync'
import { bodyLimit } from 'hono/body-limit'
import { volumeBrowseSchema } from '@shared/lib/volumes/volume-browser-schema'
import { Hono } from 'hono'
import { z } from 'zod'
import { Authenticated, getReadableAgentIds } from '../middleware/auth'
import { volumeViewer } from '../lib/volume-access'
import { serveVolumeFile, volumeErrorResponse } from '../lib/volume-file'
import { afterVolumeChange, changeDrives } from '../lib/mount-change'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'
import { background } from '@shared/lib/background'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'
import { volumeGrantSchema } from '@shared/lib/services/mount-schema'
import { grantVolumeOwner, requireVolumeManager, revokeVolumeOwner, volumeOwnerIds } from '@shared/lib/services/volume-access-service'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { searchInviteCandidates } from '@shared/lib/team-directory/invite-candidates'
import { DirectoryInviteError, inviteDirectoryPerson, notifyInvitedUser } from '@shared/lib/team-directory/invited-users'
import { assertManageableVolume, createVolumeDefinition, deleteVolumeDefinition, listVolumeDefinitions, reconnectLocalVolume, updateVolumeDefinition, openVolumeDefinition, listVolumeAttachments } from '@shared/lib/services/volume-service'

const routes = new Hono<{ Variables: { driveName: string } }>()
routes.use('*', Authenticated())
routes.onError((error, c) => {
  const known = volumeErrorResponse(c, error)
  if (known) return known
  if (error instanceof DirectoryInviteError) return c.json({ error: error.message }, error.status)
  if (c.req.path.endsWith('/sync')) {
    reportSyncFailure(error, c.req.method === 'GET' ? 'source' : c.req.header(SYNC_HEADER) ? 'upload' : 'scan-or-download')
    return c.json({ error: 'Sync failed. Scan again to check for changes.' }, 503)
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: 'Invalid drive configuration' }, 400)
  console.error('[volumes] Definition request failed:', error)
  if (c.req.path.endsWith('/folders') || c.req.path.endsWith('/file')) return c.json({ error: 'This drive is unavailable. Please try again.' }, 503)
  return c.json({ error: 'Could not update drives' }, 500)
})

// These routes authorize the definition before reaching the source. A private definition
// remains private even if the caller can see an agent that has it attached.
routes.get('/:id/sync', async c => {
  c.header('Cache-Control', 'private, no-store')
  return c.json(await syncSourceFor(c.req.param('id'), volumeViewer(c)))
})
routes.post('/:id/sync', async (c, next) => {
  const type = c.req.header('Content-Type')?.split(';')[0]
  if (type === 'application/octet-stream') {
    const header = c.req.header(SYNC_HEADER)
    if (!header || header.length > 8192) return c.json({ error: 'Missing or invalid sync metadata' }, 400)
    let metadata: unknown
    try { metadata = JSON.parse(header) }
    catch { return c.json({ error: 'Invalid sync metadata' }, 400) }
    const parsed = syncUpload.safeParse(metadata)
    if (!parsed.success) return c.json({ error: 'Invalid sync upload metadata' }, 400)
    const input = parsed.data
    const length = c.req.header('Content-Length')
    if (length && (Number(length) !== input.size || Number(length) > SYNC_BYTES)) {
      return c.json({ error: 'Incorrect upload size' }, 400)
    }
    // checkedStream also enforces the declared size for chunked requests.
    const body = c.req.raw.body ?? new Blob([]).stream()
    return c.json(await syncDrive(c.req.param('id'), volumeViewer(c), input, c.req.raw.signal, body))
  }
  if (type !== 'application/json') return c.json({ error: 'Unsupported sync request' }, 415)
  return bodyLimit({ maxSize: 64 * 1024 })(c, next)
}, async c => {
  const parsed = syncRequest.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Invalid sync request' }, 400)
  const input = parsed.data
  const result = await syncDrive(c.req.param('id'), volumeViewer(c), input, c.req.raw.signal)
  c.header('Cache-Control', 'private, no-store')
  if (result instanceof Response) {
    c.header('Content-Type', 'application/octet-stream')
    c.header('Content-Disposition', 'attachment')
    c.header('X-Content-Type-Options', 'nosniff')
    return c.body(result.body!)
  }
  return c.json(result)
})

routes.get('/:id/agents', async c => {
  const attachments = await listVolumeAttachments(c.req.param('id'), volumeViewer(c))
  const readable = await getReadableAgentIds(c, attachments.map(item => item.agentSlug))
  return c.json({ attachments: attachments.filter(item => readable.has(item.agentSlug)) })
})

routes.get('/:id/folders', async c => {
  const { path } = volumeBrowseSchema.parse(c.req.query())
  const volume = await openVolumeDefinition(c.req.param('id'), volumeViewer(c))
  const entries = (await volume.list(path))
    .filter(entry => entry.kind === 'file' || entry.kind === 'directory')
    .sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name))
    .map(entry => ({ name: entry.name, path: path ? `${path}/${entry.name}` : entry.name, type: entry.kind, mtimeMs: entry.mtimeMs }))
  return c.json({ root: '', path, entries, truncated: false })
})

routes.get('/:id/file', async c => {
  const { path } = volumeBrowseSchema.parse(c.req.query())
  if (!path) return c.json({ error: 'File path is required' }, 400)
  const volume = await openVolumeDefinition(c.req.param('id'), volumeViewer(c))
  return serveVolumeFile(c, volume, path)
})

routes.use('/:id/access/*', async (c, next) => {
  const drive = await requireVolumeManager(c.req.param('id'), volumeViewer(c))
  c.set('driveName', drive.name)
  return next()
})

routes.get('/:id/access/search-users', async c => {
  const owners = await volumeOwnerIds(c.req.param('id'))
  return c.json(await searchInviteCandidates(c.req.query('q'), owners))
})

routes.post('/:id/access', async c => {
  const id = c.req.param('id')
  const viewer = volumeViewer(c)
  const sharerId = getCurrentUserId(c)
  const input = volumeGrantSchema.parse(await c.req.json())
  const userId = 'userId' in input ? input.userId : (await inviteDirectoryPerson(input.directoryRef, sharerId)).userId
  await grantVolumeOwner(id, userId, viewer)
  globalFeed.publish({ type: 'volume_access_changed' })
  await logAuditEvent({ userId: getCurrentUserId(c), object: 'volume', objectId: id, action: 'granted', details: { targetUserId: userId, role: 'owner' } })
  background(notifyDriveInvite(userId, c.get('driveName'), sharerId), { name: 'drives.notify-invited-owner' })
  return c.json({ userId, role: 'owner' }, 201)
})

async function notifyDriveInvite(userId: string, driveName: string, sharerId: string) {
  const sharer = (await getUserSummaries([sharerId])).get(sharerId)
  await notifyInvitedUser(userId, { kind: 'drive-shared', driveName, byName: sharer?.name ?? 'A teammate' })
}

routes.delete('/:id/access/:userId', async c => {
  const { id, userId } = c.req.param()
  await revokeVolumeOwner(id, userId, volumeViewer(c))
  globalFeed.publish({ type: 'volume_access_changed' })
  await logAuditEvent({ userId: getCurrentUserId(c), object: 'volume', objectId: id, action: 'revoked', details: { targetUserId: userId } })
  return c.json({ success: true })
})

routes.get('/', async c => c.json(await listVolumeDefinitions(volumeViewer(c))))
routes.post('/', async c => {
  const { id, reused } = await createVolumeDefinition(await c.req.json(), volumeViewer(c))
  if (reused) return c.json({ id, reused }, 200)
  globalFeed.publish({ type: 'volume_attention_changed' })
  await logAuditEvent({ userId: getCurrentUserId(c), object: 'volume', objectId: id, action: 'created' })
  return c.json({ id, reused }, 201)
})
routes.patch('/:id', async c => {
  const id = c.req.param('id')
  const viewer = volumeViewer(c)
  await assertManageableVolume(id, viewer)
  const body = await c.req.json()
  await changeDrives(() => updateVolumeDefinition(id, body, viewer), { accessChanged: body?.visibility !== undefined, ...(body?.global === null && viewer.admin && { removes: row => row.global === true && row.volumeId === id }) })
  await logAuditEvent({ userId: getCurrentUserId(c), object: 'volume', objectId: id, action: 'updated' })
  return c.json({ success: true })
})
routes.post('/:id/reconnect', async c => {
  const id = c.req.param('id')
  await reconnectLocalVolume(id, await c.req.json(), volumeViewer(c))
  // An agent that started while the folder couldn't be opened mounts it now.
  await afterVolumeChange(id)
  await logAuditEvent({ userId: getCurrentUserId(c), object: 'volume', objectId: id, action: 'updated' })
  return c.json({ success: true })
})
routes.delete('/:id', async c => {
  const id = c.req.param('id')
  const viewer = volumeViewer(c)
  await assertManageableVolume(id, viewer)
  await changeDrives(() => deleteVolumeDefinition(id, viewer), { accessChanged: true, removes: row => row.global === true && row.volumeId === id })
  await logAuditEvent({ userId: getCurrentUserId(c), object: 'volume', objectId: id, action: 'deleted' })
  return c.json({ success: true })
})

export default routes
