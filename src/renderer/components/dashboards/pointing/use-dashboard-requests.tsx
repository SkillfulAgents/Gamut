import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { toast } from 'sonner'
import { useUser } from '@renderer/context/user-context'
import type { DashboardRequestDecision } from '@shared/lib/dashboard-work/request-schema'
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
  /** A request to open at once: a notification's "Open" lands on its pin. */
  openRequestId?: string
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
  frameRef, agentSlug, agentName, dashboardSlug, canInstruct, active, openRequestId,
}: DashboardRequestsOptions): DashboardRequests {
  const { isAuthMode } = useUser()
  const mayRequest = isAuthMode && !canInstruct
  const { raise, decide, withdraw } = useDashboardRequestActions(agentSlug, dashboardSlug)
  // Which request's card is open. Here, above the layer: it outlives the layer, which is not
  // drawn while the dashboard is not up.
  const [openId, setOpenId] = useState<string | null>(openRequestId ?? null)
  useEffect(() => { if (openRequestId) setOpenId(openRequestId) }, [openRequestId])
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
    withdrawRequest(requestId, { onError: (error) => setFailed({ requestId, message: error.message }) })
  }, [withdrawRequest])
  const onRequestOpenChange = useCallback((requestId: string, open: boolean) => {
    setFailed(null)
    setOpenId((current) => (open ? requestId : current === requestId ? null : current))
  }, [])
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
