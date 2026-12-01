import { cellKind } from './cell'
import { docxKind } from './docx'
import { pointKind } from './point'
import { sheetRangeKind } from './sheet-range'
import { textKind } from './text'
import { timeKind } from './time'
import { slideKind } from './slide'
import type { AnchorKindSpec, Part, PointerAt } from './types'

/** Default: a comment on the whole file, or on the whole part when the viewer shows one. */
const fileKind: AnchorKindSpec<{ kind: 'file'; part?: Part }, object> = {
  defaultSurface: {},
  fromElsewhere: () => ({ kind: 'file' }),
  describe: ({ part }) => (part ? '' : 'Whole file'),
}

/**
 * One spec per kind of anchor. Key order is resolution order: the first kind that
 * resolves wins, and `file` ends every walk. A new kind is its spec file plus a row.
 */
export const ANCHOR_KINDS = {
  cell: cellKind,
  sheetRange: sheetRangeKind,
  text: textKind,
  docx: docxKind,
  time: timeKind,
  slide: slideKind,
  point: pointKind,
  file: fileKind,
}

type Specs = typeof ANCHOR_KINDS
export type AnchorKind = keyof Specs
export type AnchorOf<K extends AnchorKind> = Parameters<Specs[K]['describe']>[0]
export type SurfaceOf<K extends AnchorKind> = Specs[K] extends AnchorKindSpec<AnchorOf<K>, infer S> ? S : never

/** Where a comment points in its file, and on which part of it. */
export type CommentAnchor = AnchorOf<AnchorKind> & { part?: Part }

/**
 * What a viewer offers to comment on: each kind's piece, under the kind's name, and the part it shows. `null` turns off
 * a kind that is on by default, as `file: null` does for a viewer that shows only part of its file.
 */
export type CommentSurface = { [K in AnchorKind]?: SurfaceOf<K> | null } & {
  part?: Part
  /** Canvas viewers supply the anchor once their worker identifies the clicked object. */
  resolveClick?: (at: PointerAt) => Promise<CommentAnchor | null>
}

export type { CellRef } from './cell'
