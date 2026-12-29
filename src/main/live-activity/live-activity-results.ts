import type { ListedLiveActivityAgent } from './live-activity-agents'
import type { LiveActivityAgentInput } from './live-activity-state'

/**
 * How long after a session finishes its unread result may take to appear. The
 * notification is written once its text is ready, and summarizing the answer
 * for it may take 8 s (SESSION_COMPLETE_SUMMARY_TIMEOUT_MS).
 */
export const RESULT_GRACE_MS = 12_000
/** How long an unread result keeps the activity up. */
export const RESULT_HOLD_MS = 60 * 60_000
/**
 * How long a result the person just opened counts as read before the API says
 * so. The window marks it read about a second after it shows the session, and
 * may have to load first. One still unread after that is listed again.
 */
export const OPENED_TRUST_MS = 10_000

interface FollowedSession {
  agentSlug: string
  id: string
  name: string | null
  /** Null while it works or waits. */
  finishedAt: number | null
  /** Its result was written, so once it is not unread, the person has read it. */
  wasUnread: boolean
}

/**
 * Tells a result that just came in from one left unread earlier: it follows the
 * sessions seen working or waiting while the activity is up, and only their
 * results hold it there once nothing works. By session and not by agent, since
 * an agent that just finished may have an old unread result in another session.
 *
 * In memory only: after a restart every unread result is an old one.
 */
export class FollowedResults {
  private sessions: FollowedSession[] = []
  /** Sessions the person opened, and when. */
  private readonly openedAt = new Map<string, number>()

  /** The agents whose sessions decide whether the activity stays. */
  agentSlugs(): ReadonlySet<string> {
    return new Set(this.sessions.map((session) => session.agentSlug))
  }

  clear(): void {
    this.sessions = []
    this.openedAt.clear()
  }

  /** The person opened this session, so its result counts as read from here on. */
  opened(sessionId: string, now: number): void {
    this.openedAt.set(sessionId, now)
  }

  /** The session's result was written: finding it read no longer means it is still to come. */
  written(sessionId: string): void {
    for (const session of this.sessions) if (session.id === sessionId) session.wasUnread = true
  }

  /**
   * Takes in what the API says now, and returns the agents to show, with those
   * whose result just came in marked `fresh`. `isUp` is whether the activity is
   * in the menu bar: a result holds it there but never brings it up.
   */
  update(listed: readonly ListedLiveActivityAgent[], now: number, isUp: boolean): LiveActivityAgentInput[] {
    for (const [id, at] of this.openedAt) if (now - at >= OPENED_TRUST_MS) this.openedAt.delete(id)
    const agents = listed.map((agent) => this.withoutOpened(agent))
    this.sessions = agents.flatMap((agent) => this.follow(agent, now, isUp))
    return agents.flatMap(({ sessions: _, hasUnread, ...agent }): LiveActivityAgentInput[] => {
      if (agent.status !== 'done') return [agent]
      const [latest] = this.sessions
        .filter((session) => session.agentSlug === agent.slug)
        .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
      if (latest) return [{ ...agent, fresh: true, sessionId: latest.id, sessionName: latest.name }]
      // With nothing unread it was listed only for a followed session.
      return hasUnread ? [agent] : []
    })
  }

  /** The agent as the API will list it once the results the person just opened are marked read. */
  private withoutOpened(agent: ListedLiveActivityAgent): ListedLiveActivityAgent {
    if (!agent.sessions) return agent
    // One that works again will have a new result.
    for (const { id } of agent.sessions.live) this.openedAt.delete(id)
    const unread = agent.sessions.unread.filter(({ id }) => !this.openedAt.has(id))
    if (unread.length === agent.sessions.unread.length) return agent
    const next = { ...agent, hasUnread: unread.length > 0, sessions: { ...agent.sessions, unread } }
    if (agent.status !== 'done') return next
    return { ...next, sessionId: unread[0]?.id ?? null, sessionName: unread[0]?.name ?? null }
  }

  /** The agent's sessions to go on following. */
  private follow(agent: ListedLiveActivityAgent, now: number, isUp: boolean): FollowedSession[] {
    const followed = this.sessions.filter((session) => session.agentSlug === agent.slug)
    const live = agent.sessions?.live ?? []
    const others = followed.filter((session) => !live.some(({ id }) => id === session.id))
    return [
      ...live.map(({ id, name }) => ({ agentSlug: agent.slug, id, name, finishedAt: null, wasUnread: false })),
      ...others.flatMap((session): FollowedSession[] => {
        // Its sessions could not be read. If the agent works on, so may this one.
        if (!agent.sessions && agent.status !== 'done') return [session]
        if (this.openedAt.has(session.id)) return []
        const finishedAt = session.finishedAt ?? now
        const unread = agent.sessions ? agent.sessions.unread.some(({ id }) => id === session.id) : agent.hasUnread
        const wasUnread = session.wasUnread || unread
        const awaitingResult = !wasUnread && now - finishedAt < RESULT_GRACE_MS
        const holds = isUp && now - finishedAt < RESULT_HOLD_MS && (unread || awaitingResult)
        return holds ? [{ ...session, finishedAt, wasUnread }] : []
      }),
    ]
  }
}
