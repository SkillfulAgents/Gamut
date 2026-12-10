import { Hono, type Context } from 'hono'
import { IsAgent } from '../middleware/auth'
import { agentsWithVolume, getMounts, resolveVolume } from '@shared/lib/services/mount-service'
import { agents } from '@shared/lib/agent-actor'
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'
import { background } from '@shared/lib/background'
import { forgetGithubGitListing } from '@shared/lib/volumes/github-git-mountable-volume'
import { VolumeError } from '@shared/lib/volumes/volume-error'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { HttpBindings } from '@hono/node-server'
import { allowStreamingUpload } from '@shared/lib/streaming-upload-timeout'
import { writeProxyAuditEntry } from '@shared/lib/proxy/audit'

type Env = { Variables: { agentSlug: string }; Bindings: HttpBindings }
type Service = 'git-upload-pack' | 'git-receive-pack'

// Git smart HTTP for a GitHub drive's own repository and branch, read from the drive, never from the request.
// A prefix of its own, so no WebDAV path inside a drive can collide with git's.
const volumeGit = new Hono<Env>()

volumeGit.use('*', IsAgent())

function serviceOf(name: string | undefined): Service | null {
  return name === 'git-upload-pack' || name === 'git-receive-pack' ? name : null
}

const MAX_COMMAND_BYTES = 64 * 1024

/** Why the drive refuses one receive-pack command, or null when it may pass. */
export function pushRefusal(ref: string, newId: string, branch: string): string | null {
  return ref === `refs/heads/${branch}` && /^0+$/.test(newId) ? "this drive's branch can't be deleted" : null
}

function pkt(line: string): string {
  return (Buffer.byteLength(line) + 4).toString(16).padStart(4, '0') + line
}

/** The receive-pack reply that rejects every command, so git prints each reason instead of a bare HTTP error. */
function refusalReport(commands: { ref: string; reason: string | null }[], sideBand: boolean): string {
  const statuses = ['unpack ok\n', ...commands.map(({ ref, reason }) => `ng ${ref} ${reason ?? 'another ref in this push was refused'}\n`)]
  // One band packet per line keeps each under plain side-band's 1000-byte limit. A ref too long for that fails the whole push.
  const lines = statuses.some(line => Buffer.byteLength(line) > 990) ? ['unpack a ref name in this push is too long\n'] : statuses
  return sideBand ? lines.map(line => pkt(`\x01${pkt(line)}`)).join('') + pkt('\x010000') + '0000' : lines.map(pkt).join('') + '0000'
}

type CheckedPush = { body: ReadableStream<Uint8Array>; moves: boolean } | { report: string } | null

/** Reads the push's command lines up to the flush packet. Replays the whole body when every command may pass, saying whether one moves the drive's branch, else drains it and answers with a refusal report. Null when it cannot be read as commands. */
async function checkedPush(body: ReadableStream<Uint8Array>, branch: string): Promise<CheckedPush> {
  const reader = body.getReader()
  let buffered: Uint8Array = new Uint8Array(0)
  const need = async (bytes: number) => {
    while (buffered.length < bytes) {
      const { done, value } = await reader.read()
      if (done) return false
      buffered = concat(buffered, value)
    }
    return true
  }
  const unreadable = async () => { await reader.cancel(); return null }
  const commands: { ref: string; reason: string | null }[] = []
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let capabilities = ''
  let moves = false
  let offset = 0
  for (;;) {
    if (!await need(offset + 4)) return unreadable()
    const head = new TextDecoder().decode(buffered.subarray(offset, offset + 4))
    if (!/^[0-9a-f]{4}$/.test(head)) return unreadable()
    const length = parseInt(head, 16)
    if (length === 0) break
    if (length < 4 || offset + length > MAX_COMMAND_BYTES || !await need(offset + length)) return unreadable()
    let text: string
    try { text = decoder.decode(buffered.subarray(offset + 4, offset + length)) } catch { return unreadable() }
    const [line, caps] = text.replace(/\n$/, '').split('\0')
    offset += length
    if (/^shallow [0-9a-f]{40,64}$/.test(line)) continue
    const [, oldId, newId, ref] = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/.exec(line) ?? []
    if (!ref) return unreadable()
    if (commands.length === 0) capabilities = caps ?? ''
    moves ||= ref === `refs/heads/${branch}` && oldId !== newId
    commands.push({ ref, reason: pushRefusal(ref, newId, branch) })
  }
  if (commands.some(({ reason }) => reason)) {
    while (!(await reader.read()).done) { /* git expects the server to read the pack before it replies */ }
    return { report: refusalReport(commands, capabilities.split(' ').some(cap => cap.startsWith('side-band'))) }
  }
  const prefix = buffered
  return { moves, body: new ReadableStream({
    start(controller) { controller.enqueue(prefix) },
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel(reason) { return reader.cancel(reason) },
  }) }
}

/** Passes the reply through unchanged and calls `seen` the first time `needle` passes, even across chunks. */
function watchReply(body: ReadableStream<Uint8Array>, needle: string, seen: () => void): ReadableStream<Uint8Array> {
  const target = Buffer.from(needle)
  let tail: Buffer | null = Buffer.alloc(0)
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (tail) {
        const window = Buffer.concat([tail, chunk])
        tail = window.includes(target) ? null : window.subarray(Math.max(0, window.length - target.length + 1))
        if (!tail) seen()
      }
      controller.enqueue(chunk)
    },
  }))
}

