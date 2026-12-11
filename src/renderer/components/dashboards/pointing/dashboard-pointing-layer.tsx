import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Check, ChevronDown, Clock, Loader2, MessageSquarePlus, Minus, X } from 'lucide-react'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { deriveActivityStatus } from '@renderer/components/messages/activity-orb'
import { AppLink } from '@renderer/components/ui/app-link'
import { Button } from '@renderer/components/ui/button'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { useMessages } from '@renderer/hooks/use-messages'
import { compactAgo } from '@renderer/lib/last-run'
import type { DashboardLocateItem, DashboardLocated } from '@shared/lib/dashboard-inspect-schema'
import type { DashboardRequestDecision, DashboardRequestView } from '@shared/lib/dashboard-requests/schema'
import { ApprovalActions } from '@shared/lib/tools/requests/approval-actions'
import { RequestItemActions } from '@shared/lib/tools/requests/request-item-actions'
import { RequestItemShell } from '@shared/lib/tools/requests/request-item-shell'
import type { ApiAgent } from '@shared/lib/types/api'
import { cn } from '@shared/lib/utils/cn'
import { deriveTaskList } from '@shared/lib/utils/derive-task-list'
import { useDashboardAnchorBoxes, useDashboardFramePointerDown } from '../comments/dashboard-frame'
import { anchorLabel } from './anchor'
import { dashboardWorkFinishedAt, type DashboardWorkDrawn } from './use-seen-dashboard-work'
import './dashboard-pointing.css'

/**
 * What the app draws over a dashboard at its elements: the agent where it is
 * working, its outline on what it changed, and the pins of change requests
 * with their cards.
 *
 * The layer is the app's own, laid over the frame, and takes no click from the
 * dashboard: only its own buttons and cards take the pointer. It cannot see
 * into the frame (in the desktop app that is another origin), so every
 * position is an anchor the page's injected script locates for it. An element
 * that is scrolled out of view, is on another of the dashboard's pages, or can
 * no longer be found is simply not drawn.
 */

type Agent = Pick<ApiAgent, 'slug' | 'avatar' | 'name'>

export interface DashboardPointingLayerProps {
  frameRef: RefObject<HTMLIFrameElement | null>
  /** Changes each time the frame loads a document, so anchors are located in the new one. */
  frameLoads: number
  /** The agent's canonical slug (session reads) and the slug the app's routes use (links). */
  agentSlug: string
  routeAgentSlug: string
  agent: Agent | undefined
  requests: readonly DashboardRequestView[]
  /** The person may approve and decline: the agent's Owner. */
  canDecide: boolean
  /** The local switch: this person does not want the agent drawn on the dashboard. Requests stay. */
  agentHidden: boolean
  openRequestId: string | null
  onOpenRequest: (id: string | null) => void
  onDecide: (requestId: string, decision: DashboardRequestDecision) => void
  onWithdraw: (requestId: string) => void
  /** A decision or withdrawal is on its way. */
  busy: boolean
  /** Why the last one failed, shown on the open card. */
  error: string | null
  /**
   * Finished work is on its way out: it is drawn on a loaded page and nobody
   * is reading it. False holds it at full strength (a card of it is open, the
   * pointer is on its outline's tag, or the frame is loading).
   */
  leaving?: boolean
  /** The person started or stopped reading finished work that is on screen. */
  onHold?: (held: boolean) => void
  /** Changes each time finished work's few seconds start: what is easing out starts its fade again with them. */
  showing?: number
  /**
   * Finished work this person was already shown. A done request kept in the
   * list because its card is open is one: its outline is not drawn again.
   */
  alreadySeen?: (request: DashboardRequestView) => boolean
  /** What finished work is drawn right now. The same object while nothing about it changed. */
  onFinishedDrawn?: (drawn: DashboardWorkDrawn) => void
}

const anchorKey = (id: string) => `anchor:${id}`
const markKey = (id: string) => `mark:${id}`

