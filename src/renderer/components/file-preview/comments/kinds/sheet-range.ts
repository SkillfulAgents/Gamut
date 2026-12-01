import type { CellAddress, XlsxSelectionArea, XlsxViewer } from '@silurus/ooxml/xlsx'
import type { AnchorKindSpec, PointerAt } from './types'

interface SheetRange {
  kind: 'sheetRange'
  sheet: string
  range: string
  pin: CellAddress
}

interface SheetSurface {
  viewer: XlsxViewer
  host: HTMLElement
}

function columnName(col: number): string {
  let name = ''
  for (; col > 0; col = Math.floor((col - 1) / 26)) name = String.fromCharCode(65 + (col - 1) % 26) + name
  return name
}

export function cellReference({ row, col }: CellAddress) {
  return columnName(col) + row
}

function areaName(area: XlsxSelectionArea) {
  if (area.kind === 'sheet') return 'Whole sheet'
  if (area.kind === 'rows') return `${area.firstRow}:${area.lastRow}`
  if (area.kind === 'columns') return `${columnName(area.firstColumn)}:${columnName(area.lastColumn)}`
  const start = cellReference({ row: area.top, col: area.left })
  const end = cellReference({ row: area.bottom, col: area.right })
  return start === end ? start : `${start}:${end}`
}

export function selectedRange(viewer: XlsxViewer): SheetRange | null {
  const sheet = viewer.sheetNames[viewer.sheetIndex]
  const selected = viewer.selectionState
  return sheet && selected ? { kind: 'sheetRange', sheet, range: selected.areas.map(areaName).join(', '), pin: selected.activeCell } : null
}

function underPointer({ viewer }: SheetSurface, at: PointerAt): SheetRange | null {
  const bounds = viewer.canvasElement.getBoundingClientRect()
  if (at.clientX < bounds.left || at.clientX >= bounds.right || at.clientY < bounds.top || at.clientY >= bounds.bottom) return null
  const pin = viewer.getCellAt(at.clientX, at.clientY)
  const sheet = viewer.sheetNames[viewer.sheetIndex]
  if (!sheet || !pin) return null
  const inSelection = viewer.selectionState?.areas.some(area => {
    if (area.kind === 'sheet') return true
    if (area.kind === 'rows') return area.firstRow <= pin.row && pin.row <= area.lastRow
    if (area.kind === 'columns') return area.firstColumn <= pin.col && pin.col <= area.lastColumn
    return area.top <= pin.row && pin.row <= area.bottom && area.left <= pin.col && pin.col <= area.right
  })
  return inSelection ? selectedRange(viewer) : { kind: 'sheetRange', sheet, range: cellReference(pin), pin }
}

export const sheetRangeKind: AnchorKindSpec<SheetRange, SheetSurface> = {
  fromElsewhere: ({ viewer }) => selectedRange(viewer),
  fromMouse: underPointer,
  // A normal click selects cells. While composing, it moves the comment.
  fromClick: (surface, at, open) => open ? underPointer(surface, at) : null,
  describe: ({ sheet, range }) => `Sheet ${sheet}: ${range}`,
  locate: ({ viewer, host }, { sheet, pin }) => {
    if (viewer.sheetNames[viewer.sheetIndex] !== sheet) return []
    const rect = viewer.getCellViewportRect(pin)
    if (!rect || rect.width <= 0 || rect.height <= 0) return []
    const canvas = viewer.canvasElement.getBoundingClientRect()
    const x = canvas.left + rect.x + rect.width - Math.min(3, rect.width / 2)
    const y = canvas.top + rect.y + Math.min(3, rect.height / 2)
    if (x < canvas.left || x >= canvas.right || y < canvas.top || y >= canvas.bottom) return []
    // A scrolled-away cell can geometrically overlap a frozen pane or header.
    const hit = viewer.getCellAt(x, y)
    if (hit?.row !== pin.row || hit.col !== pin.col) return []
    const bounds = host.getBoundingClientRect()
    return [{ host, x: 100 * (x - bounds.left) / bounds.width, y: 100 * (y - bounds.top) / bounds.height }]
  },
}
