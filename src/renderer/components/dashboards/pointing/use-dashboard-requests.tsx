import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { useUser } from '@renderer/context/user-context'
import type { DashboardRequestDecision } from '@shared/lib/dashboard-work/request-schema'
import type { DashboardWorkView } from '@shared/lib/dashboard-work/schema'
import { DashboardCommentOverlay } from '../comments/dashboard-comment-overlay'
import type { DashboardPointingLayerProps } from './dashboard-pointing-layer'
import { useDashboardRequestActions } from './use-dashboard-work'
import { useDashboardRequestComposer } from './use-dashboard-request-composer'

interface DashboardRequestsOptions {
  frameRef: RefObject<HTMLIFrameElement | null>
  /** The agent's canonical slug. */
  agentSlug: string
  agentName: string
  dashboardSlug: string
  /** The person may instruct the agent: their gesture is a comment, not a request. */
  canInstruct: boolean
  /** The dashboard is up and showing: there is a page to point at. */
  active: boolean
  /** A request to open at once: a notification's "Open" lands on its pin. It is the `request` of the page's URL. */
  openRequestId?: string
  /**
   * What is pinned to the dashboard, once this view has read it and no newer
   * read is on its way. Null until then: a list from before cannot say that a
   * request is gone.
   */
  listed: readonly DashboardWorkView[] | null
}

export interface DashboardRequests {
  /** Which request's card is open. */
  openId: string | null
  /** The header's button for someone who cannot instruct the agent. Absent for everyone else. */
  button?: { onToggle: () => void; state: 'idle' | 'open' | 'sending'; disabled: boolean }
  /** Close the request composer: the dashboard under it changed. */
  closeComposer: () => void
  /** What the pointing layer draws the pins and the open card with. */
  layer: Pick<DashboardPointingLayerProps, 'openRequestId' | 'onRequestOpenChange' | 'onDecide' | 'onWithdraw' | 'busy' | 'error'>
  /** The composer, over the frame, while a request is being written. */
  composer: ReactNode
}

/**
 * A Viewer's change requests on a dashboard, for `useDashboardPointing`: which
 * request's card is open, the Owner's decision and the Viewer's withdrawal,
 * and the composer a request is written in. They exist only where someone
 * cannot instruct the agent, which needs sign-in and a second member: a Viewer.
 */
export function useDashboardRequests({
  frameRef, agentSlug, agentName, dashboardSlug, canInstruct, active, openRequestId, listed,
}: DashboardRequestsOptions): DashboardRequests {
  const { isAuthMode } = useUser()
  const mayRequest = isAuthMode && !canInstruct
  const { raise, decide, withdraw } = useDashboardRequestActions(agentSlug, dashboardSlug)
  // Which request's card is open. Here, above the layer: it outlives the layer, which is not
  // drawn while the dashboard is not up.
  const [openId, setOpenId] = useState<string | null>(openRequestId ?? null)
  useEffect(() => { if (openRequestId) setOpenId(openRequestId) }, [openRequestId])
  // The URL names a request only until that request has been shown or found gone. Left there, a
  // second notification about the same request would change nothing and so open nothing, and a
  // reload would reopen a card the person closed.
  const navigate = useNavigate()
  const forgetRequestInUrl = useCallback(() => {
    void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, request: undefined }), replace: true })
  }, [navigate])
  // A notification outlives its request: withdrawn, deleted with its session, or closed more
  // than a day ago. Its "Open" then lands on a dashboard with nothing to show, so say why, once.
  const gone = !!openRequestId && listed !== null && !listed.some((row) => row.id === openRequestId)
  useEffect(() => {
    if (!gone) return
    toast('This request is no longer on the dashboard')
    setOpenId((current) => (current === openRequestId ? null : current))
    forgetRequestInUrl()
  }, [gone, openRequestId, forgetRequestInUrl])
  // The last decision or withdrawal that failed, and on which request: only that request's card
  // says so, until it is opened again or the person acts again.
  const [failed, setFailed] = useState<{ requestId: string; message: string } | null>(null)

  const raiseRequest = raise.mutateAsync
  const onRaised = useCallback(() => {
    toast.success('Request sent', { description: `It waits for the owner of ${agentName} to approve it.` })
  }, [agentName])
  const composer = useDashboardRequestComposer({ frameRef, raise: raiseRequest, onRaised })
  const { open: openComposer, close: closeComposer } = composer
  const composerState = composer.state

  const decideRequest = decide.mutate
  const withdrawRequest = withdraw.mutate
  const onDecide = useCallback((requestId: string, decision: DashboardRequestDecision) => {
    setFailed(null)
    decideRequest({ requestId, decision }, { onError: (error) => setFailed({ requestId, message: error.message }) })
  }, [decideRequest])
  const onWithdraw = useCallback((requestId: string) => {
    setFailed(null)
    // Their own withdrawal takes the request off the dashboard: it is not news to them that it is gone.
    if (requestId === openRequestId) forgetRequestInUrl()
    withdrawRequest(requestId, { onError: (error) => setFailed({ requestId, message: error.message }) })
  }, [withdrawRequest, openRequestId, forgetRequestInUrl])
  const onRequestOpenChange = useCallback((requestId: string, open: boolean) => {
    setFailed(null)
    setOpenId((current) => (open ? requestId : current === requestId ? null : current))
    if (!open && requestId === openRequestId) forgetRequestInUrl()
  }, [openRequestId, forgetRequestInUrl])
  const onToggle = useCallback(() => {
    if (composerState.phase === 'closed') openComposer()
    else if (!composerState.sending) closeComposer()
  }, [composerState, openComposer, closeComposer])

  // Stable while nothing changed: the dashboard view registers it with the
  // header, and a new object on every render would register on every render.
  const buttonState = composerState.phase === 'open' ? (composerState.sending ? 'sending' as const : 'open' as const) : 'idle' as const
  const button = useMemo(
    () => (mayRequest ? { onToggle, state: buttonState, disabled: !active } : undefined),
    [mayRequest, onToggle, buttonState, active],
  )

  return {
    openId,
    ...(button ? { button } : {}),
    closeComposer,
    layer: {
      openRequestId: openId,
      onRequestOpenChange,
      onDecide,
      onWithdraw,
      busy: decide.isPending || withdraw.isPending,
      error: failed && failed.requestId === openId ? failed.message : null,
    },
    composer: composerState.phase === 'open' && (
      <DashboardCommentOverlay
        pin={composerState.pin}
        onPin={(pin) => void composer.setPin(pin)}
        onSend={(text) => void composer.send(text)}
        onClose={closeComposer}
        sending={composerState.sending}
        error={composerState.error}
        closing={composerState.closing}
        request={{ target: composerState.target?.rect ?? null }}
      />
    ),
  }
}
