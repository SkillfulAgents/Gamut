import type { RefObject } from 'react'
import { describePoint, type Point } from './point'
import { percentIn, quoted, type AnchorKindSpec, type Part, type PointerAt } from './types'

type DocxAnchor = Point & { kind: 'docx'; part?: Part; quote?: string }
type Page = { paper: RefObject<HTMLDivElement | null>; number: number }

function pagePoint({ paper }: Page, at: PointerAt): DocxAnchor | null {
  const host = paper.current
  if (!host?.contains(at.target)) return null
  // A drag ends with a click too. Let the shared selection handler open its quote chip.
  if (at.on === 'click' && host.ownerDocument.getSelection()?.isCollapsed === false) return null
  return { kind: 'docx', ...percentIn(host.getBoundingClientRect(), at.clientX, at.clientY) }
}

export const docxKind: AnchorKindSpec<DocxAnchor, Page> = {
  fromClick: pagePoint,
  fromMouse: pagePoint,
  fromSelection({ paper }, { range, text }) {
    const host = paper.current
    if (!host?.contains(range.commonAncestorContainer)) return null
    const rect = Array.from(range.getClientRects()).find(r => r.width && r.height)
    if (!rect) return null
    return { kind: 'docx', ...percentIn(host.getBoundingClientRect(), rect.left, rect.bottom), quote: text.slice(0, 201) }
  },
  describe: anchor => anchor.quote ? quoted(anchor.quote) : `At ${describePoint(anchor)}`,
  locate: ({ paper, number }, { x, y, part }) =>
    paper.current && part?.value === number ? [{ host: paper.current, x, y }] : [],
}
