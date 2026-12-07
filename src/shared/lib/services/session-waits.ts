/**
 * Session waits: the host's record of what a session is idle on. One row per
 * wait, from the waiter session to what it waits on. Read by waiter, it says
 * why a session is idle; read by what is waited on, it says who to tell when
 * that resolves. A row is deleted when its wait resolves. The one kind so far
 * is an agent's session waiting on a session it invoked.
 */
import { randomUUID } from 'crypto'
import { and, eq, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@shared/lib/db'
import { changesOf } from '@shared/lib/db/batch'
import { inList } from '@shared/lib/db/bound-parameters'
import { sessionWaits as table, type SessionWaitRow } from '@shared/lib/db/schema'

export interface SessionRef {
  agentSlug: string
  sessionId: string
}

const sessionRefSchema = z.object({ agentSlug: z.string(), sessionId: z.string() })

/** What a settle reports. The host adds `deleted` and `lost`. */
export const SETTLE_OUTCOMES = ['completed', 'cancelled', 'error', 'container died'] as const
export type SettleOutcome = (typeof SETTLE_OUTCOMES)[number]
export type WaitOutcome = SettleOutcome | 'deleted' | 'lost'

/** Why a callee that settled has not finished: each gets the waiter one note. */
const pauseCauseSchema = z.enum(['wake', 'wait', 'person'])
export type PauseCause = z.infer<typeof pauseCauseSchema>

const agentSessionWaitSchema = z.object({
  waiter: sessionRefSchema,
  on: sessionRefSchema,
  /** Epoch ms the prompt started being delivered: only waits the callee opened since then pause it. */
  since: z.number(),
  /** The waiter's invoke started the callee's session, rather than continuing one. */
  createdCallee: z.boolean(),
  /** The callee's last reply before the prompt: an older one is not its answer. */
  replyBoundary: z.string().optional(),
  /** The requests the callee already had open when the row opened: none of them pauses it. */
  cardsBefore: z.array(z.string()),
  /** The pause causes the waiter has had its note for. */
  noted: z.array(pauseCauseSchema),
  /** The finish notice, composed once under the wait's claim: a retry sends it as it was, whatever the callee did since. */
  notice: z.object({ text: z.string(), outcome: z.enum([...SETTLE_OUTCOMES, 'deleted', 'lost']) }).optional(),
  /** Epoch ms a notice that certainly did not go first failed: retries stop a wake's retry window later. */
  firstFailedAt: z.number().optional(),
  /** The notice went, or may have: a later look only deletes the row, it never sends again. */
  delivered: z.boolean().optional(),
})
export type AgentSessionWaitData = z.infer<typeof agentSessionWaitSchema>
export type AgentSessionWait = AgentSessionWaitData & { id: string; createdAt: Date }

const keyOf = ({ agentSlug, sessionId }: SessionRef) => `session:${agentSlug}/${sessionId}`

/** The column names a session of this agent. */
function ofAgent(column: typeof table.waiterKey | typeof table.onKey, agentSlug: string) {
  const prefix = `session:${agentSlug}/`
  return sql`substr(${column}, 1, ${prefix.length}) = ${prefix}`
}

// Read at query time, not on load: importers that mock the schema never reach it.
const ofKind = () => eq(table.kind, 'agent-session')

/** The rows as waits. A row its schema refuses is deleted and reported: nothing could answer it. */
async function waitsOf(rows: SessionWaitRow[]): Promise<AgentSessionWait[]> {
  const waits: AgentSessionWait[] = []
  for (const row of rows) {
    const data = agentSessionWaitSchema.safeParse(row.data)
    if (data.success) {
      waits.push({ ...data.data, id: row.id, createdAt: row.createdAt })
      continue
    }
    await db.delete(table).where(eq(table.id, row.id))
    // Loaded on a failure, as scheduled-task-service.ts loads it: it brings the Sentry SDK.
    const { captureException } = await import('@shared/lib/error-reporting')
    captureException(data.error, { tags: { area: 'x-agent', op: 'session-wait-row' }, extra: { waitId: row.id } })
  }
  return waits
}

export const sessionWaits = {
  /** Opens the wait. One already open on the same callee is kept, with its data and start time; it reads as opened now. */
  async open(data: AgentSessionWaitData): Promise<void> {
    const createdAt = new Date()
    await db.insert(table)
      .values({ id: randomUUID(), kind: 'agent-session', waiterKey: keyOf(data.waiter), onKey: keyOf(data.on), data: agentSessionWaitSchema.parse(data), createdAt })
      .onConflictDoUpdate({ target: [table.waiterKey, table.kind, table.onKey], set: { createdAt } })
  },

  async get(id: string): Promise<AgentSessionWait | null> {
    return (await waitsOf(await db.select().from(table).where(and(ofKind(), eq(table.id, id)))))[0] ?? null
  },

  async heldBy(waiter: SessionRef): Promise<AgentSessionWait[]> {
    return waitsOf(await db.select().from(table).where(and(ofKind(), eq(table.waiterKey, keyOf(waiter)))))
  },

  async waitingOn(on: SessionRef): Promise<AgentSessionWait[]> {
    return waitsOf(await db.select().from(table).where(and(ofKind(), eq(table.onKey, keyOf(on)))))
  },

  async all(): Promise<AgentSessionWait[]> {
    return waitsOf(await db.select().from(table).where(ofKind()))
  },

  /** The waits with a session of this agent at either end. */
  async touching(agentSlug: string): Promise<AgentSessionWait[]> {
    return waitsOf(await db.select().from(table).where(and(ofKind(), or(ofAgent(table.waiterKey, agentSlug), ofAgent(table.onKey, agentSlug)))))
  },

  /** Deletes the waits these deleted sessions held: nobody is left to tell. */
  async deleteHeldBy(agentSlug: string, sessionIds: string[]): Promise<void> {
    await db.delete(table).where(inList(table.waiterKey, sessionIds.map((sessionId) => keyOf({ agentSlug, sessionId }))))
  },

  /** True when the row was still there to update. */
  async update(id: string, data: AgentSessionWaitData): Promise<boolean> {
    return changesOf(await db.update(table).set({ data: agentSessionWaitSchema.parse(data) }).where(eq(table.id, id))) > 0
  },

  /** Deletes the row: true for the one call that deleted it. */
  async close(id: string): Promise<boolean> {
    return changesOf(await db.delete(table).where(eq(table.id, id))) > 0
  },
}

/** For the deleted agent's cleanup batch: the waits its sessions held go with its other rows. */
export function deleteAgentWaitsStatement(agentSlug: string) {
  return db.delete(table).where(ofAgent(table.waiterKey, agentSlug))
}

/** This agent's sessions at either end of a wait: cleanup must not delete them. */
export async function sessionIdsInWaits(agentSlug: string): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const wait of await sessionWaits.touching(agentSlug)) {
    for (const end of [wait.waiter, wait.on]) if (end.agentSlug === agentSlug) ids.add(end.sessionId)
  }
  return ids
}

