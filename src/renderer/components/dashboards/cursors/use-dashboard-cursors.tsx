import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { useUser } from '@renderer/context/user-context'
import { useAnalyticsTracking } from '@renderer/context/analytics-context'
import { dashboardPointerKey, type DashboardPointerEvent } from '@shared/lib/dashboard-pointer/pointer-schema'
import { applyPointerEvent, EMPTY_CURSOR_ROSTER, nextRosterChangeAt, pruneCursorRoster, type CursorRoster } from './cursor-roster'
import { DashboardCursorOverlay } from './dashboard-cursor-overlay'
import { POINTER_TAB_ID, useDashboardPointerSender } from './use-dashboard-pointer-sender'
import { useDashboardPointerStream } from './use-dashboard-pointer-stream'
import { useHideTeammateCursors } from './use-hide-teammate-cursors'

/**
 * The one gate on cursors: while it is false nothing is sent, no stream is
 * open and the page is not asked for the pointer, so a dashboard of an agent
 * nobody else is on costs nothing. While it is true and nobody else has the
 * dashboard open, the sender finds that out by hearing no one and sends slowly.
 *
 * Today "someone else could be here" is the nearest answer there is: accounts
 * are on, and the agent has a second member. Once presence is merged (#2459,
 * #2462) this becomes "presence shows someone else on this dashboard", which
 * is narrower: a teammate who has it open now, not one who could.
 */
export function shouldShareCursors({ isAuthMode, agentMemberCount, tabVisible }: {
  isAuthMode: boolean
  agentMemberCount: number
  tabVisible: boolean
}): boolean {
  return isAuthMode && agentMemberCount > 1 && tabVisible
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
  /** Another tab said something, a cursor or "no cursor": someone is there (the key is its cursor's). `hello`: it asked where everyone is. */
  onHeard: (key: string, hello: boolean) => void
  /** The stream is open (again): what others say from now on is heard. */
  onListening: () => void
  onFollowed: () => void
}

/**
 * Follows everyone's cursors on one dashboard and draws them. The roster
 * lives here, not in the dashboard view: it changes with every pointer event
 * of every teammate, and only this layer has to render for one.
 */
function TeammateCursors({ frameRef, frameLoads, agentSlug, dashboardSlug, shown, onDrawing, onHeard, onListening, onFollowed }: TeammateCursorsProps) {
  const [roster, setRoster] = useState<CursorRoster>(EMPTY_CURSOR_ROSTER)
  const onEvent = useCallback((event: DashboardPointerEvent) => {
    const now = Date.now()
    if (event.tabId !== POINTER_TAB_ID) onHeard(dashboardPointerKey(event), event.kind === 'position' && event.hello === true)
    setRoster(previous => pruneCursorRoster(applyPointerEvent(previous, event, now, POINTER_TAB_ID), now))
  }, [onHeard])
  // Nothing is replayed after a gap: a cursor that left during it would stay until it ran out.
  const onOpen = useCallback(() => {
    setRoster(EMPTY_CURSOR_ROSTER)
    onListening()
  }, [onListening])
  // Followed while hidden too, so the cursors are there the moment they are shown again.
  useDashboardPointerStream({ agentSlug, dashboardSlug, enabled: true, onEvent, onOpen })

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
  const { isAuthMode, agentMemberCount } = useUser()
  const { track } = useAnalyticsTracking()
  const tabVisible = useTabVisible()
  const sharing = active && shouldShareCursors({ isAuthMode, agentMemberCount: agentMemberCount(agentSlug), tabVisible })
  const [hidden, setHidden] = useHideTeammateCursors()
  const [drawing, setDrawing] = useState(false)

  const onLook = useCallback(() => track('dashboard_look_here_sent', { agent_key: agentSlug }), [track, agentSlug])
  const { heardTeammate, hello } = useDashboardPointerSender({ agentSlug, dashboardSlug, frameRef, frameLoads, frameReady, enabled: sharing, onLook })

  const onFollowed = useCallback(() => track('dashboard_teammate_cursor_followed', { agent_key: agentSlug }), [track, agentSlug])
  const onToggle = useCallback(() => {
    setHidden(!hidden)
    track('dashboard_teammate_cursors_toggled', { agent_key: agentSlug, hidden: !hidden })
  }, [setHidden, hidden, track, agentSlug])
  // Stable while nothing changed: the dashboard view registers it with the header.
  const teammateCursors = useMemo(() => (sharing ? { hidden, onToggle } : undefined), [sharing, hidden, onToggle])

  return {
    sharesPointer: sharing,
    drawsAtAnchors: sharing && drawing,
    ...(teammateCursors ? { teammateCursors } : {}),
    overlay: sharing ? (
      // Keyed by the dashboard: another one starts with nobody on it.
      <TeammateCursors
        key={`${agentSlug}/${dashboardSlug}`}
        frameRef={frameRef}
        frameLoads={frameLoads}
        agentSlug={agentSlug}
        dashboardSlug={dashboardSlug}
        shown={!hidden && frameReady}
        onDrawing={setDrawing}
        onHeard={heardTeammate}
        onListening={hello}
        onFollowed={onFollowed}
      />
    ) : null,
  }
}
