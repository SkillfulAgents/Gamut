import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/** The steps the zoom buttons take. 1 is the fitted size. */
export const ZOOM_LEVELS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]
const MIN_ZOOM = ZOOM_LEVELS[0]
const MAX_ZOOM = ZOOM_LEVELS[ZOOM_LEVELS.length - 1]

/** A point of the content that stays under the same spot of the screen while the content resizes. */
interface Anchor {
  fx: number
  fy: number
  clientX: number
  clientY: number
  /** The content's width once the zoom has laid out; the anchor is done then. */
  width: number
}

export interface Zoom {
  zoom: number
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
  /** Ref for the element the zoom resizes. */
  target: (el: HTMLElement | null) => void
}

/**
 * Zoom for a preview that `scroller` scrolls. Ctrl/Cmd + wheel, and a trackpad pinch (which the browser sends
 * as one), zoom at the pointer; the buttons zoom at the middle of the view.
 */
export function useZoom(scroller: RefObject<HTMLElement | null>): Zoom {
  const [zoom, setZoom] = useState(1)
  const [target, setTarget] = useState<HTMLElement | null>(null)
  const current = useRef(1)
  const anchor = useRef<Anchor | null>(null)

  const zoomTo = useCallback((next: number, at?: { clientX: number; clientY: number }) => {
    const to = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next))
    if (to === current.current) return
    const pane = scroller.current
    const rect = target?.getBoundingClientRect()
    if (pane && rect && rect.width > 0 && rect.height > 0) {
      const view = pane.getBoundingClientRect()
      const clientX = at?.clientX ?? view.left + view.width / 2
      const clientY = at?.clientY ?? view.top + view.height / 2
      anchor.current = {
        fx: (clientX - rect.left) / rect.width,
        fy: (clientY - rect.top) / rect.height,
        clientX,
        clientY,
        width: rect.width * (to / current.current),
      }
    }
    current.current = to
    setZoom(to)
  }, [scroller, target])

  // The content lays out after the render (a PDF page draws its canvas in an effect), so scroll once it has.
  useEffect(() => {
    const pane = scroller.current
    if (!target || !pane) return
    const observer = new ResizeObserver(() => {
      const at = anchor.current
      if (!at) return
      const rect = target.getBoundingClientRect()
      pane.scrollLeft += rect.left + at.fx * rect.width - at.clientX
      pane.scrollTop += rect.top + at.fy * rect.height - at.clientY
      if (Math.abs(rect.width - at.width) < 4) anchor.current = null
    })
    observer.observe(target)
    return () => observer.disconnect()
  }, [scroller, target])

  useEffect(() => {
    const pane = scroller.current
    if (!pane) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const delta = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY
      // A pinch sends many small deltas; one wheel notch sends about 100. Capping a step keeps a notch near one level.
      zoomTo(current.current * Math.exp(-Math.max(-25, Math.min(25, delta)) / 100), e)
    }
    pane.addEventListener('wheel', onWheel, { passive: false })
    return () => pane.removeEventListener('wheel', onWheel)
  }, [scroller, zoomTo])

  return {
    zoom,
    zoomIn: () => zoomTo(ZOOM_LEVELS.find(level => level > current.current + 0.001) ?? MAX_ZOOM),
    zoomOut: () => zoomTo(ZOOM_LEVELS.findLast(level => level < current.current - 0.001) ?? MIN_ZOOM),
    fit: () => zoomTo(1),
    target: setTarget,
  }
}