/** The point of an anchor inside its located box, in the layer's own pixels (the frame's CSS pixels). */
function pointIn(located: DashboardLocated, fx: number, fy: number): { x: number; y: number } {
  return { x: located.rect.x + located.rect.width * fx, y: located.rect.y + located.rect.height * fy }
}

/** The word that marks everything the agent draws, so it is never taken for a person. */
function AgentTag() {
  return <span className="dashboard-point-agent-tag">Agent</span>
}

function SessionLink({ routeAgentSlug, sessionId }: { routeAgentSlug: string; sessionId: string }) {
  return (
    <AppLink
      to="/agents/$slug/sessions/$sessionId"
      params={{ slug: routeAgentSlug, sessionId }}
      className="dashboard-point-link"
      data-testid="dashboard-point-session-link"
    >
      Open the session
    </AppLink>
  )
}

function Quote({ children }: { children: ReactNode }) {
  return <p className="dashboard-point-quote">{children}</p>
}

/**
 * The agent at the element it was asked to work on: its own avatar, the word
 * "Agent", and what the session says it is doing. The status opens the same
 * task list the session shows, with a link to the session.
 */
function AgentAtWork({ agent, agentSlug, routeAgentSlug, sessionId, at, besidePin }: {
  agent: Agent | undefined
  agentSlug: string
  routeAgentSlug: string
  sessionId: string
  at: { x: number; y: number }
  /** A request's pin sits at the same point: the agent stands beside it, not on it. */
  besidePin: boolean
}) {
  const [open, setOpen] = useState(false)
  const { isCompacting, apiRetry, isThinking } = useMessageStream(sessionId, agentSlug, ['isCompacting', 'apiRetry', 'isThinking'])
  const { data: messages } = useMessages(sessionId, agentSlug)
  const { todos, activeItem } = useMemo(() => deriveTaskList(messages), [messages])
  const { statusText } = deriveActivityStatus({ isCompacting, apiRetry, isThinking, activeForm: activeItem?.activeForm ?? null })
  return (
    <span
      className={cn('dashboard-point-agent', besidePin && 'dashboard-point-agent-beside-pin')}
      style={{ left: at.x, top: at.y }}
      data-testid="dashboard-point-agent"
      data-session-id={sessionId}
    >
      <span className="dashboard-point-agent-avatar">{agent && <AgentAvatar agent={agent} size={26} state="working" />}</span>
      <span className="dashboard-point-agent-column">
        <button
          type="button"
          className="dashboard-point-agent-status"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-label={`${agent?.name ?? 'The agent'} (agent) is working here: ${statusText}`}
          data-testid="dashboard-point-agent-status"
        >
          <AgentTag />
          <span className="truncate">{statusText}</span>
          <ChevronDown className={cn('h-3 w-3 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
        </button>
        {open && (
          <span className="dashboard-point-card dashboard-point-agent-steps" data-testid="dashboard-point-agent-steps">
            <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <span className="truncate">{agent?.name ?? 'The agent'}</span>
              <AgentTag />
            </span>
            {(todos ?? []).map((todo, index) => (
              // eslint-disable-next-line react/no-array-index-key -- a task list has no ids; its order is its identity
              <span key={index} className="flex items-center gap-2 text-xs">
                {todo.status === 'completed'
                  ? <Check className="h-3 w-3 shrink-0 text-muted-foreground" strokeWidth={2.5} />
                  : todo.status === 'in_progress'
                    ? <Loader2 className="h-3 w-3 shrink-0 text-foreground" />
                    : <span className="h-3 w-3 shrink-0" />}
                <span className={todo.status === 'in_progress' ? 'text-foreground' : 'text-muted-foreground'}>{todo.content}</span>
              </span>
            ))}
            {!todos?.length && <span className="text-xs text-muted-foreground">It has not listed its steps.</span>}
            <SessionLink routeAgentSlug={routeAgentSlug} sessionId={sessionId} />
          </span>
        )}
      </span>
    </span>
  )
}

/**
 * A card over the dashboard closes as a popover does: on Escape, and on a
 * press anywhere that is not `inside` it, in the app or in the dashboard
 * itself (which the page reports; the app cannot see into the frame). Leaving
 * the window does not close it.
 */
function useCloseOnPressElsewhere(
  open: boolean,
  frameRef: RefObject<HTMLIFrameElement | null>,
  inside: (target: Node) => boolean,
  close: () => void,
): void {
  const latest = useRef({ inside, close })
  latest.current = { inside, close }
  useDashboardFramePointerDown(frameRef, open, () => latest.current.close())
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !latest.current.inside(event.target)) latest.current.close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      // A popover, menu or dialog that is open takes its own Escape, and the card stays. Heard
      // while the key is on its way down (capture), because that is the only moment the document
      // still shows what is open: once anything has handled the key, the popover that took it has
      // closed. `defaultPrevented` cannot be used instead: one that closed earlier and is still
      // in the document goes on preventing it.
      if (event.key === 'Escape' && !document.querySelector(OPEN_OVER_CARD)) latest.current.close()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])
}

