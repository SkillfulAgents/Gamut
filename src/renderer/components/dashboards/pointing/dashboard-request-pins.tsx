import type { ReactNode, RefObject } from 'react'
import { Check, Clock, MessageSquarePlus, Minus, X } from 'lucide-react'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { Button } from '@renderer/components/ui/button'
import { PopoverAnchor, PopoverTrigger } from '@renderer/components/ui/popover'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { compactAgo } from '@renderer/lib/last-run'
import type { DashboardRequestDecision } from '@shared/lib/dashboard-work/request-schema'
import type { DashboardWorkView } from '@shared/lib/dashboard-work/schema'
import { ApprovalActions } from '@shared/lib/tools/requests/approval-actions'
import { RequestItemActions } from '@shared/lib/tools/requests/request-item-actions'
import { RequestItemShell } from '@shared/lib/tools/requests/request-item-shell'
import { cn } from '@shared/lib/utils/cn'
import { anchorLabel } from './anchor'
import { AgentTag, DashboardPointCard, DashboardPointPopover, SessionLink, type PointingAgent } from './dashboard-point-card'

/**
 * A Viewer's change requests on a dashboard: a pin at the element each one
 * points at, and the card of the one that is open. A request is a row of
 * `kind: 'request'`; comments' places and the agent's marks are not drawn here.
 */

function Quote({ children }: { children: ReactNode }) {
  return <p className="dashboard-point-quote">{children}</p>
}

const BADGE: Record<DashboardWorkView['status'], ReactNode> = {
  pending: <span className="dashboard-point-pin-badge dashboard-point-pin-badge-pending"><Clock className="h-2.5 w-2.5" strokeWidth={3} /></span>,
  approved: null,
  done: <span className="dashboard-point-pin-badge"><Check className="h-2.5 w-2.5" strokeWidth={3} /></span>,
  declined: <span className="dashboard-point-pin-badge"><X className="h-2.5 w-2.5" strokeWidth={3} /></span>,
  // Never listed: a withdrawn request is gone for everyone.
  withdrawn: null,
}

/** Work that ended without the agent marking a change: over, but nothing says it was done. */
const UNMARKED_BADGE = <span className="dashboard-point-pin-badge"><Minus className="h-2.5 w-2.5" strokeWidth={3} /></span>
function endedUnmarked(request: DashboardWorkView): boolean {
  return request.status === 'done' && !request.changed
}

const STATUS_WORDS: Record<DashboardWorkView['status'], string> = {
  pending: 'waiting for approval',
  approved: 'approved, the agent is working on it',
  done: 'done',
  declined: 'declined',
  withdrawn: 'withdrawn',
}

/** Whose request it is and where it stands, for someone who cannot see the pin or the card. */
function requestName(request: DashboardWorkView): string {
  const whose = request.mine ? 'Your' : `${request.requester?.name ?? 'A teammate'}’s`
  return `${whose} request: ${endedUnmarked(request) ? 'ended with no change marked' : STATUS_WORDS[request.status]}`
}

interface RequestCardProps {
  request: DashboardWorkView
  agent: PointingAgent | undefined
  routeAgentSlug: string
  canDecide: boolean
  onDecide: (requestId: string, decision: DashboardRequestDecision) => void
  onWithdraw: (requestId: string) => void
  busy: boolean
  error: string | null
}

