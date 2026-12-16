import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { IsAgent } from '../middleware/auth'
import { readLimitedJsonBody } from '../lib/read-limited-json-body'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { VolumeError } from '@shared/lib/volumes/volume-error'
import { servedRange } from '@shared/lib/utils/http-range'
import { resolveVolume } from '@shared/lib/services/mount-service'
import { depthOf, destinationOf, multistatus, statusOf, volumePathOf } from '@shared/lib/volumes/webdav'
import type { HttpBindings } from '@hono/node-server'
import { allowStreamingUpload } from '@shared/lib/streaming-upload-timeout'
import { GithubMountableVolume } from '@shared/lib/volumes/github-mountable-volume'
import { infoRefs, receivePack, requestBody, uploadPack } from '@shared/lib/volumes/git/server'
import { reportGithubDrive } from '@shared/lib/volumes/github-drive'
import { globalFeed } from '@shared/lib/notifications/global-feed'

const RCLONE_FIRST_CHUNK_BYTES = 128 * 1024 * 1024
// Allowlisted, so a method added later is refused on a read-only mount.
const READ_METHODS = new Set(['PROPFIND', 'GET', 'HEAD'])

type Env = { Variables: { agentSlug: string }; Bindings: HttpBindings }

const volumes = new Hono<Env>()

// The URL id names an attachment. The agent token and attachment must match;
// a definition being public never grants an unattached agent WebDAV access.
volumes.use('*', IsAgent())

async function serve(c: Context<Env>, volumeId: string): Promise<Response> {
  const base = `/api/volumes/${volumeId}`
  // A volume that is not this agent's answers 403, never 404: rclone would show a 404 root as an empty folder.
  const mount = await resolveVolume(c.get('agentSlug'), volumeId)
  if (!mount) return c.body(null, 403)
  if (mount.readOnly && !READ_METHODS.has(c.req.method)) return c.body(null, 403)
  const { ops } = mount

  let path = ''
  try {
    // The raw path, as the agent files route reads it: Hono's c.req.path is already decoded.
    path = volumePathOf(new URL(c.req.url).pathname, base)
    switch (c.req.method) {
      case 'PROPFIND': {
        const depth = depthOf(c.req.header('depth'))
        const entry = await ops.stat(path)
        const children = depth === 1 && entry.kind === 'directory' ? await ops.list(path) : []
        const items = [
          { path, entry },
          ...children.map((child) => ({ path: path === '' ? child.name : `${path}/${child.name}`, entry: child })),
        ]
        return c.body(multistatus(base, items), 207, { 'Content-Type': 'application/xml; charset=utf-8' })
      }
      case 'GET':
      case 'HEAD': {
        const file = await ops.read(path)
        const served = servedRange(c.req.header('range'), file.size)
        // rclone ends every range at the size it last listed (fs.FixRangeOption) and reads in 128 MiB pieces or more,
        // so a range ending short of a smaller file's end means that size is stale: serving it would cut the file.
        if (served.range && served.range.end < file.size - 1 && served.range.end + 1 < RCLONE_FIRST_CHUNK_BYTES) {
          await file.close()
          return c.body(null, 416, { 'Content-Range': `bytes */${file.size}` })
        }
        // A whole-file answer stops at the size it advertised, so a file growing mid-read cannot overrun it.
        const range = served.range ?? (file.size > 0 ? { start: 0, end: file.size - 1 } : null)
        if (served.status === 416 || c.req.method === 'HEAD' || !range) {
          await file.close()
          return c.body(null, served.status, served.headers)
        }
        return c.body(await file.stream(range), served.status, served.headers)
      }
      case 'PUT':
        allowStreamingUpload(c.env?.incoming)
        await ops.write(path, c.req.raw.body ?? new Blob([]).stream(), c.req.raw.signal)
        return c.body(null, 201)
      case 'DELETE':
        await ops.delete(path)
        return c.body(null, 204)
      case 'MKCOL':
        // rclone makes the parent folder before every upload. One that exists answers from the
        // volume's cached listing, without waiting for the account's changes or calling the source.
        if (path && (await ops.stat(path).catch(() => null))?.kind === 'directory') throw new WorkspaceFileError('already-exists')
        await ops.mkdir(path)
        return c.body(null, 201)
      case 'MOVE': {
        const destination = destinationOf(c.req.header('destination'), base)
        await ops.move(path, destination)
        return c.body(null, 201)
      }
      default:
        return c.body(null, 405)
    }
  } catch (error) {
    if (error instanceof VolumeError) {
      return c.body(null, error.status, error.retryAfter === undefined ? undefined : { 'Retry-After': String(error.retryAfter) })
    }
    if (error instanceof WorkspaceFileError) return c.body(null, statusOf(c.req.method, path, error))
    throw error
  }
}

