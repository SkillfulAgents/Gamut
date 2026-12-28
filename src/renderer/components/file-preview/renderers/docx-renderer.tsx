import { Fragment, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import { DocxDocument, DocxViewer } from '@silurus/ooxml/docx'
import { MAX_OFFICE_BYTES } from '@renderer/lib/file-types'
import { downloadZip } from './zip-archive'
import { DocxRevisions } from './docx-revisions'
import { useCommentBox } from '../comments/use-comment-box'

type FileIdentity = { filePath: string; agentSlug: string }
type DocxRendererProps = FileIdentity & { url: string; scrollPane?: RefObject<HTMLElement | null> }

// Changing pages dismisses the previous page's draft while keeping its saved comments.
function PageComments({ paper, number, filePath, agentSlug }: FileIdentity & { paper: RefObject<HTMLDivElement | null>; number: number }) {
  const surface = useMemo(() => ({ docx: { paper, number }, part: { label: 'Page', value: number } }), [paper, number])
  return useCommentBox(paper, surface, filePath, agentSlug).box
}

export function DocxRenderer({ url, filePath, agentSlug, scrollPane }: DocxRendererProps) {
  const viewport = useRef<HTMLDivElement>(null)
  const paper = useRef<HTMLDivElement>(null)
  const mount = useRef<HTMLDivElement>(null)
  const viewer = useRef<ReturnType<typeof DocxViewer.fromDocument> | null>(null)
  const [page, setPage] = useState({ number: 1, count: 0 })
  const [requestedPage, setRequestedPage] = useState<string | null>(null)
  const [documentModel, setDocumentModel] = useState<DocxDocument | null>(null)
  const ready = documentModel !== null
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const container = viewport.current!
    const host = mount.current!
    const canvas = document.createElement('canvas')
    host.appendChild(canvas)
    const controller = new AbortController()
    const { signal } = controller
    let model: DocxDocument | undefined
    let previousPage: number | null = null
    const fail = () => { if (!signal.aborted) setError('Unable to preview this Word document.') }
    function onPageChange(index: number, count: number) {
      if (signal.aborted) return
      if (index !== previousPage) {
        if (previousPage !== null) scrollPane?.current?.scrollTo({ top: 0 })
        previousPage = index
        // A width fit latches the previous section's scale. Refit a wider or narrower page.
        if (container.clientWidth && Math.abs(canvas.clientWidth - container.clientWidth) > 1) {
          void viewer.current?.fitWidth().catch(fail)
        }
      }
      setPage({ number: index + 1, count })
    }
    let width = container.clientWidth
    const observer = new ResizeObserver(() => {
      if (container.clientWidth === width) return
      width = container.clientWidth
      void viewer.current?.fitWidth().catch(fail)
    })
    observer.observe(container)
    async function load() {
      const bytes = await downloadZip(url, signal, MAX_OFFICE_BYTES)
      if (signal.aborted) return
      if (!bytes) {
        setError('This Word document exceeds the 32 MB preview limit.')
        return
      }
      // Share one worker parse between the paginated viewer and the revision highlights.
      model = await DocxDocument.load(bytes.buffer, { mode: 'worker', fonts: [], showTrackedChanges: true })
      if (signal.aborted) {
        model.destroy()
        return
      }
      viewer.current = DocxViewer.fromDocument(canvas, model, {
        container,
        width: Math.max(1, container.clientWidth),
        enableTextSelection: true,
        onPageChange,
        onError: fail,
      })
      await viewer.current.goToPage(0)
      if (!signal.aborted) setDocumentModel(model)
    }
    void load().catch(fail)
    return () => {
      controller.abort()
      observer.disconnect()
      viewer.current?.destroy()
      viewer.current = null
      model?.destroy()
      host.replaceChildren()
    }
  }, [url, scrollPane])

  function navigate(number: number) {
    const doc = viewer.current
    if (!doc || number === page.number) return
    void doc.goToPage(number - 1).catch(() => {
      if (viewer.current === doc) setError('Unable to preview this Word document.')
    })
  }

  return (
    <div className="min-h-full bg-muted/40 p-3" data-testid="docx-renderer">
      {error ? <p role="alert" className="p-4 text-center text-sm text-muted-foreground">{error}</p> : (
        <div className="sticky top-0 z-10 mb-3 flex items-center justify-center gap-2 rounded-md border bg-background/95 py-1 text-sm">
          <button aria-label="Previous page" disabled={!ready || page.number <= 1} onClick={() => navigate(page.number - 1)} className="rounded p-1 hover:bg-muted disabled:opacity-35"><ChevronLeft size={16} /></button>
          {ready ? (
            <form className="flex items-center gap-1 tabular-nums" onSubmit={event => {
              event.preventDefault()
              if (requestedPage !== null) navigate(Number(requestedPage))
              setRequestedPage(null)
            }}>
              Page
              <input
                aria-label="Go to page" title="Enter a page number and press Enter"
                type="number" min={1} max={page.count} required
                value={requestedPage ?? page.number}
                onFocus={event => event.currentTarget.select()}
                onChange={event => setRequestedPage(event.currentTarget.value)}
                onBlur={() => setRequestedPage(null)}
                style={{ width: `${String(page.count).length + 2}ch` }}
                className="rounded border bg-background px-0.5 text-center [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
              />
              of {page.count}
              <output className="sr-only">Page {page.number} of {page.count}</output>
            </form>
          ) : <span>Loading document…</span>}
          <button aria-label="Next page" disabled={!ready || page.number >= page.count} onClick={() => navigate(page.number + 1)} className="rounded p-1 hover:bg-muted disabled:opacity-35"><ChevronRight size={16} /></button>
        </div>
      )}
      {!ready && !error && <Loader2 className="mx-auto my-8 size-5 animate-spin text-muted-foreground" />}
      <div ref={viewport} className="mx-auto w-full max-w-[960px]">
        <div ref={paper} data-testid="docx-page" className={`relative w-fit max-w-full bg-white leading-none shadow-sm ${ready && !error ? '' : 'invisible h-0 overflow-hidden'}`}>
          <div ref={mount} className="[&_span]:select-text" />
          {ready && !error && (
            <Fragment key={page.number}>
              {documentModel.revisions.length > 0 && <DocxRevisions model={documentModel} pageIndex={page.number - 1} />}
              <PageComments paper={paper} number={page.number} filePath={filePath} agentSlug={agentSlug} />
            </Fragment>
          )}
        </div>
      </div>
    </div>
  )
}