/** What a card's own controls open outside it (the decline reason's popover): part of the card for this purpose. */
const FLOATING_OVER_CARD = '[data-radix-popper-content-wrapper]'
/** Something open that takes Escape for itself. */
const OPEN_OVER_CARD = ':is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"])[data-state="open"]'

/** The holder that is not an outline: a done request's open card. */
const OPEN_CARD = 'open-card'

/** The outline on what the agent says it changed, with its one line on a click. */
function ChangedMark({ agent, routeAgentSlug, request, box, leaving, open, onOpen, onHold }: {
  agent: Agent | undefined
  routeAgentSlug: string
  request: DashboardRequestView & { changed: NonNullable<DashboardRequestView['changed']> }
  box: DashboardLocated['rect']
  leaving: boolean
  /** Its card is open. Kept by the layer: this outline is not drawn while the page cannot place it, and the card must come back with it. */
  open: boolean
  onOpen: (open: boolean) => void
  onHold: (id: string, held: boolean) => void
}) {
  const setOpen = onOpen
  const [pointed, setPointed] = useState(false)
  const { changed, id } = request
  // Finished, and its card is open or the pointer is on its tag: the person is reading it.
  const held = request.status === 'done' && (open || pointed)
  useEffect(() => {
    onHold(id, held)
    return () => onHold(id, false)
  }, [id, held, onHold])
  return (
    <span
      data-mark-id={id}
      // Finished work is on its way out (use-seen-dashboard-work.ts); work still going stays.
      className={cn('dashboard-point-changed', request.status === 'done' && leaving && 'dashboard-point-leaving')}
      style={{ left: box.x - 8, top: box.y - 8, width: box.width + 16, height: box.height + 16 }}
      data-testid="dashboard-point-changed"
    >
      <span className="dashboard-point-changed-anchor">
        <button
          type="button"
          className="dashboard-point-changed-tag"
          onClick={() => setOpen(!open)}
          onPointerEnter={() => setPointed(true)}
          onPointerLeave={() => setPointed(false)}
          aria-expanded={open}
          data-testid="dashboard-point-changed-tag"
        >
          {agent && <AgentAvatar agent={agent} size={16} state="idle" still />}
          <AgentTag />
          <span>changed this · {compactAgo(new Date(changed.at))}</span>
        </button>
        {open && (
          <span className="dashboard-point-card dashboard-point-changed-card" data-testid="dashboard-point-changed-card">
            <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <span className="truncate">{agent?.name ?? 'The agent'}</span>
              <AgentTag />
            </span>
            <span className="text-xs leading-snug text-foreground/90">{changed.note}</span>
            {request.kind === 'request' && request.requester?.name && (
              <span className="text-[11px] text-muted-foreground">For {request.requester.name}’s request.</span>
            )}
            {request.sessionId && <SessionLink routeAgentSlug={routeAgentSlug} sessionId={request.sessionId} />}
          </span>
        )}
      </span>
    </span>
  )
}

