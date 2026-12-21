import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { useUser } from '@renderer/context/user-context'
import { useAnalyticsTracking } from '@renderer/context/analytics-context'
import { useAgentPresence } from '@renderer/hooks/use-presence'
import type { DashboardPointerEvent } from '@shared/lib/dashboard-pointer/pointer-schema'
import { presencePlaceKey, type PresentPerson } from '@shared/lib/presence/presence-schema'
import { applyPointerEvent, EMPTY_CURSOR_ROSTER, nextRosterChangeAt, pruneCursorRoster, type CursorRoster } from './cursor-roster'
import { DashboardCursorOverlay } from './dashboard-cursor-overlay'
import { useDashboardPointerSender } from './use-dashboard-pointer-sender'
import { useDashboardCursorConnection } from './use-dashboard-cursor-connection'
import { useHideTeammateCursors } from '../use-dashboard-visibility'

/** A cached roster can outlive the account, shared agent or visible tab that loaded it. */
export function shouldShareCursors({ isAuthMode, agentMemberCount, tabVisible, hasTeammate }: {
  isAuthMode: boolean
  agentMemberCount: number
  tabVisible: boolean
  hasTeammate: boolean
}): boolean {
  return isAuthMode && agentMemberCount > 1 && tabVisible && hasTeammate
}

function useTabVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])
  return visible
}

/** The time, moving forward only when what is drawn can change: on a new roster, and at the roster's next deadline. */
function useRosterNow(roster: CursorRoster): number {
  const [tick, setTick] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `tick` is the deadline passing.
  const now = useMemo(() => Date.now(), [roster, tick])
  useEffect(() => {
    const next = nextRosterChangeAt(roster, now)
    if (next === null) return
    const timer = setTimeout(() => setTick(count => count + 1), Math.max(0, next - Date.now()))
    return () => clearTimeout(timer)
  }, [roster, now])
  return now
}

interface TeammateCursorsProps {
  frameRef: RefObject<HTMLIFrameElement | null>
  frameLoads: number
  agentSlug: string
  dashboardSlug: string
  /** Draw them: the person has not hidden cursors, and the frame shows a loaded page. */
  shown: boolean
  /** There is (or no longer is) a cursor drawn at an anchor. */
  onDrawing: (drawing: boolean) => void
  onReady: (ready: boolean) => void
  onLook: () => void
  frameReady: boolean
  onFollowed: () => void
}

/**
 * Follows everyone's cursors on one dashboard and draws them. The roster
 * lives here, not in the dashboard view: it changes with every pointer event
 * of every teammate, and only this layer has to render for one.
 */
function TeammateCursors({ frameRef, frameLoads, agentSlug, dashboardSlug, shown, onDrawing, onReady, onLook, frameReady, onFollowed }: TeammateCursorsProps) {
  const [roster, setRoster] = useState<CursorRoster>(EMPTY_CURSOR_ROSTER)
  const onBatch = useCallback((events: DashboardPointerEvent[]) => {
    const now = Date.now()
    setRoster(previous => events.length === 0 ? EMPTY_CURSOR_ROSTER : pruneCursorRoster(
      events.reduce((state, event) => applyPointerEvent(state, event, now), previous), now))
  }, [])
  const sender = useDashboardCursorConnection(agentSlug, dashboardSlug, onReady, onBatch)
  useDashboardPointerSender({ frameRef, frameLoads, frameReady, sender, onLook })

  // Events prune the roster; between events the clock does, so a cursor that ran out stops costing the page its layout watch.
  const now = useRosterNow(roster)
  const live = useMemo(() => pruneCursorRoster(roster, now), [roster, now])
  const drawing = shown && (live.cursors.size > 0 || live.looks.length > 0)
  useEffect(() => {
    onDrawing(drawing)
    return () => onDrawing(false)
  }, [drawing, onDrawing])

  if (!drawing) return null
  // A new document is a new layer: what the last one answered is not where things are on this one.
  return <DashboardCursorOverlay key={frameLoads} roster={live} now={now} frameRef={frameRef} frameLoads={frameLoads} onFollowed={onFollowed} />
}

