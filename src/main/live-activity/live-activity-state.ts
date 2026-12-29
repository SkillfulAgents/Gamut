/**
 * What the menu bar Live Activity shows, in the shape the widget extension
 * decodes (native/macos/live-activity/AgentsActivity.swift). Pure, so the
 * ordering, capping and links are tested without a Mac.
 */

export type LiveActivityStatus = 'working' | 'needsInput' | 'done'

/** An agent worth showing, with the session that makes it so. */
export interface LiveActivityAgentInput {
  slug: string
  name: string
  avatar: { color: string; shape: string } | null | undefined
  status: LiveActivityStatus
  sessionId: string | null
  sessionName: string | null
  /** Finished while the activity was up, and not read yet (`FollowedResults`). */
  fresh?: boolean
}

export interface LiveActivityAgent {
  id: string
  name: string
  detail: string
  color: string
  shape: string
  status: LiveActivityStatus
  url: string
}

export interface LiveActivityState {
  agents: LiveActivityAgent[]
  moreCount: number
}

/**
 * Rows the panel lists before "+N more". Each row is about 200 bytes of the
 * 4 KB ActivityKit allows for the whole payload.
 */
export const MAX_LIVE_ACTIVITY_ROWS = 6

const NAME_LIMIT = 40
const DETAIL_LIMIT = 60

/** Who needs the person comes first, then who is working, then what finished, a result that just came in first. */
const STATUS_ORDER: Record<LiveActivityStatus, number> = { needsInput: 0, working: 1, done: 3 }

function rank(agent: LiveActivityAgentInput): number {
  return agent.fresh ? 2 : STATUS_ORDER[agent.status]
}

const FALLBACK_DETAIL: Record<LiveActivityStatus, string> = {
  working: 'Working',
  needsInput: 'Needs your input',
  done: 'Finished',
}

/**
 * Never leaves half an emoji (a lone surrogate), here or as it came: Swift
 * refuses the whole command over one.
 */
function clip(text: string, limit: number): string {
  const trimmed = text.trim()
  const clipped = trimmed.length > limit ? `${trimmed.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : trimmed
  return clipped.toWellFormed()
}

export function liveActivityAgentUrl(scheme: string, slug: string, sessionId: string | null): string {
  const agent = `${scheme}://agent/${encodeURIComponent(slug)}`
  return sessionId ? `${agent}/sessions/${encodeURIComponent(sessionId)}` : agent
}

/**
 * An agent working or waiting for input is what brings the activity up, and a
 * result that came in while it was up keeps it there. Older unread results are
 * listed but don't hold it, or it would hardly ever leave the menu bar.
 */
export function isWorthShowing(agents: readonly LiveActivityAgentInput[]): boolean {
  return agents.some((agent) => agent.status !== 'done' || agent.fresh)
}

/** By status, keeping the given order (the user's) within each. */
export function inDisplayOrder<T extends LiveActivityAgentInput>(agents: readonly T[]): T[] {
  return [...agents].sort((a, b) => rank(a) - rank(b))
}

/**
 * The activity's content for these agents, or null when there is nothing to
 * show: the activity ends, and the menu bar keeps only the tray icon.
 */
export function buildLiveActivityState(
  agents: readonly LiveActivityAgentInput[],
  scheme: string,
  maxRows = MAX_LIVE_ACTIVITY_ROWS,
): LiveActivityState | null {
  if (!isWorthShowing(agents)) return null
  const ordered = inDisplayOrder(agents)
  const shown = ordered.slice(0, maxRows)
  return {
    agents: shown.map((agent) => ({
      id: agent.slug,
      name: clip(agent.name, NAME_LIMIT),
      detail: clip(agent.sessionName || FALLBACK_DETAIL[agent.status], DETAIL_LIMIT),
      color: agent.avatar?.color ?? 'tonal-grey',
      shape: agent.avatar?.shape ?? 'circle',
      status: agent.status,
      url: liveActivityAgentUrl(scheme, agent.slug, agent.sessionId),
    })),
    moreCount: ordered.length - shown.length,
  }
}
