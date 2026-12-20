import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Check, ChevronDown, Loader2 } from 'lucide-react'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { deriveActivityStatus } from '@renderer/components/messages/activity-orb'
import { PopoverTrigger } from '@renderer/components/ui/popover'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { useMessages } from '@renderer/hooks/use-messages'
import { compactAgo } from '@renderer/lib/last-run'
import type { DashboardLocateItem, DashboardLocated } from '@shared/lib/dashboard-inspect-schema'
import type { DashboardRequestDecision } from '@shared/lib/dashboard-work/request-schema'
import type { DashboardWorkView } from '@shared/lib/dashboard-work/schema'
import { cn } from '@shared/lib/utils/cn'
import { deriveTaskList } from '@shared/lib/utils/derive-task-list'
import { useDashboardAnchorBoxes } from '../comments/dashboard-frame'
import { AgentTag, DashboardPointCard, DashboardPointPopover, SessionLink, type PointingAgent } from './dashboard-point-card'
import { DashboardRequestPins } from './dashboard-request-pins'
import { dashboardWorkFinishedAt, type DashboardWorkDrawn } from './use-seen-dashboard-work'
import './dashboard-pointing.css'

/**
 * What the app draws over a dashboard at its elements: the agent where it is
 * working, its outline on what it changed, and the pins of change requests
 * with their cards (`dashboard-request-pins.tsx`).
 *
 * The layer is the app's own, laid over the frame, and takes no click from the
 * dashboard: only its own buttons and cards take the pointer. It cannot see
 * into the frame (in the desktop app that is another origin), so every
 * position is an anchor the page's injected script locates for it. An element
 * that is scrolled out of view, is on another of the dashboard's pages, or can
 * no longer be found is simply not drawn; a request that was opened is the
 * exception, and its card is then docked at the frame's edge.
 */

export interface DashboardPointingLayerProps {
  frameRef: RefObject<HTMLIFrameElement | null>
  /** Changes each time the frame loads a document, so anchors are located in the new one. */
  frameLoads: number
  /** The agent's canonical slug (session reads) and the slug the app's routes use (links). */
  agentSlug: string
  routeAgentSlug: string
  agent: PointingAgent | undefined
  /** Every row the dashboard has: change requests, the places comments point at, and the agent's marks. */
  work: readonly DashboardWorkView[]
  /** The person may approve and decline: the agent's Owner. */
  canDecide: boolean
  /** The local switch: this person does not want the agent drawn on the dashboard. Requests stay. */
  agentHidden: boolean
  openRequestId: string | null
  /** A request's card was opened or let go of. Letting go of one that is no longer the open one changes nothing. */
  onRequestOpenChange: (requestId: string, open: boolean) => void
  onDecide: (requestId: string, decision: DashboardRequestDecision) => void
  onWithdraw: (requestId: string) => void
  /** A decision or withdrawal is on its way. */
  busy: boolean
  /** Why the open request's own last decision or withdrawal failed. */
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
  alreadySeen?: (row: DashboardWorkView) => boolean
  /** What finished work is drawn right now. The same object while nothing about it changed. */
  onFinishedDrawn?: (drawn: DashboardWorkDrawn) => void
}

const anchorKey = (id: string) => `anchor:${id}`
const markKey = (id: string) => `mark:${id}`

/** The point of an anchor inside its located box, in the layer's own pixels (the frame's CSS pixels). */
function pointIn(located: DashboardLocated, fx: number, fy: number): { x: number; y: number } {
  return { x: located.rect.x + located.rect.width * fx, y: located.rect.y + located.rect.height * fy }
}

/**
 * The agent at the element it was asked to work on: its own avatar, the word
 * "Agent", and what the session says it is doing. The status opens the same
 * task list the session shows, with a link to the session.
 */