const BADGE: Record<DashboardRequestView['status'], ReactNode> = {
  pending: <span className="dashboard-point-pin-badge dashboard-point-pin-badge-pending"><Clock className="h-2.5 w-2.5" strokeWidth={3} /></span>,
  approved: null,
  done: <span className="dashboard-point-pin-badge"><Check className="h-2.5 w-2.5" strokeWidth={3} /></span>,
  declined: <span className="dashboard-point-pin-badge"><X className="h-2.5 w-2.5" strokeWidth={3} /></span>,
  // Never listed: a withdrawn request is gone for everyone.
  withdrawn: null,
}

/** Work that ended without the agent marking a change: over, but nothing says it was done. */
const UNMARKED_BADGE = <span className="dashboard-point-pin-badge"><Minus className="h-2.5 w-2.5" strokeWidth={3} /></span>
function endedUnmarked(request: DashboardRequestView): boolean {
  return request.status === 'done' && !request.changed
}

const STATUS_WORDS: Record<DashboardRequestView['status'], string> = {
  pending: 'waiting for approval',
  approved: 'approved, the agent is working on it',
  done: 'done',
  declined: 'declined',
  withdrawn: 'withdrawn',
}

interface RequestCardProps {
  request: DashboardRequestView
  agent: Agent | undefined
  routeAgentSlug: string
  canDecide: boolean
  onDecide: (requestId: string, decision: DashboardRequestDecision) => void
  onWithdraw: (requestId: string) => void
  busy: boolean
  error: string | null
}

