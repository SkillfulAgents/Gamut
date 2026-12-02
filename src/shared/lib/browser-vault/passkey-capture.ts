import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { agents } from '@shared/lib/agent-actor'
import { appState, defineNamespace, reduceRecord } from '@shared/lib/app-state'
import { Task, taskManager, type TaskContext, type TaskResult } from '@shared/lib/background-work'
import { passkeySchema, type Passkey } from './vault-schemas'
import { passkeyWorksOn, savePasskey, type VaultAccount } from './vault-service'

/**
 * The owner asked for a sign-in method on an account: the agent's tab records
 * at once the passkey a page creates (passkey-keeper, record mode), and what it
 * creates for the account's site is sealed into the account. The agent adds a
 * passkey in the site's settings as a person would, with nothing to call: the
 * browser's own passkey prompt is answered by the recorder. Asked in the
 * sign-in card's box (armed when it is ticked), in Settings → Logins (armed at
 * the next sign-in with the account), or in the conversation (armed when the
 * agent passes it on). One recording per agent's session.
 *
 * The recording is a record in AppState, and the watch is a task that waits
 * once for a passkey and then schedules itself again. So any process can
 * start a recording, and the watch does not end with the process that
 * started it.
 */

/** How long the tab records: through the sign-in, and a task the agent finishes first. */
export const RECORD_MS = 30 * 60 * 1000
/** One wait for the page to create a passkey; the watch waits again until the recording ends. */
const TAKE_WAIT_MS = 60_000
const RECORD_PASSKEY_TASK = 'browser-vault.record-passkey'

const createdSchema = z.object({ credential: passkeySchema.nullable() })
const stateSchema = z.object({ armed: z.boolean(), mode: z.enum(['present', 'record']).nullable() })

const recordingSchema = z.object({
  /** New for each account recorded for: a watch goes on only while the recording is still its own. */
  id: z.string(),
  account: z.object({ id: z.string(), origin: z.string(), username: z.string() }),
  asked: z.union([z.object({ request: z.literal(true) }), z.object({ words: z.string() })]),
})
type Recording = z.infer<typeof recordingSchema>

/** `vault:passkey-recording:{agentSlug}:{sessionId}`. It is gone when the recording's time is up. */
const recordings = defineNamespace({
  name: 'vault:passkey-recording',
  consistency: 'strong',
  schema: recordingSchema,
  expiry: { ttlMs: RECORD_MS, onUpdate: 'reset' },
})

interface RecordingRequest {
  agentSlug: string
  sessionId: string
  account: Pick<VaultAccount, 'id' | 'origin' | 'username'>
  asked: Recording['asked']
}

async function post(agentSlug: string, path: string, body: Record<string, unknown>): Promise<Response> {
  return (await agents.require(agentSlug)).container.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** Arm the agent's tab to record a passkey for the account, and keep the one the page creates. */
export async function recordPasskeyFor(input: RecordingRequest): Promise<boolean> {
  const { agentSlug, sessionId, account } = input
  try {
    const arming = await post(agentSlug, '/browser/passkey/arm', { sessionId, mode: 'record', ttlMs: RECORD_MS, keep: true })
    if (!arming.ok) return false
  } catch (error) {
    console.error('[passkey-capture] Arming the tab to record failed:', error instanceof Error ? error.message : error)
    return false
  }
  const id = await reduceRecord(recordings.key(agentSlug, sessionId), (current) => {
    // Watching for this account already (the card's box, then the ask): it goes on a while longer.
    if (current?.account.id === account.id) return { result: current.id, value: current }
    const id = randomUUID()
    return { result: id, value: { id, account: { id: account.id, origin: account.origin, username: account.username }, asked: input.asked } }
  })
  await taskManager().at(Date.now(), `${RECORD_PASSKEY_TASK}:${agentSlug}:${sessionId}`, { taskType: RECORD_PASSKEY_TASK, payload: { agentSlug, sessionId, id } })
  return true
}

const payloadSchema = z.object({ agentSlug: z.string(), sessionId: z.string(), id: z.string() }).strict()
type Payload = z.infer<typeof payloadSchema>

/** One wait for the page to create a passkey. It runs again until the recording ends or another replaces it. */
class RecordPasskeyTask extends Task<Payload> {
  readonly type = RECORD_PASSKEY_TASK
  readonly payloadSchema = payloadSchema

  async execute(payload: Payload, ctx: TaskContext): Promise<TaskResult<Payload>> {
    const { agentSlug, sessionId, id } = payload
    const key = recordings.key(agentSlug, sessionId)
    const recording = (await appState().get(key))?.value
    if (recording?.id !== id) return { kind: 'done' }
    try {
      const taking = await post(agentSlug, '/browser/passkey/created', { waitMs: TAKE_WAIT_MS })
      const created = createdSchema.safeParse(await taking.json().catch(() => null))
      const passkey = taking.ok && created.success ? created.data.credential : null
      // Taken from the tab, it is this recording's to keep even if another
      // replaced it meanwhile: no other watch will see it. One for another
      // site (the tab went elsewhere) is not the account's: the watch goes on.
      if (passkey && !(await keep({ agentSlug, sessionId, ...recording }, passkey))) return { kind: 'next', at: ctx.now(), payload }
      if (!passkey) {
        // The tab let go (the time is up, the browser went, a sign-in's passkeys replaced it): nothing more comes.
        const state = stateSchema.safeParse(await (await (await agents.require(agentSlug)).container.fetch('/browser/passkey/state')).json().catch(() => null))
        if (state.success && state.data.armed && state.data.mode === 'record') return { kind: 'next', at: ctx.now(), payload }
      }
    } catch (error) {
      // The container went: the request stays on the account for the next sign-in.
      console.error('[passkey-capture] Watching for a passkey failed:', error instanceof Error ? error.message : error)
    }
    await reduceRecord(key, (current) => (current?.id === id ? { result: undefined, value: null } : { result: undefined }))
    return { kind: 'done' }
  }
}
export const recordPasskeyTask = new RecordPasskeyTask()

/**
 * One that works where the account signs in is sealed into it. The tab keeps
 * it until the recording's time is up: a site may ask for the new passkey at
 * once, to try it.
 */
async function keep(recording: RecordingRequest, passkey: Passkey): Promise<boolean> {
  const { agentSlug, sessionId, account } = recording
  const host = hostOf(account.origin)
  if (!host || !passkeyWorksOn(passkey.rpId, host)) {
    console.warn(`[passkey-capture] The page created a passkey for ${passkey.rpId}, which does not work on ${host}: not saved`)
    return false
  }
  try {
    await savePasskey({ agentSlug, accountId: account.id, sessionId, passkey, name: null, asked: recording.asked })
  } catch (error) {
    console.error('[passkey-capture] Saving the passkey failed:', error instanceof Error ? error.message : error)
  }
  return true
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).hostname
  } catch {
    return null
  }
}
