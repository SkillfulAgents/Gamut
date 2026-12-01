import type { CellAddress, XlsxSelectionArea, XlsxViewer } from '@silurus/ooxml/xlsx'
import type { AnchorKindSpec, PointerAt } from './types'

interface SheetRange {
  kind: 'sheetRange'
  sheet: string
  range: string
  pin: CellAddress
}

interface SheetSurface {
  viewer: Pick<XlsxViewer, 'sheetNames' | 'sheetIndex' | 'selectionState' | 'canvasElement' | 'getCellAt' | 'getCellViewportRect'>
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

export function selectedRange(viewer: SheetSurface['viewer']): SheetRange | null {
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
    const left = Math.max(canvas.left, canvas.left + rect.x)
    const top = Math.max(canvas.top, canvas.top + rect.y)
    const right = Math.min(canvas.right, canvas.left + rect.x + rect.width)
    const bottom = Math.min(canvas.bottom, canvas.top + rect.y + rect.height)
    if (right <= left || bottom <= top) return []
    const insetX = Math.min(10, (right - left) / 2)
    const insetY = Math.min(10, (bottom - top) / 2)
    const bounds = host.getBoundingClientRect()
    // A frozen pane may cover one corner of a partially visible cell.
    for (const y of [top + insetY, bottom - insetY]) {
      for (const x of [right - insetX, left + insetX]) {
        const hit = viewer.getCellAt(x, y)
        if (hit?.row === pin.row && hit.col === pin.col) {
          return [{ host, x: 100 * (x - bounds.left) / bounds.width, y: 100 * (y - bounds.top) / bounds.height }]
        }
      }
    }
    return []
  },
}
