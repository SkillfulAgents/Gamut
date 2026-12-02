import { useEffect, useReducer, useRef, useState } from 'react'
import { Loader2, MessageSquarePlus } from 'lucide-react'
import { XlsxViewer } from '@silurus/ooxml/xlsx'
import { MAX_OFFICE_BYTES } from '@renderer/lib/file-types'
import { downloadZip } from './zip-archive'
import { cellReference, selectedRange } from '../comments/kinds/sheet-range'
import { useCommentBox } from '../comments/use-comment-box'

export function XlsxRenderer({ url, filePath, agentSlug }: { url: string; filePath: string; agentSlug: string }) {
  const container = useRef<HTMLDivElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const pins = useRef<HTMLDivElement>(null)
  const [viewer, setViewer] = useState<XlsxViewer | null>(null)
  const [error, setError] = useState('')
  const [partialWorkbook, setPartialWorkbook] = useState(false)
  const [content, setContent] = useState('')
  const [, redraw] = useReducer(n => n + 1, 0)

  useEffect(() => {
    const host = grid.current!
    const abort = new AbortController()
    const workbook = new XlsxViewer(host, {
      mode: 'worker',
      fonts: [],
      hiddenSheetMode: 'skip',
      onViewportChange: redraw,
      onScaleChange: redraw,
      onSheetChange: () => {
        if (!workbook.selectionState) workbook.setSelection('A1')
        redraw()
      },
      onSelectionStateChange: redraw,
      // A large sheet paints before its cell values finish loading. Silurus
      // emits the context again when the selected cell's value is available.
      onSelectionContextChange: context => {
        const cell = context?.kind === 'range' ? context.cells.find(({ address }) =>
          address.row === context.selection.activeCell.row && address.col === context.selection.activeCell.col) : undefined
        setContent(cell?.formula ? `=${cell.formula}` : cell?.displayText ?? '')
      },
      onPartFailure: failure => {
        if (failure.kind === 'workbook' && !abort.signal.aborted) setPartialWorkbook(true)
      },
      onError: () => { if (!abort.signal.aborted) setError('Unable to preview this workbook.') },
    })
    async function load() {
      const bytes = await downloadZip(url, abort.signal, MAX_OFFICE_BYTES)
      if (abort.signal.aborted) return
      if (!bytes) {
        setError('This workbook exceeds the 32 MB preview limit.')
        return
      }
      await workbook.load(bytes.buffer)
      if (abort.signal.aborted) return
      setViewer(workbook)
    }
    load().catch(() => { if (!abort.signal.aborted) setError('Unable to preview this workbook.') })
    const resize = new ResizeObserver(redraw)
    // Silurus resizes its presented canvas after the containing tray has reflowed.
    resize.observe(workbook.canvasElement)
    return () => {
      abort.abort()
      resize.disconnect()
      workbook.destroy()
    }
  }, [url])

  const range = viewer && selectedRange(viewer)
  const { box, open, enabled } = useCommentBox(container,
    viewer && pins.current && !error ? { sheetRange: { viewer, host: pins.current } } : null, filePath, agentSlug)

  return (
    <div ref={container} className="relative flex h-full min-h-0 flex-col overflow-hidden" aria-label="Workbook preview">
      {viewer && partialWorkbook && !error && <p role="status" className="border-b px-3 py-2 text-xs text-muted-foreground">
        Some cell values or formatting could not be read from this workbook.
      </p>}
      {viewer && !error && <div className="flex h-9 shrink-0 items-center gap-3 border-b px-3 text-xs">
        <input key={range?.range} aria-label="Cell or range" title="Go to cell or range" defaultValue={range?.range}
          className="w-20 shrink-0 truncate rounded-icon bg-transparent px-1 font-mono focus:ring-1"
          onFocus={e => e.currentTarget.select()}
          onBlur={e => { e.currentTarget.value = range?.range ?? '' }}
          onChange={e => e.currentTarget.setCustomValidity('')}
          onKeyDown={e => {
            if (e.key === 'Escape') e.currentTarget.blur()
            if (e.key !== 'Enter') return
            try {
              viewer.setSelection(e.currentTarget.value)
              const active = viewer.selectionState?.activeCell
              if (active) void viewer.scrollToCell(cellReference(active)).catch(() => {})
              e.currentTarget.blur()
            } catch {
              e.currentTarget.setCustomValidity('Enter a cell or range, such as B5 or B5:D8.')
              e.currentTarget.reportValidity()
            }
          }} />
        <span aria-hidden className="border-l pl-3 font-serif text-sm italic text-muted-foreground">ƒx</span>
        <span className="min-w-0 flex-1 truncate" aria-label="Cell content">{content}</span>
        {enabled && <button type="button" onClick={() => open()} title="Comment on selection (C)" aria-label="Comment on selection"
          className="rounded-icon p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><MessageSquarePlus className="size-4" /></button>}
      </div>}
      <div className="relative isolate min-h-0 flex-1 overflow-hidden">
        <div ref={grid} className="absolute inset-0 z-0 bg-white text-black [color-scheme:light]" />
        <div ref={pins} className="pointer-events-none absolute inset-0 z-10" />
      </div>
      {(!viewer || error) && <div className="absolute inset-0 grid place-items-center bg-background text-sm text-muted-foreground" role="status">
        {error || <Loader2 className="size-5 animate-spin" aria-label="Loading workbook" />}
      </div>}
      {box}
    </div>
  )
}
