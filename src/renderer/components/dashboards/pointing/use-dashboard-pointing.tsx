import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { toast } from 'sonner'
import { useUser } from '@renderer/context/user-context'
import type { DashboardRequestDecision } from '@shared/lib/dashboard-requests/schema'
import type { ApiAgent } from '@shared/lib/types/api'
import { DashboardCommentOverlay } from '../comments/dashboard-comment-overlay'
import { DashboardPointingLayer } from './dashboard-pointing-layer'
import { useDashboardRequestActions, useDashboardRequests } from './use-dashboard-requests'
import { useDashboardRequestComposer } from './use-dashboard-request-composer'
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
  request?: { onToggle: () => void; state: 'idle' | 'open' | 'sending'; disabled: boolean }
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
  frameRef, frameLoads, frameReady, agentSlug, routeAgentSlug, agent, dashboardSlug, canInstruct, active, openRequestId,
}: DashboardPointingOptions): DashboardPointing {
  const { isAuthMode } = useUser()
  const mayRequest = isAuthMode && !canInstruct
  const { data, isFetchedAfterMount } = useDashboardRequests(agentSlug, dashboardSlug, active)
  const { raise, decide, withdraw, markSeen } = useDashboardRequestActions(agentSlug, dashboardSlug)
  const [agentHidden, setAgentHidden] = useState(readAgentHidden)
  const [openId, setOpenId] = useState<string | null>(openRequestId ?? null)
  useEffect(() => { if (openRequestId) setOpenId(openRequestId) }, [openRequestId])

  const agentName = agent?.name ?? 'the agent'
  const raiseRequest = raise.mutateAsync
  const onRaised = useCallback(() => {
    toast.success('Request sent', { description: `It waits for the owner of ${agentName} to approve it.` })
  }, [agentName])
  const composer = useDashboardRequestComposer({ frameRef, raise: raiseRequest, onRaised })
  const { open: openComposer, close: closeRequest } = composer
  const composerState = composer.state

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

  const decideRequest = decide.mutate
  const withdrawRequest = withdraw.mutate
  const onDecide = useCallback((requestId: string, decision: DashboardRequestDecision) => decideRequest({ requestId, decision }), [decideRequest])
  const onToggleRequest = useCallback(() => {
    if (composerState.phase === 'closed') openComposer()
    else if (!composerState.sending) closeRequest()
  }, [composerState, openComposer, closeRequest])

  const listed = useMemo(() => data?.requests ?? [], [data])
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
  const requests = useMemo(() => listed.filter((request) => !alreadySeen(request) || request.id === openId), [listed, alreadySeen, openId])
  // From this view's own read of the list, not a cached one: a change made
  // while the dashboard was closed is already in the page the frame loads.
  const changeSignal = data && isFetchedAfterMount
    ? listed.reduce((latest, request) => (request.changed ? Math.max(latest, request.changed.at, request.closedAt ?? 0) : latest), 0)
    : null
  const agentIsHere = requests.some((request) => request.changed || (request.status === 'approved' && request.sessionId && request.anchor))
  const drawsAtAnchors = active && requests.some((request) => request.anchor || request.changed)

  const overlays = (
    <>
      {active && (
        <DashboardPointingLayer
          frameRef={frameRef}
          frameLoads={frameLoads}
          agentSlug={agentSlug}
          routeAgentSlug={routeAgentSlug}
          agent={agent}
          requests={requests}
          canDecide={data?.canDecide ?? false}
          agentHidden={agentHidden}
          openRequestId={openId}
          onOpenRequest={setOpenId}
          onDecide={onDecide}
          onWithdraw={withdrawRequest}
          busy={decide.isPending || withdraw.isPending}
          error={(decide.error ?? withdraw.error)?.message ?? null}
          leaving={leaving}
          onHold={setHolding}
          showing={showing}
          alreadySeen={alreadySeen}
          onFinishedDrawn={setDrawn}
        />
      )}
      {composerState.phase === 'open' && (
        <DashboardCommentOverlay
          pin={composerState.pin}
          onPin={(pin) => void composer.setPin(pin)}
          onSend={(text) => void composer.send(text)}
          onClose={closeRequest}
          sending={composerState.sending}
          error={composerState.error}
          closing={composerState.closing}
          request={{ target: composerState.target?.rect ?? null }}
        />
      )}
    </>
  )

  // Stable while nothing changed: the dashboard view registers these with the
  // header, and a new object on every render would register on every render.
  const requestState = composerState.phase === 'open' ? (composerState.sending ? 'sending' as const : 'open' as const) : 'idle' as const
  const request = useMemo(
    () => (mayRequest ? { onToggle: onToggleRequest, state: requestState, disabled: !active } : undefined),
    [mayRequest, onToggleRequest, requestState, active],
  )
  const agentOnDashboard = useMemo(
    () => (agentIsHere ? { hidden: agentHidden, onToggle: toggleAgent } : undefined),
    [agentIsHere, agentHidden, toggleAgent],
  )

  return {
    drawsAtAnchors,
    ...(request ? { request } : {}),
    ...(agentOnDashboard ? { agentOnDashboard } : {}),
    changeSignal,
    closeRequest,
    overlays,
  }
}
