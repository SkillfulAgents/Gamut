import { z } from 'zod'
import { sessionTurnOutcomeSchema } from '@shared/lib/container/session-turn-outcome-schema'

const sessionAddress = z.object({ agentSlug: z.string(), sessionId: z.string() })

/** Who is waiting. */
export const waiterSchema = z.discriminatedUnion('type', [
  sessionAddress.extend({ type: z.literal('session') }),
])
export type SessionWaiter = z.infer<typeof waiterSchema>

/** What it waits on. */
export const waitOnSchema = z.discriminatedUnion('kind', [
  /** Another session settling. `toolUseId` is the invoke_agent call, for the caller's card. */
  sessionAddress.extend({ kind: z.literal('agent-session'), toolUseId: z.string().optional() }),
  /** A script running on this machine (`host/script-jobs.ts`), by the job id its agent knows it by. `toolUseId` is the call that started it, `label` what it does. */
  z.object({ kind: z.literal('host-script'), jobId: z.string(), toolUseId: z.string(), label: z.string().optional() }),
])
export type WaitOn = z.infer<typeof waitOnSchema>
export type WaitKind = WaitOn['kind']
export type WaitOnKind<K extends WaitKind> = Extract<WaitOn, { kind: K }>

/** The session a wait is on, when it is on one. */
export function waitedOnSession(on: WaitOn): { agentSlug: string; sessionId: string } | null {
  return on.kind === 'agent-session' ? { agentSlug: on.agentSlug, sessionId: on.sessionId } : null
}

/** How a turn of the waited-on session ended, as its actor reported it, and when the host heard it (epoch ms). */
export const settleSchema = z.object({ outcome: sessionTurnOutcomeSchema.shape.status, error: z.string().optional(), at: z.number() })
export type Settle = z.infer<typeof settleSchema>

/** Why a callee that settled has not finished: each gets the waiter one note. */
const pauseCauseSchema = z.enum(['wake', 'wait', 'script', 'person'])
export type PauseCause = z.infer<typeof pauseCauseSchema>

export const WAIT_OUTCOMES = [...sessionTurnOutcomeSchema.shape.status.options, 'deleted', 'lost'] as const
export type WaitOutcome = (typeof WAIT_OUTCOMES)[number]

/** What the waiter is told once its wait is over. */
const waitNoticeSchema = z.object({ text: z.string(), outcome: z.enum(WAIT_OUTCOMES) })
export type WaitNotice = z.infer<typeof waitNoticeSchema>

export const sessionWaitDataSchema = z.object({
  waiter: waiterSchema,
  on: waitOnSchema,
  /** Epoch ms what it waits on started. For a callee, when the prompt started being delivered: only waits it opened since then pause it. */
  since: z.number(),
  /** The callee's last reply before the prompt: an older one is not its answer. */
  replyBoundary: z.string().optional(),
  /** The requests the callee already had open when the row opened: none of them pauses it. */
  cardsBefore: z.array(z.string()).default([]),
  /** The pause causes the waiter has had its note for. */
  noted: z.array(pauseCauseSchema).default([]),
  /** The latest settle heard after the latest turn start: it answers once the callee has no pause left. */
  settled: settleSchema.optional(),
  /** Epoch ms the host heard the callee's latest turn start: a settle heard before it is an earlier turn's. */
  turnAt: z.number().optional(),
  /** The finish notice, composed once under the wait's claim: a retry sends it as it was, whatever the callee did since. */
  notice: waitNoticeSchema.optional(),
  /** Epoch ms a notice that certainly did not go first failed: retries stop a wake's retry window later. */
  firstFailedAt: z.number().optional(),
  /** The notice went, or may have: a later look only deletes the row, it never sends again. */
  delivered: z.boolean().optional(),
})
export type SessionWaitData = z.infer<typeof sessionWaitDataSchema>
export type SessionWaitInput = z.input<typeof sessionWaitDataSchema>
export type SessionWait<K extends WaitKind = WaitKind> = SessionWaitData & { id: string; createdAt: Date; on: WaitOnKind<K> }

export function isWaitOfKind<K extends WaitKind>(wait: SessionWait, kind: K): wait is SessionWait<K> {
  return wait.on.kind === kind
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
    case 'host-script': return on.jobId
  }
}
