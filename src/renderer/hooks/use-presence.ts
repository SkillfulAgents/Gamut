/**
 * The browser half of presence (docs/presence.md).
 *
 * `usePresenceHeartbeat` tells the server where this tab is while the page is
 * visible. `useAgentPresence` reads who is in an agent.
 */
import { useEffect, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useUser } from '@renderer/context/user-context'
import { useResolvedAgentId } from '@renderer/hooks/use-agents'
import { apiFetch } from '@renderer/lib/api'
import { loadAgentPresence } from '@renderer/lib/presence-loader'
import { useRouteLocation } from '@renderer/router/use-route-location'
import {
  PRESENCE_HEARTBEAT_MS, presencePlaceKey,
  type PresencePlace, type PresenceReport, type PresentPerson,
} from '@shared/lib/presence/presence-schema'

export const agentPresenceQueryKey = (agentSlug: string) => ['agent-presence', agentSlug] as const

/**
 * One id per tab, for as long as the page lives. It tells this person's tabs
 * apart on the server, so closing one does not remove the other.
 */
const TAB_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`

/**
 * This tab's reports go out one at a time, in the order they were made. Sent
 * side by side they can reach the server in any order, and a "left" that lands
 * after the "here" that followed it (a quick route change, a remount) removes
 * the tab until its next heartbeat.
 */
let lastReport: Promise<unknown> = Promise.resolve()
/** A "left" set aside by a place's cleanup until the same commit shows whether the tab moved within the agent. */
let leaving: { agentSlug: string } | null = null
/** Well under the heartbeat, so a stuck report costs at most one renewal. */
const REPORT_TIMEOUT_MS = 10_000

function post(agentSlug: string, report: PresenceReport, keepalive: boolean): Promise<unknown> {
  // Presence is a hint. A failed report means the entry runs out by itself, so
  // there is nothing to retry or to tell the user.
  return apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/presence`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report), keepalive,
    // A report that never answers must not hold up the ones behind it.
    signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
  }).catch(() => {})
}

function send(agentSlug: string, report: PresenceReport): void {
  lastReport = lastReport.then(() => post(agentSlug, report, false))
}

/** The page is going away: the request cannot wait its turn, and has to outlive the page. */
function sendNow(agentSlug: string, report: PresenceReport): void {
  void post(agentSlug, report, true)
}

/** The place of an agent the route is on, or null for a view that is not reported (the agent's home, its settings). */
export function presencePlaceOf(view: { kind: string; id?: string; slug?: string }): PresencePlace | null {
  if (view.kind === 'session' && view.id) return { kind: 'session', sessionId: view.id }
  if (view.kind === 'dashboard' && view.slug) return { kind: 'dashboard', dashboardSlug: view.slug }
  return null
}

/**
 * Reports this tab's place: on arrival, every 30 s while the page stays
 * visible, and "left" when the tab stops being anywhere: the page is hidden,
 * goes away, or moves to a view that is not a place. A move from one place to
 * another in the same agent is one report, the new place: the server moves
 * the tab in one write and announces it once. Mounted once, at the root.
 *
 * "Here" means visible, not merely open: a hidden tab stops reporting at once
 * instead of renewing on the slowed timers browsers give background tabs,
 * which would make a person flicker between here and away.
 *
 * Only for an agent a second person can open, the rule the row itself uses:
 * nobody else could see the report.
 */
export function usePresenceHeartbeat(): void {
  const { selectedAgentSlug, view } = useRouteLocation()
  const { isAuthMode, agentMemberCount } = useUser()
  const agentSlug = useResolvedAgentId(selectedAgentSlug ?? undefined)
  const place = presencePlaceOf(view)
  const placeKey = place ? presencePlaceKey(place) : null
  const shared = isAuthMode && !!agentSlug && agentMemberCount(agentSlug) > 1

  useEffect(() => {
    if (!shared || !agentSlug || !place) return
    let reporting = false
    let timer: ReturnType<typeof setInterval> | undefined
    const here = () => send(agentSlug, { state: 'here', tabId: TAB_ID, place })
    const start = () => {
      if (reporting || document.hidden) return
      reporting = true
      // Arriving from another place of this agent: the "here" below says so by
      // itself, so the "left" that place's cleanup set aside is not sent.
      // From another agent, that "left" goes out now, ahead of this "here".
      const left = leaving
      leaving = null
      if (left && left.agentSlug !== agentSlug) send(left.agentSlug, { state: 'left', tabId: TAB_ID })
      here()
      timer = setInterval(here, PRESENCE_HEARTBEAT_MS)
    }
    const stop = (pageIsGoing = false) => {
      if (!reporting) return
      reporting = false
      clearInterval(timer)
      ;(pageIsGoing ? sendNow : send)(agentSlug, { state: 'left', tabId: TAB_ID })
    }
    const onVisibility = () => (document.hidden ? stop() : start())
    const onPageHide = () => stop(true)
    start()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      if (!reporting) return
      reporting = false
      clearInterval(timer)
      // Not sent yet: the next place's effect runs in this same commit, and
      // takes this over if it is in the same agent. Otherwise it goes out
      // right after (a microtask, so still ahead of anything else queued).
      const mine = { agentSlug }
      leaving = mine
      queueMicrotask(() => {
        if (leaving !== mine) return
        leaving = null
        send(agentSlug, { state: 'left', tabId: TAB_ID })
      })
    }
    // `place` is fully described by `placeKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared, agentSlug, placeKey])
}

/** Renders nothing: the heartbeat as a leaf, so route changes re-render only it. */
export function PresenceHeartbeat(): null {
  usePresenceHeartbeat()
  return null
}

/**
 * Who is in an agent now, and where. Kept current by the feed's
 * `agent_presence_changed` hint. The slow refetch is for what no hint
 * announces: an entry that ran out (a closed laptop) in an agent nobody else
 * is reporting to.
 */
export function useAgentPresence(agentSlug: string, enabled = true) {
  const { isAuthMode } = useUser()
  const queryClient = useQueryClient()
  return useQuery<PresentPerson[]>({
    queryKey: agentPresenceQueryKey(agentSlug),
    queryFn: ({ signal }) => loadAgentPresence(queryClient, agentSlug, signal),
    enabled: isAuthMode && enabled,
    staleTime: PRESENCE_HEARTBEAT_MS,
    refetchInterval: 2 * PRESENCE_HEARTBEAT_MS,
  })
}

const NOBODY: readonly PresentPerson[] = []

/**
 * Who has each session of an agent open now, by session id: what the session
 * rows on an agent's home mark. One read for the whole list, not one per row.
 * The viewer is in it like anyone else when a tab of theirs is in a session.
 */
export function usePeopleHereBySession(agentSlug: string, enabled: boolean): ReadonlyMap<string, readonly PresentPerson[]> {
  const { data } = useAgentPresence(agentSlug, enabled)
  return useMemo(() => {
    const bySession = new Map<string, PresentPerson[]>()
    for (const person of data ?? NOBODY) {
      if (person.place.kind !== 'session') continue
      const here = bySession.get(person.place.sessionId)
      if (here) here.push(person)
      else bySession.set(person.place.sessionId, [person])
    }
    return bySession
  }, [data])
}