function AgentAtWork({ agent, agentSlug, routeAgentSlug, sessionId, at, besidePin }: {
  agent: PointingAgent | undefined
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

/** The holder that is not an outline: a done request's open card. */
const OPEN_CARD = 'open-card'

/** The outline on what the agent says it changed, with its one line on a click. */
function ChangedMark({ frameRef, boundary, agent, routeAgentSlug, row, box, leaving, open, onOpen, onHold }: {
  frameRef: RefObject<HTMLIFrameElement | null>
  boundary: HTMLElement | null
  agent: PointingAgent | undefined
  routeAgentSlug: string
  /** A row of any kind that the agent has marked a change on. */
  row: DashboardWorkView & { changed: NonNullable<DashboardWorkView['changed']> }
  box: DashboardLocated['rect']
  leaving: boolean
  /** Its card is open. Kept by the layer: this outline is not drawn while the page cannot place it, and the card must come back with it. */
  open: boolean
  onOpen: (open: boolean) => void
  onHold: (id: string, held: boolean) => void
}) {
  const [pointed, setPointed] = useState(false)
  const { changed, id } = row
  // Finished, and its card is open or the pointer is on its tag: the person is reading it.
  const held = row.status === 'done' && (open || pointed)
  useEffect(() => {
    onHold(id, held)
    return () => onHold(id, false)
  }, [id, held, onHold])
  return (
    <DashboardPointPopover frameRef={frameRef} open={open} onOpenChange={onOpen}>
      <span
        // Finished work is on its way out (use-seen-dashboard-work.ts); work still going stays.
        className={cn('dashboard-point-changed', row.status === 'done' && leaving && 'dashboard-point-leaving')}
        style={{ left: box.x - 8, top: box.y - 8, width: box.width + 16, height: box.height + 16 }}
        data-testid="dashboard-point-changed"
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            className="dashboard-point-changed-tag"
            onPointerEnter={() => setPointed(true)}
            onPointerLeave={() => setPointed(false)}
            data-testid="dashboard-point-changed-tag"
          >
            {agent && <AgentAvatar agent={agent} size={16} state="idle" still />}
            <AgentTag />
            <span>changed this · {compactAgo(new Date(changed.at))}</span>
          </button>
        </PopoverTrigger>
      </span>
      {/* Under the tag, their right edges in line. Beside the outline, not inside it: the outline fades. */}
      <DashboardPointCard
        boundary={boundary}
        side="bottom"
        align="end"
        sideOffset={6}
        aria-label={`What ${agent?.name ?? 'the agent'} changed here`}
        className="dashboard-point-card dashboard-point-changed-card"
        data-testid="dashboard-point-changed-card"
      >
        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <span className="truncate">{agent?.name ?? 'The agent'}</span>
          <AgentTag />
        </span>
        <span className="text-xs leading-snug text-foreground/90">{changed.note}</span>
        {row.kind === 'request' && row.requester?.name && (
          <span className="text-[11px] text-muted-foreground">For {row.requester.name}’s request.</span>
        )}
        {row.sessionId && <SessionLink routeAgentSlug={routeAgentSlug} sessionId={row.sessionId} />}
      </DashboardPointCard>
    </DashboardPointPopover>
  )
}

export function DashboardPointingLayer({
  frameRef, frameLoads, agentSlug, routeAgentSlug, agent, work, canDecide, agentHidden,
  openRequestId, onRequestOpenChange, onDecide, onWithdraw, busy, error, leaving = true, onHold, showing = 0, alreadySeen, onFinishedDrawn,
}: DashboardPointingLayerProps) {
  // The layer's own element: cards stay inside it (state, not a ref, so a card open from the first render gets it).
  const [layer, setLayer] = useState<HTMLDivElement | null>(null)
  // Which outlines are being read. One report for all of them: any one holds the rest too.
  const reading = useRef(new Set<string>())
  const holdMark = useCallback((id: string, held: boolean) => {
    if (held) reading.current.add(id)
    else reading.current.delete(id)
    onHold?.(reading.current.size > 0)
  }, [onHold])

  const requests = work.filter((row) => row.kind === 'request')
  const atWork = agentHidden ? [] : work.filter((row) => row.status === 'approved' && row.sessionId && row.anchor)
  // A change's outline is a notice: one this person was already shown is not drawn again,
  // even while its request stays listed for an open card.
  const marks = agentHidden ? [] : work.filter((row) => row.changed && !alreadySeen?.(row))
  // Which change's card is open. Here, not in the outline: a refresh of the frame takes the
  // outline away until the new page can place it, and the card comes back with it.
  const [openMarkId, setOpenMarkId] = useState<string | null>(null)
  // The open change is no longer one to draw (seen, gone, or the agent hidden): its card is not
  // waiting to reopen if the agent marks that row again.
  const openMarkListed = openMarkId === null || marks.some((row) => row.id === openMarkId)
  useEffect(() => {
    if (!openMarkListed) setOpenMarkId(null)
  }, [openMarkListed])

  const anchors: DashboardLocateItem[] = [
    ...work.flatMap((row) => (row.anchor && (row.kind === 'request' || atWork.includes(row))
      ? [{ key: anchorKey(row.id), selector: row.anchor.selector, fx: row.anchor.fx, fy: row.anchor.fy }]
      : [])),
    // The whole element is outlined, so where inside it the mark "is" does not matter.
    ...marks.flatMap((row) => (row.changed ? [{ key: markKey(row.id), selector: row.changed.selector, fx: 0.5, fy: 0.5 }] : [])),
  ]
  const { route, boxes } = useDashboardAnchorBoxes(frameRef, anchors, frameLoads)

  /** Where a row's anchor is now, when it is on this page of the dashboard and in view. */
  const placeOf = (row: DashboardWorkView): { x: number; y: number } | null => {
    const located = boxes.get(anchorKey(row.id))
    if (!row.anchor || !located?.inView || row.anchor.route !== route) return null
    return pointIn(located, row.anchor.fx, row.anchor.fy)
  }

  // An open request's card is always on screen, beside its pin or docked: while
  // it is a done request's, the person is reading finished work.
  const readingDoneCard = requests.some((request) => request.id === openRequestId && request.status === 'done')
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
    ...marks.filter((row) => {
      const located = boxes.get(markKey(row.id))
      return row.status === 'done' && !!located && onScreen(located.rect)
    }),
    ...requests.filter((request) => request.status === 'done' && !!placeOf(request)),
  ]
  const drawnThrough = Math.max(0, ...finishedOnScreen.map(dashboardWorkFinishedAt))
  const drawnKey = [...new Set(finishedOnScreen.map((row) => row.id))].sort().join(' ')
  useEffect(() => {
    onFinishedDrawn?.({ through: drawnThrough, key: drawnKey })
  }, [drawnThrough, drawnKey, onFinishedDrawn])

  // The few seconds started (again): every fade in progress starts over with them, on the
  // elements as they are, so nothing is redrawn and an open card stays open.
  useLayoutEffect(() => {
    for (const element of layer?.querySelectorAll('.dashboard-point-leaving') ?? []) {
      // Not in every environment that renders this (a test's DOM has no animations).
      for (const animation of element.getAnimations?.() ?? []) animation.currentTime = 0
    }
  }, [showing, layer])

  return (
    <div ref={setLayer} className="dashboard-point-layer" data-testid="dashboard-pointing-layer">
      {marks.map((row) => {
        const located = boxes.get(markKey(row.id))
        if (!located || !row.changed) return null
        return (
          <ChangedMark
            key={row.id}
            frameRef={frameRef}
            boundary={layer}
            agent={agent}
            routeAgentSlug={routeAgentSlug}
            row={{ ...row, changed: row.changed }}
            box={located.rect}
            leaving={leaving}
            open={openMarkId === row.id}
            // Letting go names the change: a press on another change's tag opens that one and
            // closes this one, and the two are not told in a fixed order.
            onOpen={(open) => setOpenMarkId((current) => (open ? row.id : current === row.id ? null : current))}
            onHold={holdMark}
          />
        )
      })}

      <DashboardRequestPins
        frameRef={frameRef}
        boundary={layer}
        requests={requests}
        placeOf={placeOf}
        route={route}
        agent={agent}
        routeAgentSlug={routeAgentSlug}
        canDecide={canDecide}
        openRequestId={openRequestId}
        onRequestOpenChange={onRequestOpenChange}
        onDecide={onDecide}
        onWithdraw={onWithdraw}
        busy={busy}
        error={error}
        leaving={leaving}
      />

      {atWork.map((row) => {
        // The element being worked on is outlined until the agent says what it changed.
        const located = boxes.get(anchorKey(row.id))
        if (!placeOf(row) || !located || row.changed) return null
        const box = located.rect
        return (
          <span
            key={`working:${row.id}`}
            className="dashboard-point-changed dashboard-point-working"
            style={{ left: box.x - 8, top: box.y - 8, width: box.width + 16, height: box.height + 16 }}
            data-testid="dashboard-point-working"
          />
        )
      })}

      {atWork.map((row) => {
        const at = placeOf(row)
        if (!at || !row.sessionId) return null
        return (
          <AgentAtWork
            key={row.id}
            agent={agent}
            agentSlug={agentSlug}
            routeAgentSlug={routeAgentSlug}
            sessionId={row.sessionId}
            at={at}
            besidePin={row.kind === 'request'}
          />
        )
      })}
    </div>
  )
}