/** A request's card: what it says depends on its state and on who is looking. */
function RequestCard({ request, agent, routeAgentSlug, canDecide, onDecide, onWithdraw, busy, error }: RequestCardProps) {
  const asker = request.requester?.name ?? 'A teammate'
  const decider = request.decidedBy?.name ?? 'the owner'
  const agentName = agent?.name ?? 'the agent'
  const title = request.mine ? 'Your request' : `${asker} requests a change`
  const label = request.anchor && anchorLabel(request.anchor)
  const where = label ? `On ${label} · ` : ''
  // Which page of the dashboard, when it is not the first: the agent is given the route on
  // approval, so the person who approves reads it too. Kept to one line, in full on hover.
  const route = request.anchor?.route ?? '/'
  const page = route === '/' ? null : (
    <>page <code className="dashboard-point-page" title={route} data-testid="dashboard-request-page">{route}</code> · </>
  )
  const when = compactAgo(new Date(request.createdAt))
  const ago = when === 'now' ? 'just now' : `${when} ago`

  if (request.status === 'pending' && canDecide) {
    // The approver's card is the request card the app already uses for the agent's own requests.
    return (
      <RequestItemShell
        title={title}
        subtitle={<>{where}{page}{ago} · Viewer</>}
        icon={<MessageSquarePlus />}
        theme="orange"
        error={error}
        data-testid="dashboard-request-card"
        data-status="pending"
      >
        <Quote>{request.body}</Quote>
        <RequestItemActions>
          <ApprovalActions
            testIdPrefix="dashboard-request"
            disabled={busy}
            denyLabel="Decline"
            allowLabel="Approve"
            onDeny={(reason) => onDecide(request.id, { decision: 'decline', ...(reason ? { reason } : {}) })}
            onAllow={() => onDecide(request.id, { decision: 'approve' })}
          />
        </RequestItemActions>
      </RequestItemShell>
    )
  }
  if (request.status === 'pending') {
    return (
      <RequestItemShell
        title={title}
        subtitle={`${where}${ago}`}
        icon={<MessageSquarePlus />}
        theme="orange"
        waitingText="Waiting for approval"
        readOnly={{
          description: <Quote>{request.body}</Quote>,
          extraContent: request.mine
            ? (
              <div className="mt-3 flex items-center gap-2">
                <span className="min-w-0 flex-1 text-xs text-muted-foreground">
                  {error ?? `The owner of ${agentName} approves it first.`}
                </span>
                <Button size="xs" variant="outline" disabled={busy} onClick={() => onWithdraw(request.id)} data-testid="dashboard-request-withdraw-btn">Withdraw</Button>
              </div>
              )
            : undefined,
        }}
        data-testid="dashboard-request-card"
        data-status="pending"
      >
        {null}
      </RequestItemShell>
    )
  }
  if (request.status === 'approved') {
    return (
      <div className="dashboard-point-card" data-testid="dashboard-request-card" data-status="approved">
        <span className="text-sm font-medium text-foreground">{title}</span>
        <span className="text-xs text-muted-foreground">Approved by {decider}. {agentName} is working on it.</span>
        <Quote>{request.body}</Quote>
        {request.sessionId && <SessionLink routeAgentSlug={routeAgentSlug} sessionId={request.sessionId} />}
      </div>
    )
  }
  if (request.status === 'declined') {
    return (
      <div className="dashboard-point-card" data-testid="dashboard-request-card" data-status="declined">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <X className="h-4 w-4 text-muted-foreground" /> Declined by {decider}
        </span>
        <span className="text-xs text-muted-foreground">Requested by {asker}</span>
        <Quote>{request.body}</Quote>
        {request.declineReason && (
          <span className="flex items-start gap-2 text-xs leading-snug text-foreground/90">
            {request.decidedBy && <span className="mt-px shrink-0"><UserAvatar user={request.decidedBy} size={16} /></span>}
            <span>{request.declineReason}</span>
          </span>
        )}
      </div>
    )
  }
  // The work is over. Only the agent's mark says something changed: a turn also
  // ends on an error, a stop, or a question, as the requester's notification says.
  return (
    <div className="dashboard-point-card" data-testid="dashboard-request-card" data-status="done" data-marked={request.changed ? 'true' : 'false'}>
      <span className="flex items-center gap-2 text-sm font-medium text-foreground">
        {request.changed
          ? <><Check className="h-4 w-4 text-green-600" strokeWidth={2.5} /> Done</>
          : <><Minus className="h-4 w-4 text-muted-foreground" strokeWidth={2.5} /> Ended with no change marked</>}
      </span>
      <span className="text-xs text-muted-foreground">Requested by {asker} · approved by {decider}</span>
      <Quote>{request.body}</Quote>
      {request.changed && (
        <span className="flex items-start gap-2 text-xs leading-snug text-foreground/90">
          <span className="mt-px shrink-0">{agent && <AgentAvatar agent={agent} size={16} state="idle" still />}</span>
          <span><AgentTag /> {request.changed.note}</span>
        </span>
      )}
      {request.sessionId && <SessionLink routeAgentSlug={routeAgentSlug} sessionId={request.sessionId} />}
    </div>
  )
}