/** A push's request body, which receive-pack must read whole before it can parse the pack. */
const PUSH_REQUEST_BYTES = 20_000_000

async function bodyUpTo(stream: ReadableStream<Uint8Array> | null, max: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of stream ?? []) {
    total += chunk.length
    if (total > max) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// Git smart HTTP for a GitHub drive, under its attachment as WebDAV is. The service decides access:
// upload-pack reads, receive-pack writes. Any other drive answers the path as WebDAV.
async function git(c: Context<Env>, volumeId: string, service: string): Promise<Response> {
  const mount = await resolveVolume(c.get('agentSlug'), volumeId)
  if (!mount || !(mount.ops instanceof GithubMountableVolume)) return serve(c, volumeId)
  if (service !== 'git-upload-pack' && service !== 'git-receive-pack') return c.body(null, 404)
  // Git prints a text/plain error body as the remote's message.
  if (service === 'git-receive-pack' && mount.readOnly) return c.text('this drive is read-only', 403)
  const granted = mount.ops.gitRepo()
  // Access can change while a push uploads: it is read again right before publishing.
  const repo = { ...granted, publish: async (previous: string, next: string) => {
    const now = await resolveVolume(c.get('agentSlug'), volumeId)
    return now && !now.readOnly ? granted.publish(previous, next) : 'this drive is read-only'
  } }
  try {
    if (c.req.method === 'GET') return await infoRefs(repo, service)
    const raw = await bodyUpTo(c.req.raw.body, PUSH_REQUEST_BYTES)
    if (!raw) return c.text(`the push is over ${PUSH_REQUEST_BYTES / 1_000_000} MB`, 413)
    const body = requestBody(raw, c.req.header('Content-Encoding'), PUSH_REQUEST_BYTES)
    return service === 'git-upload-pack' ? await uploadPack(repo, body) : await receivePack(repo, body)
  } catch (error) {
    if (error instanceof VolumeError) return c.text(error.message, error.status)
    if (error instanceof WorkspaceFileError) return c.text(error.message, 403)
    throw error
  }
}

const count = z.number().int().min(0)
const driveStateSchema = z.object({ ahead: count, behind: count, dirty: count })

// Where the agent's copy of a GitHub drive stands, sent when it changes: the drive card and the detach and delete warnings show it.
volumes.post('/:volumeId/git/state', async (c) => {
  const mount = await resolveVolume(c.get('agentSlug'), c.req.param('volumeId'))
  if (!mount || !(mount.ops instanceof GithubMountableVolume)) return c.body(null, 404)
  const state = driveStateSchema.safeParse(await readLimitedJsonBody(c.req.raw, 1_000).catch(() => null))
  if (!state.success) return c.body(null, 400)
  await reportGithubDrive(c.get('agentSlug'), mount.ops.volumeId, state.data)
  globalFeed.publish({ type: 'volume_attention_changed' })
  return c.body(null, 204)
})
volumes.get('/:volumeId/git/info/refs', (c) => git(c, c.req.param('volumeId'), c.req.query('service') ?? ''))
volumes.post('/:volumeId/git/:service', (c) => git(c, c.req.param('volumeId'), c.req.param('service')))
volumes.all('/:volumeId', (c) => serve(c, c.req.param('volumeId')))
volumes.all('/:volumeId/*', (c) => serve(c, c.req.param('volumeId')))

export default volumes