/** Tells every other agent on the drive, in its live sessions, that the branch moved. Starts no turn, and never fails the push. */
async function noticePush(volumeId: string, pusher: string, branch: string): Promise<void> {
  const others = (await agentsWithVolume(volumeId)).filter(slug => slug !== pusher)
  await Promise.all((await agents.getMany(others)).map(async actor => {
    try {
      const live = await actor.live()
      const sessionIds = new Set([...live.activeSessionIds, ...live.awaitingSessionIds])
      if (sessionIds.size === 0) return
      // A read-only clone cannot pull. It moves to the branch at its next start.
      const mount = (await getMounts(actor.slug)).find(mount => mount.volumeId === volumeId)
      if (!mount || mount.readOnly) return
      const { name } = mount
      // The mount name is user text: quoted, it cannot read as prompt structure.
      const content = `${SYSTEM_MESSAGE_PREFIX}Another agent pushed to the GitHub drive at ${JSON.stringify(`/mounts/${name}`)} (branch ${JSON.stringify(branch)}). Run \`git pull --rebase\` there before you change it.`
      await Promise.all([...sessionIds].map(sessionId => actor.messages.deliver({ sessionId, content, options: { shouldQuery: false } })))
    } catch (error) {
      console.error(`[volume-git] Could not tell ${actor.slug} about a push:`, error)
    }
  }))
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.length + b.length)
  joined.set(a)
  joined.set(b, a.length)
  return joined
}

async function forward(c: Context<Env>, volumeId: string, service: Service | null, rest: string): Promise<Response> {
  const mount = await resolveVolume(c.get('agentSlug'), volumeId)
  if (!mount?.ops.git) return c.body(null, 403)
  if (!service) return c.body(null, 404)
  // Git prints a text/plain error body as the remote's message.
  if (service === 'git-receive-pack' && mount.readOnly) return c.text('this drive is read-only', 403)
  const { branch } = mount.ops.git
  const driveId = mount.volumeId

  let body: ReadableStream<Uint8Array> | null = c.req.raw.body
  let moves = false
  if (c.req.method === 'POST' && service === 'git-receive-pack') {
    // Git never encodes a push body, and the command check reads it raw.
    if (c.req.header('content-encoding')) return c.body(null, 403)
    let checked: CheckedPush
    try {
      checked = body && await checkedPush(body, branch)
    } catch (error) {
      if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
      throw error
    }
    if (!checked) return c.body(null, 403)
    // A refused push drains under the whole-request deadline. Only a forwarded one may stream past it.
    if ('report' in checked) return c.body(checked.report, 200, { 'content-type': 'application/x-git-receive-pack-result' })
    allowStreamingUpload(c.env?.incoming)
    body = checked.body
    moves = checked.moves
  }

  let remote: { url: string; authorization: string; accountId: string }
  try {
    remote = await mount.ops.gitRemote()
  } catch (error) {
    // Git prints the text as the remote's message, so the agent sees why.
    if (error instanceof VolumeError) return c.text(error.message, error.status)
    if (error instanceof WorkspaceFileError) return c.text(error.message, 403)
    throw error
  }
  const headers = new Headers({ Authorization: remote.authorization })
  for (const name of ['accept', 'content-type', 'content-encoding', 'git-protocol']) {
    const value = c.req.header(name)
    if (value) headers.set(name, value)
  }
  let upstream: Response
  const started = Date.now()
  const audit = (statusCode: number | undefined, errorMessage?: string) => {
    if (c.req.method !== 'POST' || service !== 'git-receive-pack') return
    background(writeProxyAuditEntry({
      agentSlug: c.get('agentSlug'), accountId: remote.accountId, toolkit: 'github', targetHost: 'github.com', targetPath: `${remote.url.replace('https://github.com/', '')}/${rest}`,
      method: 'POST', statusCode, durationMs: Date.now() - started, policyDecision: 'allow', ...(errorMessage ? { errorMessage } : {}),
    }, { analytics: false }), { name: 'volume-git.audit-push' })
  }
  try {
    upstream = await fetch(`${remote.url}/${rest}`, {
      method: c.req.method, headers, body, redirect: 'manual', signal: c.req.raw.signal,
      // A ReadableStream body is rejected by Node's fetch without this.
      ...(body ? { duplex: 'half' } : {}),
    } as RequestInit)
  } catch (error) {
    audit(undefined, error instanceof Error ? error.message : 'GitHub request failed')
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
    console.error('[volume-git] GitHub request failed:', error)
    return c.body(null, 502)
  }
  // A redirect is a renamed or moved repository: git cannot follow it through the host, so the next request asks for its name again.
  const moved = upstream.status >= 300 && upstream.status < 400
  if (upstream.status === 401 || moved) mount.ops.forgetGitRemote()
  audit(upstream.status)
  const reply = new Headers()
  for (const name of ['content-type', 'cache-control']) {
    const value = upstream.headers.get(name)
    if (value) reply.set(name, value)
  }
  const pushed = moves && upstream.ok && upstream.body
    ? watchReply(upstream.body, `ok refs/heads/${branch}\n`, () => {
      background(forgetGithubGitListing(driveId), { name: 'volume-git.forget-listing' })
      background(noticePush(driveId, c.get('agentSlug'), branch), { name: 'volume-git.push-notice' })
    })
    : upstream.body
  if (moved) {
    await upstream.body?.cancel().catch(() => {})
    return c.text('the repository moved on GitHub, try again', 502)
  }
  // GitHub's 401 means the host's token failed. Passed through, git would ask the agent for credentials.
  return new Response(pushed, { status: upstream.status === 401 ? 502 : upstream.status, headers: reply })
}

volumeGit.get('/:volumeId/info/refs', (c) => forward(c, c.req.param('volumeId'), serviceOf(c.req.query('service')), `info/refs?service=${c.req.query('service')}`))
volumeGit.post('/:volumeId/:service', (c) => forward(c, c.req.param('volumeId'), serviceOf(c.req.param('service')), c.req.param('service')))

export default volumeGit
