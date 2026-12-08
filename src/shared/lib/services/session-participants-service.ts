import { and, asc, eq, isNotNull, min, ne, or } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { agents, messageAuthor, user } from '@shared/lib/db/schema'
import { agentAvatarSchema, type AgentAvatar } from '@shared/lib/types/agent-avatar'
import { toUserProfile, userProfileFields } from '@shared/lib/services/user-profile-service'

/**
 * The most session ids sent with the statement: a bounded list (`?limit=`, at
 * most SESSIONS_LIST_MAX_LIMIT) fits. A longer one is the agent's whole session
 * list, which is not sent at all: the agent's rows are read and matched here.
 */
const MAX_SESSION_IDS_IN_STATEMENT = 100

export type SessionParticipant = ReturnType<typeof toUserProfile>

/** Exported for tests of the statement's shape. */
export function sessionParticipantsQuery(agentSlug: string, ids: ReadonlySet<string>) {
  // One statement and at most two bound parameters however many sessions there
  // are (Cloudflare D1 allows 100 per statement): the ids travel as one JSON
  // array read with `json_each` (`inList`).
  const named = ids.size <= MAX_SESSION_IDS_IN_STATEMENT
  // Grouped before the join, so a user is looked up once per session they
  // wrote in, not once per message.
  const wrote = db
    .select({
      sessionId: messageAuthor.sessionId,
      userId: messageAuthor.userId,
      firstAt: min(messageAuthor.createdAt).as('first_at'),
    })
    .from(messageAuthor)
    .where(and(
      eq(messageAuthor.agentSlug, agentSlug),
      named ? inList(messageAuthor.sessionId, [...ids]) : undefined,
      isNotNull(messageAuthor.userId),
    ))
    .groupBy(messageAuthor.sessionId, messageAuthor.userId)
    .as('wrote')
  return db
    .select({ sessionId: wrote.sessionId, ...userProfileFields() })
    .from(wrote)
    .innerJoin(user, eq(user.id, wrote.userId))
    .orderBy(asc(wrote.firstAt), asc(wrote.userId))
}

/**
 * The people who wrote in each session, in the order they first did. Read from
 * the message attribution rows (auth mode records one per user message), so a
 * session nobody has written in, or one only integrations wrote in, is absent.
 * Callers authorize the agent first; the sessions must belong to it.
 */
export async function getSessionParticipants(
  agentSlug: string,
  sessionIds: readonly string[],
): Promise<Map<string, SessionParticipant[]>> {
  const ids = new Set(sessionIds)
  if (ids.size === 0) return new Map()
  const rows = await sessionParticipantsQuery(agentSlug, ids).all()

  const bySession = new Map<string, SessionParticipant[]>()
  const profiles = new Map<string, SessionParticipant>()
  for (const row of rows) {
    const { sessionId } = row
    if (!ids.has(sessionId)) continue
    let profile = profiles.get(row.id)
    if (!profile) profiles.set(row.id, profile = toUserProfile(row))
    const list = bySession.get(sessionId)
    if (list) list.push(profile)
    else bySession.set(sessionId, [profile])
  }
  return bySession
}

/** Another agent that wrote in a session, as its messages show it in the thread. */
export interface SessionAgentParticipant {
  slug: string
  name: string
  avatar: AgentAvatar
}

/** Everyone who wrote in one session: the people, and the agents other than the session's own. */
export interface SessionRoster {
  people: SessionParticipant[]
  agents: SessionAgentParticipant[]
}

/** Exported for tests of the statement's shape. */
export function sessionRosterQuery(agentSlug: string, sessionId: string) {
  // Grouped before the joins, so each writer is looked up once, not once per message.
  const wrote = db
    .select({
      userId: messageAuthor.userId,
      authorAgentSlug: messageAuthor.authorAgentSlug,
      firstAt: min(messageAuthor.createdAt).as('first_at'),
    })
    .from(messageAuthor)
    .where(and(
      eq(messageAuthor.agentSlug, agentSlug),
      eq(messageAuthor.sessionId, sessionId),
      // An integration's rows have neither. The session's own agent is not a
      // participant of its own session, whatever wrote the row.
      or(isNotNull(messageAuthor.userId), ne(messageAuthor.authorAgentSlug, agentSlug)),
    ))
    .groupBy(messageAuthor.userId, messageAuthor.authorAgentSlug)
    .as('wrote')
  return db
    .select({
      authorAgentSlug: wrote.authorAgentSlug,
      firstAt: wrote.firstAt,
      profile: userProfileFields(),
      agent: { name: agents.name, color: agents.avatarColor, shape: agents.avatarShape },
    })
    .from(wrote)
    .leftJoin(user, eq(user.id, wrote.userId))
    .leftJoin(agents, eq(agents.slug, wrote.authorAgentSlug))
    .orderBy(asc(wrote.firstAt), asc(wrote.userId), asc(wrote.authorAgentSlug))
}

/**
 * Who took part in one session, each in the order they first wrote: people,
 * and other agents (`message_author.author_agent_slug` records an agent's
 * message). One statement. An agent that has since been deleted is left out,
 * as a deleted person is: there is no name or avatar left to show.
 * Callers authorize the agent first; the session must belong to it.
 */
export async function getSessionRoster(agentSlug: string, sessionId: string): Promise<SessionRoster> {
  const rows = await sessionRosterQuery(agentSlug, sessionId).all()
  const roster: SessionRoster = { people: [], agents: [] }
  for (const row of rows) {
    if (row.authorAgentSlug !== null) {
      const avatar = row.agent && agentAvatarSchema.safeParse({ color: row.agent.color, shape: row.agent.shape }).data
      if (row.agent && avatar) roster.agents.push({ slug: row.authorAgentSlug, name: row.agent.name, avatar })
    } else if (row.profile) {
      roster.people.push(toUserProfile(row.profile))
    }
  }
  return roster
}