interface DashboardCursorsOptions {
  frameRef: RefObject<HTMLIFrameElement | null>
  /** Changes each time the frame loads a document. */
  frameLoads: number
  /** The frame is showing a loaded page, not on its way to one. */
  frameReady: boolean
  /** The agent's canonical slug. */
  agentSlug: string
  dashboardSlug: string
  /** The dashboard is up and showing: there is a page to point at. */
  active: boolean
}

export interface DashboardCursors {
  /** Cursors are shared on this dashboard now: the page is asked to say where the person's pointer is. */
  sharesPointer: boolean
  /** A teammate's cursor is drawn at an anchor, so the page is asked to say when its layout moves. */
  drawsAtAnchors: boolean
  /** The header's switch, offered while cursors are shared. It changes only what this person sees. */
  teammateCursors?: { hidden: boolean; onToggle: () => void }
  /** Over the frame, inside its positioned container. */
  overlay: ReactNode
}

/**
 * Teammates' cursors on one open dashboard, for the dashboard view: sends this
 * tab's pointer as the page says it, follows everyone else's, and draws them
 * over the frame. Does nothing while `shouldShareCursors` says no.
 */
export function useDashboardCursors({ frameRef, frameLoads, frameReady, agentSlug, dashboardSlug, active }: DashboardCursorsOptions): DashboardCursors {
  const { user, isAuthMode, agentMemberCount } = useUser()
  const { track } = useAnalyticsTracking()
  const tabVisible = useTabVisible()
  // Observe the header's cache without a second fetch or polling interval, and only this one answer from it:
  // the cache changes whenever anyone moves anywhere on the agent, and this hook renders the dashboard view.
  const selfId = user?.id
  const teammateIsHere = useCallback((people: PresentPerson[]) => {
    const here = presencePlaceKey({ kind: 'dashboard', dashboardSlug })
    return !!selfId && people.some(person => person.id !== selfId && presencePlaceKey(person.place) === here)
  }, [selfId, dashboardSlug])
  const { data: hasTeammate = false, isError } = useAgentPresence(agentSlug, false, teammateIsHere)
  const sharing = active && shouldShareCursors({
    isAuthMode, agentMemberCount: agentMemberCount(agentSlug), tabVisible,
    hasTeammate: hasTeammate && !isError,
  })
  const [hidden, setHidden] = useHideTeammateCursors()
  const [drawing, setDrawing] = useState(false)

  const onLook = useCallback(() => track('dashboard_look_here_sent', { agent_key: agentSlug }), [track, agentSlug])
  const [connected, setConnected] = useState(false)

  const onFollowed = useCallback(() => track('dashboard_teammate_cursor_followed', { agent_key: agentSlug }), [track, agentSlug])
  const onToggle = useCallback(() => {
    setHidden(!hidden)
    track('dashboard_teammate_cursors_toggled', { agent_key: agentSlug, hidden: !hidden })
  }, [setHidden, hidden, track, agentSlug])
  // Stable while nothing changed: the dashboard view registers it with the header.
  const teammateCursors = useMemo(() => (sharing ? { hidden, onToggle } : undefined), [sharing, hidden, onToggle])

  return {
    sharesPointer: sharing && connected,
    drawsAtAnchors: sharing && drawing,
    ...(connected && teammateCursors ? { teammateCursors } : {}),
    overlay: sharing ? (
      // Keyed by the dashboard: another one starts with nobody on it.
      <TeammateCursors
        key={JSON.stringify([user?.id, agentSlug, dashboardSlug])}
        frameRef={frameRef}
        frameLoads={frameLoads}
        agentSlug={agentSlug}
        dashboardSlug={dashboardSlug}
        shown={!hidden && frameReady}
        onDrawing={setDrawing}
        onReady={setConnected}
        onLook={onLook}
        frameReady={frameReady}
        onFollowed={onFollowed}
      />
    ) : null,
  }
}
