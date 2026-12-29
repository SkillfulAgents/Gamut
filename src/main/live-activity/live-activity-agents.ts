import pLimit from 'p-limit'
import { z } from 'zod'
import { applyAgentOrder } from '@shared/lib/utils/agent-order'
import { POLL_HEADERS } from '../agent-status'
import {
  inDisplayOrder,
  isWorthShowing,
  MAX_LIVE_ACTIVITY_ROWS,
  type LiveActivityAgentInput,
  type LiveActivityStatus,
} from './live-activity-state'

/**
 * What the Live Activity reads from the API. The cloud workspace can run
 * another version than this app, so everything beyond identity is optional.
 */

const listedAgentSchema = z.object({
  slug: z.string().min(1),
  name: z.string(),
  createdAt: z.string().catch(''),
  // Ids this app doesn't know are passed on: the extension draws those grey.
  avatar: z.object({ color: z.string(), shape: z.string() }).nullish().catch(null),
  hasActiveSessions: z.boolean().optional().catch(undefined),
  hasSessionsAwaitingInput: z.boolean().optional().catch(undefined),
  hasUnreadNotifications: z.boolean().optional().catch(undefined),
})

const listedSessionSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullish().catch(null),
  lastActivityAt: z.string().nullish().catch(null),
  isActive: z.boolean().optional().catch(undefined),
  isAwaitingInput: z.boolean().optional().catch(undefined),
  hasUnreadNotifications: z.boolean().optional().catch(undefined),
})

/** An agent as the API lists it, before `FollowedResults` tells its new results from its old ones. */
export interface ListedLiveActivityAgent extends LiveActivityAgentInput {
  /** Any of its sessions has an unread result, those its listing leaves out (scheduled runs) included. */
  hasUnread: boolean
  /** What its sessions listing says; null when that wasn't asked or could not be read. */
  sessions: {
    /** Working or waiting. */
    live: Array<{ id: string; name: string | null }>
    /** With an unread result, newest first. */
    unread: Array<{ id: string; name: string | null }>
  } | null
}

const userSettingsSchema = z.object({ agentOrder: z.array(z.string()).optional().catch(undefined) })

type ListedAgent = z.infer<typeof listedAgentSchema>
type ListedSession = z.infer<typeof listedSessionSchema>

const REQUEST_TIMEOUT_MS = 15_000
const SESSION_FETCH_CONCURRENCY = 4

/** The entries of a listing that parse: one malformed row must not empty the panel. */
function parseEach<T>(schema: z.ZodType<T>, value: unknown): T[] {
  return z.array(z.unknown()).parse(value).flatMap((entry) => {
    const parsed = schema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}

/** The most pressing thing about an agent, or null when it has nothing to show. */
function statusOf(agent: ListedAgent): LiveActivityStatus | null {
  if (agent.hasSessionsAwaitingInput) return 'needsInput'
  if (agent.hasActiveSessions) return 'working'
  if (agent.hasUnreadNotifications) return 'done'
  return null
}

const MAKES_IT_SO: Record<LiveActivityStatus, (session: ListedSession) => boolean | undefined> = {
  needsInput: (session) => session.isAwaitingInput,
  working: (session) => session.isActive,
  done: (session) => session.hasUnreadNotifications,
}

function newestFirst(a: ListedSession, b: ListedSession): number {
  return (Date.parse(b.lastActivityAt ?? '') || 0) - (Date.parse(a.lastActivityAt ?? '') || 0)
}

/**
 * The agents worth showing, in display order, each with the session that makes
 * it so. Two requests while nothing is going on, and one more for each row the
 * panel will list.
 *
 * `followed` are the agents with a session whose result may hold the activity
 * (`FollowedResults`): listed as finished even with nothing unread, since the
 * result may be about to appear.
 *
 * Throws when the API can't be reached, so a blip leaves the activity as it is.
 * An API that answers with an error has nothing to show.
 */
export async function fetchLiveActivityAgents(
  baseUrl: string,
  followed: ReadonlySet<string>,
  fetchImpl: typeof fetch = fetch,
): Promise<ListedLiveActivityAgent[]> {
  const get = (path: string) =>
    fetchImpl(`${baseUrl}${path}`, { headers: POLL_HEADERS, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  const [agentsRes, settingsRes] = await Promise.all([
    get('/api/agents'),
    get('/api/user-settings').catch(() => null),
  ])
  if (!agentsRes.ok) return []
  const listed = parseEach(listedAgentSchema, await agentsRes.json())
  const settings = settingsRes?.ok ? userSettingsSchema.safeParse(await settingsRes.json().catch(() => null)) : null

  const agents = applyAgentOrder(listed, settings?.data?.agentOrder).flatMap((agent): Array<Omit<ListedLiveActivityAgent, 'sessions'>> => {
    const mayBeFresh = followed.has(agent.slug)
    const status = statusOf(agent) ?? (mayBeFresh ? 'done' : null)
    if (!status) return []
    const fresh = status === 'done' && mayBeFresh
    return [{ slug: agent.slug, name: agent.name, avatar: agent.avatar, status, sessionId: null, sessionName: null, hasUnread: !!agent.hasUnreadNotifications, fresh }]
  })
  if (!isWorthShowing(agents)) return []

  const limit = pLimit(SESSION_FETCH_CONCURRENCY)
  // `fresh` was a guess, for the order and for whose sessions to ask about.
  return Promise.all(inDisplayOrder(agents).map(({ fresh: _, ...agent }, index): ListedLiveActivityAgent | Promise<ListedLiveActivityAgent> => {
    if (index >= MAX_LIVE_ACTIVITY_ROWS) return { ...agent, sessions: null }
    return limit(async () => {
      // `notable`: only live and unread sessions. An older deployment lists them all.
      const sessions = await get(`/api/agents/${encodeURIComponent(agent.slug)}/sessions?notable=true`)
        .then(async (res) => (res.ok ? parseEach(listedSessionSchema, await res.json()) : null))
        .catch(() => null)
      // The row still says what the agent is doing, and opens the agent.
      if (!sessions) return { ...agent, sessions: null }
      const session = sessions.sort(newestFirst).find(MAKES_IT_SO[agent.status])
      const named = (isOne: (s: ListedSession) => boolean | undefined) =>
        sessions.filter(isOne).map(({ id, name }) => ({ id, name: name ?? null }))
      return {
        ...agent,
        sessionId: session?.id ?? null,
        sessionName: session?.name ?? null,
        sessions: {
          live: named((s) => s.isActive || s.isAwaitingInput),
          unread: named((s) => s.hasUnreadNotifications),
        },
      }
    })
  }))
}