interface DashboardRequestPinsProps extends Omit<RequestCardProps, 'request'> {
  frameRef: RefObject<HTMLIFrameElement | null>
  /** The layer: cards stay inside it. */
  boundary: HTMLElement | null
  /** Rows of `kind: 'request'` only. */
  requests: readonly DashboardWorkView[]
  /** Where a request's element is now, when it is on this page of the dashboard and in view. */
  placeOf: (request: DashboardWorkView) => { x: number; y: number } | null
  /** Which of the dashboard's pages the frame is showing. Null until it has answered. */
  route: string | null
  openRequestId: string | null
  /**
   * A request's card was opened or let go of. Closing names the request too: a
   * press on another pin opens that one and closes this one, and the two are
   * not told in a fixed order.
   */
  onRequestOpenChange: (requestId: string, open: boolean) => void
  /** Finished work is on its way out: a done request's pin eases out with it. */
  leaving: boolean
}

export function DashboardRequestPins({
  frameRef, boundary, requests, placeOf, route, openRequestId, onRequestOpenChange, leaving, ...cardProps
}: DashboardRequestPinsProps) {
  const open = requests.find((request) => request.id === openRequestId) ?? null
  const card = open && <RequestCard request={open} {...cardProps} />
  return (
    <>
      {requests.map((request) => {
        const at = placeOf(request)
        if (!at) return null
        const isOpen = request === open
        return (
          <DashboardPointPopover
            key={request.id}
            frameRef={frameRef}
            open={isOpen}
            onOpenChange={(opened) => onRequestOpenChange(request.id, opened)}
          >
            <PopoverTrigger asChild>
              <button
                type="button"
                className={cn('dashboard-point-pin', isOpen && 'dashboard-point-pin-open', request.status === 'done' && leaving && 'dashboard-point-leaving')}
                style={{ left: at.x, top: at.y }}
                aria-label={requestName(request)}
                data-testid="dashboard-request-pin"
                data-request-id={request.id}
                data-status={request.status}
              >
                <span className={cn('dashboard-point-pin-bubble', (request.status === 'done' || request.status === 'declined') && 'dashboard-point-pin-closed')}>
                  {request.requester && <UserAvatar user={request.requester} size={22} />}
                </span>
                {endedUnmarked(request) ? UNMARKED_BADGE : BADGE[request.status]}
              </button>
            </PopoverTrigger>
            {/* Beside the pin, on the side with room, and just under the pin's top so the agent standing beside the pin stays readable above the card. */}
            <DashboardPointCard boundary={boundary} side="right" align="start" sideOffset={16} alignOffset={24} aria-label={requestName(request)}>
              {card}
            </DashboardPointCard>
          </DashboardPointPopover>
        )
      })}

      {/* The open request has no pin to sit beside (a notification's "Open" lands here as often
          as on a pin): its card is docked at the frame's edge and says why, so opening a request
          always shows it. Nothing is scrolled and the page is asked nothing more. */}
      {open && !placeOf(open) && (
        <DashboardPointPopover frameRef={frameRef} open onOpenChange={(opened) => onRequestOpenChange(open.id, opened)}>
          <PopoverAnchor asChild>
            <span aria-hidden className="dashboard-point-dock" />
          </PopoverAnchor>
          <DashboardPointCard boundary={boundary} side="bottom" align="end" sideOffset={0} aria-label={requestName(open)} data-testid="dashboard-request-docked">
            <p className="dashboard-point-docked-why" data-testid="dashboard-request-docked-why">
              {route !== null && open.anchor && open.anchor.route !== route ? 'On another page of this dashboard' : 'Not in view right now'}
            </p>
            {card}
          </DashboardPointCard>
        </DashboardPointPopover>
      )}
    </>
  )
}
