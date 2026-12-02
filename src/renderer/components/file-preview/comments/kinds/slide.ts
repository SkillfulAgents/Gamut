import type { RefObject } from 'react'
import { describePoint, type Point } from './point'
import { percentIn, quoted, type AnchorKindSpec, type Part, type PointerAt } from './types'

type SlideAnchor = Point & { kind: 'slide'; shapeId?: string; name?: string; quote?: string; part?: Part }
interface SlideSurface {
  host: RefObject<HTMLElement | null>
  number: number
}

export function slideAtPointer({ host }: SlideSurface, at: PointerAt): SlideAnchor | null {
  if (!host.current?.contains(at.target)) return null
  const run = at.target.closest<HTMLElement>('[data-shape-id]')
  return {
    kind: 'slide', ...percentIn(host.current.getBoundingClientRect(), at.clientX, at.clientY),
    ...(run && { shapeId: run.dataset.shapeId, quote: run.textContent ?? undefined }),
  }
}

export const slideKind: AnchorKindSpec<SlideAnchor, SlideSurface> = {
  fromMouse: slideAtPointer,
  fromClick: slideAtPointer,
  fromSelection: ({ host }, { range, text }) => {
    if (!host.current?.contains(range.commonAncestorContainer)) return null
    const shapeAt = (node: Node) =>
      (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-shape-id]')?.dataset.shapeId
    const firstShape = shapeAt(range.startContainer)
    const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
    return {
      kind: 'slide', ...percentIn(host.current.getBoundingClientRect(), rect.left, rect.top + rect.height / 2),
      shapeId: firstShape === shapeAt(range.endContainer) ? firstShape : undefined, quote: text,
    }
  },
  describe: ({ name, shapeId, quote, x, y }) => [
    name, shapeId && `shape ${shapeId}`, quote && quoted(quote), describePoint({ x, y }),
  ].filter(Boolean).join(' · '),
  locate: ({ host, number }, { part, x, y }) =>
    host.current && part?.value === number ? [{ host: host.current, x, y }] : [],
}
