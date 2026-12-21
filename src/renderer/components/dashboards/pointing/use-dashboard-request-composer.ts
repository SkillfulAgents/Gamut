import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { DashboardAnchor } from '@shared/lib/dashboard-work/schema'
import type { CommentPin } from '../comments/dashboard-comment-message'
import { DASHBOARD_COMMENT_OVERLAY_CLOSE_MS } from '../comments/dashboard-comment-overlay'
import { inspectDashboard } from '../comments/dashboard-frame'
import { anchorAt } from './anchor'

type DashboardRequestComposerState =
  | { phase: 'closed' }
  | {
      phase: 'open'
      pin: CommentPin | null
      /** The element under the pin: where the request will be kept, and its box to outline. Null: nothing the page can name is there. */
      target: { anchor: DashboardAnchor; rect: { x: number; y: number; width: number; height: number } } | null
      sending: boolean
      error: string | null
      /** Playing its way out. */
      closing: boolean
    }

interface DashboardRequestComposerOptions {
  frameRef: RefObject<HTMLIFrameElement | null>
  /** Store the request. Rejects with the reason when it could not be stored. */
  raise: (request: { anchor: DashboardAnchor; body: string }) => Promise<unknown>
  /** The request is stored and waiting. */
  onRaised: () => void
}

const NOTHING_NAMED_HERE = 'Nothing the dashboard can name is at that spot. Click the part you want changed.'

/**
 * A request for a change, from pointing at an element to the stored request:
 * the gesture is comment mode's (the same overlay), for a person who cannot
 * instruct the agent. Unlike a comment it takes no screenshot and reaches no
 * agent: it asks the page which element is under the pin, because a request is
 * kept at an element, and stores the person's words to wait for the Owner.
 *
 * How it opens, closes and sends is `useDashboardComment`'s, written again
 * here on purpose (the latest-state ref, the run counter, the close timer):
 * the two differ in every step between open and sent, a comment captures the
 * frame and starts a session where a request names an element and stores a
 * row, and one hook with both would branch at each of them. Only the
 * overlay's exit time is shared.
 */
export function useDashboardRequestComposer({ frameRef, raise, onRaised }: DashboardRequestComposerOptions) {
  const [state, setState] = useState<DashboardRequestComposerState>({ phase: 'closed' })
  const latest = useRef(state)
  useEffect(() => { latest.current = state })
  // A newer pin or a close turns an answer still on its way into a no-op.
  const run = useRef(0)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
  }, [])

  const open = useCallback(() => {
    if (latest.current.phase !== 'closed') return
    run.current++
    setState({ phase: 'open', pin: null, target: null, sending: false, error: null, closing: false })
  }, [])

  const close = useCallback(() => {
    run.current++
    if (latest.current.phase !== 'open') return
    setState({ ...latest.current, closing: true })
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      setState((current) => (current.phase === 'open' && current.closing ? { phase: 'closed' } : current))
    }, DASHBOARD_COMMENT_OVERLAY_CLOSE_MS)
  }, [])

  /** Move the pin, and ask the page what is under it now. */
  const setPin = useCallback(async (pin: CommentPin) => {
    const current = latest.current
    if (current.phase !== 'open' || current.sending) return
    const mine = ++run.current
    setState({ ...current, pin, target: null, error: null })
    const frame = frameRef.current
    const rect = frame?.getBoundingClientRect()
    const point = { x: (pin.x / 100) * (rect?.width ?? 0), y: (pin.y / 100) * (rect?.height ?? 0) }
    const snapshot = await inspectDashboard(frame, point)
    if (mine !== run.current) return
    const anchor = anchorAt(snapshot, point)
    const target = anchor && snapshot?.element ? { anchor, rect: snapshot.element.rect } : null
    // The page answered and nothing there can be named: said at the click, before
    // the person writes a request for a spot that cannot take one. A page that
    // did not answer says nothing yet; sending says it.
    setState((now) => (now.phase === 'open' ? { ...now, target, error: snapshot && !target ? NOTHING_NAMED_HERE : null } : now))
  }, [frameRef])

  const send = useCallback(async (body: string) => {
    const current = latest.current
    if (current.phase !== 'open' || current.sending || current.closing) return
    if (!current.target) {
      setState({ ...current, error: current.pin ? NOTHING_NAMED_HERE : 'Click the part of the dashboard you want changed first.' })
      return
    }
    const mine = run.current
    setState({ ...current, sending: true, error: null })
    try {
      await raise({ anchor: current.target.anchor, body })
      onRaised()
      if (mine === run.current) close()
    } catch (error) {
      if (mine !== run.current) return
      setState((now) => (now.phase === 'open'
        ? { ...now, sending: false, error: error instanceof Error ? error.message : 'Failed to send the request' }
        : now))
    }
  }, [raise, onRaised, close])

  return { state, open, close, setPin, send }
}
