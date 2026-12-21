import { useCallback, useMemo, useState, type ReactNode, type RefObject } from 'react'
import type { ApiAgent } from '@shared/lib/types/api'
import { DashboardPointingLayer } from './dashboard-pointing-layer'
import { useDashboardRequests, type DashboardRequests } from './use-dashboard-requests'
import { useDashboardWork, useMarkDashboardWorkSeen } from './use-dashboard-work'
import { NO_DASHBOARD_WORK_DRAWN, useSeenDashboardWork, type DashboardWorkDrawn } from './use-seen-dashboard-work'

/** Per browser, for every dashboard: it changes only what this person sees. */
const AGENT_HIDDEN_KEY = 'gamut:dashboard-agent-hidden'

function readAgentHidden(): boolean {
  try {
    return window.localStorage.getItem(AGENT_HIDDEN_KEY) === 'true'
  } catch {
    return false
  }
}

interface DashboardPointingOptions {
  frameRef: RefObject<HTMLIFrameElement | null>
  /** Changes each time the frame loads a document. */
  frameLoads: number
  /** The frame is showing a loaded page, not on its way to one. */
  frameReady: boolean
  /** The agent's canonical slug, and the slug the app's routes use for it. */
  agentSlug: string
  routeAgentSlug: string
  agent: Pick<ApiAgent, 'slug' | 'avatar' | 'name'> | undefined
  dashboardSlug: string
  /** The person may instruct the agent: their gesture is a comment, not a request. */
  canInstruct: boolean
  /** The dashboard is up and showing: there is a page to draw on. */
  active: boolean
  /** A request to open at once: a notification's "Open" lands on its pin. */
  openRequestId?: string
}

export interface DashboardPointing {
  /** The app has something to draw at an element, so the page is asked to say when its layout moves. */
  drawsAtAnchors: boolean
  /** The header's button for someone who cannot instruct the agent. Absent for everyone else. */
  request?: DashboardRequests['button']
  /** The header's switch, offered once the agent has something on this dashboard. */
  agentOnDashboard?: { hidden: boolean; onToggle: () => void }
  /**
   * Rises when the agent marks a change on this dashboard and when that work
   * ends: the page in the frame is then out of date. Null until the list has
   * loaded, so what was already there when the dashboard opened is not news.
   */
  changeSignal: number | null
  /** Close the request composer: the dashboard under it changed. */
  closeRequest: () => void
  /** Over the frame, inside its positioned container. */
  overlays: ReactNode
}

/**
 * Everything pointed at on a dashboard, for the dashboard view: the agent at
 * its work and its marks (for anyone, the desktop app's one person included),
 * and change requests (only where someone cannot instruct the agent, which
 * needs sign-in and a second member: a Viewer).
 */
export function useDashboardPointing({
  frameRef, frameLoads, frameReady, agentSlug, routeAgentSlug, agent, dashboardSlug, canInstruct, active, openRequestId: requestToOpen,
}: DashboardPointingOptions): DashboardPointing {
  const { data, isFetchedAfterMount, isFetching } = useDashboardWork(agentSlug, dashboardSlug, active)
  const markSeen = useMarkDashboardWorkSeen(agentSlug, dashboardSlug)
  const requests = useDashboardRequests({
    frameRef, agentSlug, agentName: agent?.name ?? 'the agent', dashboardSlug, canInstruct, active, openRequestId: requestToOpen,
    // The feed's hint starts a read before a notification about the same change arrives, so a
    // list with no read on its way is the one to judge a notification's request by.
    listed: data && isFetchedAfterMount && !isFetching ? data.work : null,
  })
  const [agentHidden, setAgentHidden] = useState(readAgentHidden)

  const toggleAgent = useCallback(() => {
    setAgentHidden((hidden) => {
      try {
        window.localStorage.setItem(AGENT_HIDDEN_KEY, String(!hidden))
      } catch {
        // Private mode: the switch still works until the page is closed.
      }
      return !hidden
    })
  }, [])

  const listed = useMemo(() => data?.work ?? [], [data])
  // Finished work is shown to a person once and then leaves the dashboard; a
  // request opened on purpose (from its notification) stays while it is open.
  const reportSeen = markSeen.mutate
  // The layer says what it has drawn and whether the person is reading it
  // (an outline's card, or a done request's card): finished work stays while
  // it is read, and its few seconds run only while it is on a loaded page.
  const [holding, setHolding] = useState(false)
  const [drawn, setDrawn] = useState<DashboardWorkDrawn>(NO_DASHBOARD_WORK_DRAWN)
  // One value for the timer and for the fade: they stop and start together.
  const leaving = active && frameReady && !holding
  const { seen: alreadySeen, showing } = useSeenDashboardWork({
    seenThrough: data?.seenThrough ?? 0,
    drawn,
    running: leaving,
    onSeen: reportSeen,
  })
  const openRequestId = requests.openId
  const work = useMemo(() => listed.filter((row) => !alreadySeen(row) || row.id === openRequestId), [listed, alreadySeen, openRequestId])
  // From this view's own read of the list, not a cached one: a change made
  // while the dashboard was closed is already in the page the frame loads.
  const changeSignal = data && isFetchedAfterMount
    ? listed.reduce((latest, row) => (row.changed ? Math.max(latest, row.changed.at, row.closedAt ?? 0) : latest), 0)
    : null
  const agentIsHere = work.some((row) => row.changed || (row.status === 'approved' && row.sessionId && row.anchor))
  const drawsAtAnchors = active && work.some((row) => row.anchor || row.changed)

  const layer = active && (
    <DashboardPointingLayer
      frameRef={frameRef}
      frameLoads={frameLoads}
      agentSlug={agentSlug}
      routeAgentSlug={routeAgentSlug}
      agent={agent}
      work={work}
      agentHidden={agentHidden}
      canDecide={data?.canDecide ?? false}
      {...requests.layer}
      leaving={leaving}
      onHold={setHolding}
      showing={showing}
      alreadySeen={alreadySeen}
      onFinishedDrawn={setDrawn}
    />
  )

  // Stable while nothing changed: the dashboard view registers it with the
  // header, and a new object on every render would register on every render.
  const agentOnDashboard = useMemo(
    () => (agentIsHere ? { hidden: agentHidden, onToggle: toggleAgent } : undefined),
    [agentIsHere, agentHidden, toggleAgent],
  )

  return {
    drawsAtAnchors,
    ...(agentOnDashboard ? { agentOnDashboard } : {}),
    changeSignal,
    ...(requests.button ? { request: requests.button } : {}),
    closeRequest: requests.closeComposer,
    overlays: <>{layer}{requests.composer}</>,
  }
}
