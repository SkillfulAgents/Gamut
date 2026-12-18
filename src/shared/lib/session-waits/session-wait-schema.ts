import { z } from 'zod'
import { sessionTurnOutcomeSchema } from '@shared/lib/container/session-turn-outcome-schema'
import { pendingUserInputRequestSchema } from '@shared/lib/tools/requests/request-schema'

const sessionAddress = z.object({ agentSlug: z.string(), sessionId: z.string() })

/** Who is waiting. */
export const waiterSchema = z.discriminatedUnion('type', [
  sessionAddress.extend({ type: z.literal('session') }),
])
export type SessionWaiter = z.infer<typeof waiterSchema>

/** Another session settling. `toolUseId` is the invoke_agent call, for the caller's card. */
const agentSessionOn = sessionAddress.extend({ kind: z.literal('agent-session'), toolUseId: z.string().optional() })
/** A person answering a request card the waiter's session raised. */
const userRequestOn = z.object({ kind: z.literal('user-request'), agentSlug: z.string(), requestId: z.string() })

const wakeOn = z.object({ kind: z.literal('wake') })

/** What it waits on. */
export const waitOnSchema = z.discriminatedUnion('kind', [agentSessionOn, userRequestOn, wakeOn])
export type WaitOn = z.infer<typeof waitOnSchema>

/** How a turn of the waited-on session ended, as its actor reported it, and when the host heard it (epoch ms). */
export const settleSchema = z.object({ outcome: sessionTurnOutcomeSchema.shape.status, error: z.string().optional(), at: z.number() })
export type Settle = z.infer<typeof settleSchema>

/** Why a callee that settled has not finished: each gets the waiter one note. */
const pauseCauseSchema = z.enum(['wake', 'wait', 'person'])
export type PauseCause = z.infer<typeof pauseCauseSchema>

export const WAIT_OUTCOMES = [...sessionTurnOutcomeSchema.shape.status.options, 'deleted', 'lost'] as const
export type WaitOutcome = (typeof WAIT_OUTCOMES)[number]

const agentSessionWaitDataSchema = z.object({
  waiter: waiterSchema,
  on: agentSessionOn,
  /** Epoch ms the prompt started being delivered: only waits the callee opened since then pause it. */
  since: z.number(),
  /** The callee's last reply before the prompt: an older one is not its answer. */
  replyBoundary: z.string().optional(),
  /** The requests the callee already had open when the row opened: none of them pauses it. */
  cardsBefore: z.array(z.string()),
  /** The pause causes the waiter has had its note for. */
  noted: z.array(pauseCauseSchema),
  /** The latest settle heard after the latest turn start: it answers once the callee has no pause left. */
  settled: settleSchema.optional(),
  /** Epoch ms the host heard the callee's latest turn start: a settle heard before it is an earlier turn's. */
  turnAt: z.number().optional(),
  /** The finish notice, composed once under the wait's claim: a retry sends it as it was, whatever the callee did since. */
  notice: z.object({ text: z.string(), outcome: z.enum(WAIT_OUTCOMES) }).optional(),
  /** Epoch ms a notice that certainly did not go first failed: retries stop a wake's retry window later. */
  firstFailedAt: z.number().optional(),
  /** The notice went, or may have: a later look only deletes the row, it never sends again. */
  delivered: z.boolean().optional(),
})
const userRequestWaitDataSchema = z.object({
  waiter: waiterSchema,
  on: userRequestOn,
  /** The request as its card shows it, marked detached: every read of the agent's open requests returns it. */
  request: pendingUserInputRequestSchema,
  /** The answer's message, or a Stop's (`closed`), composed once: every try sends it as it was. Its uuid finds a send that may have landed. */
  notice: z.object({ text: z.string(), uuid: z.string(), outcome: z.enum(['answered', 'declined', 'closed']) }).optional(),
  /** Epoch ms the answer first failed to go: the sweep tries again for a wake's retry window, then the session's next read does. */
  firstFailedAt: z.number().optional(),
})

const wakeWaitDataSchema = z.object({
  waiter: waiterSchema,
  on: wakeOn,
  wakeAt: z.number(),
  scheduleExpression: z.string(),
  note: z.string(),
  summary: z.string().nullish(),
  timezone: z.string().nullish(),
  createdByUserId: z.string().nullish(),
})
export const wakePatchSchema = wakeWaitDataSchema.pick({ wakeAt: true, scheduleExpression: true, note: true }).partial()

/** The `data` column of each kind's rows. A new kind adds its schema here and its variant to `waitOnSchema`. */
const waitDataSchemas = { 'agent-session': agentSessionWaitDataSchema, 'user-request': userRequestWaitDataSchema, wake: wakeWaitDataSchema } as const
export const sessionWaitDataSchema = z.union([agentSessionWaitDataSchema, userRequestWaitDataSchema, wakeWaitDataSchema])

export type WaitKind = keyof typeof waitDataSchemas

/**
 * What `open` does when the waiter already holds a wait on the same thing. A
 * session invoked again is a new wait: the old row's state is not carried over.
 * A request's id is the request itself: its row may hold the answer already kept.
 */
export const reopenPolicy: Record<WaitKind, 'replace' | 'keep'> = { 'agent-session': 'replace', 'user-request': 'keep', wake: 'replace' }
type DataByKind = { [K in WaitKind]: z.infer<(typeof waitDataSchemas)[K]> }
/** One kind's row data. Without a kind, an agent-session wait's. */
export type SessionWaitData<K extends WaitKind = 'agent-session'> = DataByKind[K]
export type AnySessionWait = { [K in WaitKind]: DataByKind[K] & { id: string; createdAt: Date } }[WaitKind]
export type SessionWait<K extends WaitKind = 'agent-session'> = Extract<AnySessionWait, { on: { kind: K } }>

/** The waits of one kind, narrowed. */
export function ofKind<K extends WaitKind>(waits: AnySessionWait[], kind: K): SessionWait<K>[] {
  return waits.filter((wait): wait is SessionWait<K> => wait.on.kind === kind)
}

/** The `waiter_key` column. */
export function waiterKey(waiter: SessionWaiter): string {
  switch (waiter.type) {
    case 'session': return `session:${waiter.agentSlug}/${waiter.sessionId}`
  }
}

/** The `on_key` column: how each kind's resolver finds the rows waiting on it. */
export function onKey(on: WaitOn): string {
  switch (on.kind) {
    case 'agent-session': return `${on.agentSlug}/${on.sessionId}`
    case 'wake': return 'wake'
    case 'user-request': return `${on.agentSlug}/${on.requestId}`
  }
}