/** A request's card beside its pin: what it says depends on its state and on who is looking. */
function RequestCard({ request, agent, routeAgentSlug, canDecide, onDecide, onWithdraw, busy, error }: RequestCardProps) {
  const asker = request.requester?.name ?? 'A teammate'
  const decider = request.decidedBy?.name ?? 'the owner'
  const agentName = agent?.name ?? 'the agent'
  const title = request.mine ? 'Your request' : `${asker} requests a change`
  const label = request.anchor && anchorLabel(request.anchor)
  const where = label ? `On ${label} · ` : ''
  const when = compactAgo(new Date(request.createdAt))
  const ago = when === 'now' ? 'just now' : `${when} ago`

  if (request.status === 'pending' && canDecide) {
    // The approver's card is the request card the app already uses for the agent's own requests.
    return (
      <RequestItemShell
        title={title}
        subtitle={`${where}${ago} · Viewer`}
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

export function DashboardPointingLayer({
  frameRef, frameLoads, agentSlug, routeAgentSlug, agent, requests, canDecide, agentHidden,
  openRequestId, onOpenRequest, onDecide, onWithdraw, busy, error, leaving = true, onHold, showing = 0, alreadySeen, onFinishedDrawn,
}: DashboardPointingLayerProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  // Which outlines are being read. One report for all of them: any one holds the rest too.
  const reading = useRef(new Set<string>())
  const holdMark = useCallback((id: string, held: boolean) => {
    if (held) reading.current.add(id)
    else reading.current.delete(id)
    onHold?.(reading.current.size > 0)
  }, [onHold])
  const cardRef = useRef<HTMLDivElement>(null)

  const pins = requests.filter((request) => request.kind === 'request' && request.anchor)
  const work = agentHidden ? [] : requests.filter((request) => request.status === 'approved' && request.sessionId && request.anchor)
  // A change's outline is a notice: one this person was already shown is not drawn again,
  // even while its request stays listed for an open card.
  const marks = agentHidden ? [] : requests.filter((request) => request.changed && !alreadySeen?.(request))
  // Which change's card is open. Here, not in the outline: a refresh of the frame takes the
  // outline away until the new page can place it, and the card comes back with it.
  const [openMarkId, setOpenMarkId] = useState<string | null>(null)
  // An open card holds the outline on the dashboard, so it must not stay open by accident. Heard
  // here for the same reason the id is kept here: Escape still closes it in the moment a
  // refreshing frame has the outline off the screen.
  useCloseOnPressElsewhere(
    openMarkId !== null,
    frameRef,
    (target) => target instanceof Element && target.closest('[data-mark-id]')?.getAttribute('data-mark-id') === openMarkId,
    () => setOpenMarkId(null),
  )
  // The open change is no longer one to draw (seen, gone, or the agent hidden): its card is not
  // waiting to reopen if the agent marks that row again.
  const openMarkListed = openMarkId === null || marks.some((request) => request.id === openMarkId)
  useEffect(() => {
    if (!openMarkListed) setOpenMarkId(null)
  }, [openMarkListed])

  const anchors: DashboardLocateItem[] = [
    ...requests.flatMap((request) => (request.anchor && (pins.includes(request) || work.includes(request))
      ? [{ key: anchorKey(request.id), selector: request.anchor.selector, fx: request.anchor.fx, fy: request.anchor.fy }]
      : [])),
    // The whole element is outlined, so where inside it the mark "is" does not matter.
    ...marks.flatMap((request) => (request.changed ? [{ key: markKey(request.id), selector: request.changed.selector, fx: 0.5, fy: 0.5 }] : [])),
  ]
  const { route, boxes } = useDashboardAnchorBoxes(frameRef, anchors, frameLoads)

  /** Where a request's anchor is now, when it is on this page of the dashboard and in view. */
  const placeOf = (request: DashboardRequestView): { x: number; y: number } | null => {
    const located = boxes.get(anchorKey(request.id))
    if (!request.anchor || !located?.inView || request.anchor.route !== route) return null
    return pointIn(located, request.anchor.fx, request.anchor.fy)
  }

  const open = pins.find((request) => request.id === openRequestId) ?? null
  const openAt = open ? placeOf(open) : null

  // The request's card closes on a press elsewhere. Its own pin is not
  // elsewhere: the pin's click closes it, and a press that closed it first
  // would have that click open it again.
  useCloseOnPressElsewhere(
    !!open && !!openAt,
    frameRef,
    (target) => !!cardRef.current?.contains(target)
      || (target instanceof Element && (!!target.closest('.dashboard-point-pin') || !!target.closest(FLOATING_OVER_CARD))),
    () => onOpenRequest(null),
  )

  // A done request's card holds only while it is really on screen: an open id
  // whose pin cannot be placed shows no card, and must not keep everything else.
  const readingDoneCard = !!open && !!openAt && open.status === 'done'
  useEffect(() => {
    holdMark(OPEN_CARD, readingDoneCard)
    return () => holdMark(OPEN_CARD, false)
  }, [readingDoneCard, holdMark])

  // What finished work is drawn now: only that is being shown to the person. An outline counts
  // when some of it is inside the frame, not merely when the page can find its element.
  const frameSize = { width: frameRef.current?.clientWidth ?? 0, height: frameRef.current?.clientHeight ?? 0 }
  const onScreen = (rect: DashboardLocated['rect']) => frameSize.width === 0 || frameSize.height === 0
    || (rect.x < frameSize.width && rect.x + rect.width > 0 && rect.y < frameSize.height && rect.y + rect.height > 0)
  const finishedOnScreen = [
    ...marks.filter((request) => {
      const located = boxes.get(markKey(request.id))
      return request.status === 'done' && !!located && onScreen(located.rect)
    }),
    ...pins.filter((request) => request.status === 'done' && !!placeOf(request)),
  ]
  const drawnThrough = Math.max(0, ...finishedOnScreen.map(dashboardWorkFinishedAt))
  const drawnKey = [...new Set(finishedOnScreen.map((request) => request.id))].sort().join(' ')
  useEffect(() => {
    onFinishedDrawn?.({ through: drawnThrough, key: drawnKey })
  }, [drawnThrough, drawnKey, onFinishedDrawn])

  // The few seconds started (again): every fade in progress starts over with them, on the
  // elements as they are, so nothing is redrawn and an open card stays open.
  useLayoutEffect(() => {
    for (const element of rootRef.current?.querySelectorAll('.dashboard-point-leaving') ?? []) {
      // Not in every environment that renders this (a test's DOM has no animations).
      for (const animation of element.getAnimations?.() ?? []) animation.currentTime = 0
    }
  }, [showing])

  // The open card sits beside its pin, on the side with room, and always inside the frame.
  useLayoutEffect(() => {
    const card = cardRef.current
    const root = rootRef.current
    if (!card || !root || !openAt) return
    let left = openAt.x + 46
    if (left + card.offsetWidth > root.clientWidth - 12) left = openAt.x - 16 - card.offsetWidth
    left = Math.max(12, left)
    // Just under the pin's top, so the agent standing beside the pin stays readable above the card.
    const top = Math.min(Math.max(12, openAt.y - 6), Math.max(12, root.clientHeight - 12 - card.offsetHeight))
    card.style.left = `${left}px`
    card.style.top = `${top}px`
  })

  return (
    <div ref={rootRef} className="dashboard-point-layer" data-testid="dashboard-pointing-layer">
      {marks.map((request) => {
        const located = boxes.get(markKey(request.id))
        if (!located || !request.changed) return null
        return (
          <ChangedMark
            key={request.id}
            agent={agent}
            routeAgentSlug={routeAgentSlug}
            request={{ ...request, changed: request.changed }}
            box={located.rect}
            leaving={leaving}
            open={openMarkId === request.id}
            onOpen={(open) => setOpenMarkId(open ? request.id : null)}
            onHold={holdMark}
          />
        )
      })}

      {pins.map((request) => {
        const at = placeOf(request)
        if (!at) return null
        const isOpen = request.id === openRequestId
        return (
          <button
            key={request.id}
            type="button"
            className={cn('dashboard-point-pin', isOpen && 'dashboard-point-pin-open', request.status === 'done' && leaving && 'dashboard-point-leaving')}
            style={{ left: at.x, top: at.y }}
            onClick={() => onOpenRequest(isOpen ? null : request.id)}
            aria-expanded={isOpen}
            aria-label={`${request.mine ? 'Your' : `${request.requester?.name ?? 'A teammate'}’s`} request: ${endedUnmarked(request) ? 'ended with no change marked' : STATUS_WORDS[request.status]}`}
            data-testid="dashboard-request-pin"
            data-request-id={request.id}
            data-status={request.status}
          >
            <span className={cn('dashboard-point-pin-bubble', (request.status === 'done' || request.status === 'declined') && 'dashboard-point-pin-closed')}>
              {request.requester && <UserAvatar user={request.requester} size={22} />}
            </span>
            {endedUnmarked(request) ? UNMARKED_BADGE : BADGE[request.status]}
          </button>
        )
      })}

      {work.map((request) => {
        // The element being worked on is outlined until the agent says what it changed.
        const located = boxes.get(anchorKey(request.id))
        if (!placeOf(request) || !located || request.changed) return null
        const box = located.rect
        return (
          <span
            key={`working:${request.id}`}
            className="dashboard-point-changed dashboard-point-working"
            style={{ left: box.x - 8, top: box.y - 8, width: box.width + 16, height: box.height + 16 }}
            data-testid="dashboard-point-working"
          />
        )
      })}

      {work.map((request) => {
        const at = placeOf(request)
        if (!at || !request.sessionId) return null
        return (
          <AgentAtWork
            key={request.id}
            agent={agent}
            agentSlug={agentSlug}
            routeAgentSlug={routeAgentSlug}
            sessionId={request.sessionId}
            at={at}
            besidePin={request.kind === 'request'}
          />
        )
      })}

      {open && openAt && (
        <div ref={cardRef} className="dashboard-point-card-popover">
          <RequestCard
            request={open}
            agent={agent}
            routeAgentSlug={routeAgentSlug}
            canDecide={canDecide}
            onDecide={onDecide}
            onWithdraw={onWithdraw}
            busy={busy}
            error={error}
          />
        </div>
      )}
    </div>
  )
}
