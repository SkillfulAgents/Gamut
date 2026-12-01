import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import { DocxViewer } from '@silurus/ooxml/docx'
import { MAX_OFFICE_BYTES } from '@renderer/lib/file-types'
import { downloadZip } from './zip-archive'
import { useCommentBox } from '../comments/use-comment-box'

type FileIdentity = { filePath: string; agentSlug: string }

// Changing pages dismisses the previous page's draft while keeping its saved comments.
function PageComments({ paper, number, filePath, agentSlug }: FileIdentity & { paper: RefObject<HTMLDivElement | null>; number: number }) {
  const surface = useMemo(() => ({ docx: { paper, number }, part: { label: 'Page', value: number } }), [paper, number])
  return useCommentBox(paper, surface, filePath, agentSlug).box
}

export function DocxRenderer({ url, filePath, agentSlug }: FileIdentity & { url: string }) {
  const viewport = useRef<HTMLDivElement>(null)
  const paper = useRef<HTMLDivElement>(null)
  const mount = useRef<HTMLDivElement>(null)
  const viewer = useRef<DocxViewer | null>(null)
  const [page, setPage] = useState({ number: 1, count: 0 })
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const container = viewport.current!
    const host = mount.current!
    const canvas = document.createElement('canvas')
    host.appendChild(canvas)
    let active = true
    const fail = () => { if (active) setError('Unable to preview this Word document.') }
    const doc = new DocxViewer(canvas, {
      mode: 'worker',
      container,
      width: Math.max(1, container.clientWidth),
      fonts: [],
      enableTextSelection: true,
      onPageChange: (index, count) => { if (active) setPage({ number: index + 1, count }) },
      onError: fail,
    })
    viewer.current = doc
    const controller = new AbortController()
    let width = container.clientWidth
    const observer = new ResizeObserver(() => {
      if (container.clientWidth === width) return
      width = container.clientWidth
      void doc.fitWidth().catch(fail)
    })
    observer.observe(container)
    async function load() {
      const bytes = await downloadZip(url, controller.signal, MAX_OFFICE_BYTES)
      if (!active) return
      if (!bytes) {
        setError('This Word document exceeds the 32 MB preview limit.')
        return
      }
      await doc.load(bytes.buffer)
      if (!active) return
      await doc.fitWidth()
      if (active) setReady(true)
    }
    void load().catch(fail)
    return () => {
      active = false
      controller.abort()
      observer.disconnect()
      viewer.current = null
      doc.destroy()
      host.replaceChildren()
    }
  }, [url])

  function navigate(index: number) {
    void viewer.current?.goToPage(index).catch(() => setError('Unable to preview this Word document.'))
  }

  return (
    <div className="min-h-full bg-muted/40 p-3" data-testid="docx-renderer">
      {error ? <p role="alert" className="p-4 text-center text-sm text-muted-foreground">{error}</p> : (
        <div className="sticky top-0 z-10 mb-3 flex items-center justify-center gap-2 rounded-md border bg-background/95 py-1 text-sm">
          <button aria-label="Previous page" disabled={!ready || page.number <= 1} onClick={() => navigate(page.number - 2)} className="rounded p-1 hover:bg-muted disabled:opacity-35"><ChevronLeft size={16} /></button>
          <span aria-live="polite" className="tabular-nums">{ready ? `Page ${page.number} of ${page.count}` : 'Loading document…'}</span>
          <button aria-label="Next page" disabled={!ready || page.number >= page.count} onClick={() => navigate(page.number)} className="rounded p-1 hover:bg-muted disabled:opacity-35"><ChevronRight size={16} /></button>
        </div>
      )}
      {!ready && !error && <Loader2 className="mx-auto my-8 size-5 animate-spin text-muted-foreground" />}
      <div ref={viewport} className="mx-auto w-full max-w-[960px]">
        <div ref={paper} data-testid="docx-page" className={`relative w-fit max-w-full bg-white leading-none shadow-sm ${ready && !error ? '' : 'invisible h-0 overflow-hidden'}`}>
          <div ref={mount} className="[&_span]:select-text" />
          {ready && !error && <PageComments key={page.number} paper={paper} number={page.number} filePath={filePath} agentSlug={agentSlug} />}
        </div>
      </div>
    </div>
  )
}