/**
 * The settle a session event reports, if it is one. An idle that names no
 * outcome is not: a stop with nothing running publishes one.
 */
export function settleOutcomeOf(event: { type: string; outcome?: unknown; terminalReason?: unknown }): SettleOutcome | undefined {
  if (event.type === 'session_error') return event.terminalReason === 'connection_lost' ? 'container died' : 'error'
  if (event.type === 'session_idle' && (event.outcome === 'completed' || event.outcome === 'cancelled')) return event.outcome
  return undefined
}

/** The callee as the rule reads it. */
export interface CalleeLook {
  /** A turn or background work is running. */
  running: boolean
  /** While its turn is held on a person, the requests it has open: a question or approval it waits for. */
  asks: string[]
  lastActivityAt: number
  /** Its pending wake and its own waits, with when each opened (epoch ms), and when a wake fires. */
  waits: Array<{ cause: 'wake' | 'wait'; openedAt: number; resumesAt?: number }>
  /** The cards its calls are held on. */
  cards: string[]
}

/** How long an idle callee with no settle heard stays unanswered before it counts as lost. */
export const LOST_AFTER_MS = 60_000

export type CalleeVerdict =
  | { kind: 'running' }
  | { kind: 'paused'; causes: PauseCause[]; resumesAt?: number }
  | { kind: 'finished'; outcome: WaitOutcome }

/**
 * What the waiter hears about its callee: nothing while it runs, unless its
 * turn waits on a person on a request newer than the row; a pause notice
 * while it holds a wait it opened since the prompt started being delivered;
 * else the finish notice, with the settle just heard (`settled`). Idle with
 * no settle heard, a pause that ended without a new run included, is lost
 * after a minute, so a settle in flight is not taken for one.
 */
export function judgeCallee(wait: AgentSessionWaitData, look: CalleeLook, settled: SettleOutcome | undefined, now: number): CalleeVerdict {
  if (look.running) return look.asks.some((id) => !wait.cardsBefore.includes(id)) ? { kind: 'paused', causes: ['person'] } : { kind: 'running' }
  const causes = new Set<PauseCause>()
  let resumesAt: number | undefined
  for (const held of look.waits) {
    if (held.openedAt < wait.since) continue
    causes.add(held.cause)
    resumesAt ??= held.resumesAt
  }
  if (look.cards.some((id) => !wait.cardsBefore.includes(id))) causes.add('person')
  if (causes.size > 0) return { kind: 'paused', causes: [...causes], ...(resumesAt ? { resumesAt } : {}) }
  if (settled) return { kind: 'finished', outcome: settled }
  return now - look.lastActivityAt > LOST_AFTER_MS ? { kind: 'finished', outcome: 'lost' } : { kind: 'running' }
}
