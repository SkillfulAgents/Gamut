import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { Document, Page, pdfjs } from 'react-pdf'
import { ChevronLeft, ChevronRight, Loader2, AlertCircle } from 'lucide-react'
import { useCommentBox } from '../comments/use-comment-box'
import { useZoom } from './use-zoom'
import { ZoomControls } from './zoom-controls'

import 'react-pdf/dist/Page/AnnotationLayer.css'
import 'react-pdf/dist/Page/TextLayer.css'

try {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url,
  ).toString()
} catch {
  // Fallback for environments where URL construction fails
}

interface PdfRendererProps {
  url: string
  filePath: string
  agentSlug: string
  pageNumber: number
  onPageChange: (page: number) => void
}

export function PdfRenderer({
  url,
  filePath,
  agentSlug,
  pageNumber,
  onPageChange,
}: PdfRendererProps) {
  const [numPages, setNumPages] = useState<number | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [pageWidth, setPageWidth] = useState(400)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const zoom = useZoom(scrollerRef)

  const updateWidth = useCallback(() => {
    if (scrollerRef.current) {
      setPageWidth(scrollerRef.current.clientWidth - 32)
    }
  }, [])

  useEffect(() => {
    updateWidth()
    const observer = new ResizeObserver(updateWidth)
    if (scrollerRef.current) observer.observe(scrollerRef.current)
    return () => observer.disconnect()
  }, [updateWidth])

  const currentPage = numPages === null
    ? null
    : Math.max(1, Math.min(pageNumber, numPages))

  // The page's text has no source lines: a selection keeps its quote, anything else is the page.
  const surface = useMemo(
    () => ({ text: { blocks: containerRef }, part: currentPage === null ? undefined : { label: 'Page', value: currentPage } }),
    [currentPage],
  )
  const { box } = useCommentBox(containerRef, surface, filePath, agentSlug)

  const handleLoadSuccess = ({ numPages: loadedPages }: { numPages: number }) => {
    setNumPages(loadedPages)
    setLoadError(false)
    if (pageNumber > loadedPages) onPageChange(loadedPages)
  }

  return (
    <div data-testid="pdf-renderer" className="flex h-full min-h-0 flex-col">
      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-auto">
        <div ref={containerRef} className="relative w-max min-w-full">
          <Document
            file={url}
            onLoadSuccess={handleLoadSuccess}
            onLoadError={() => setLoadError(true)}
            loading={
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              </div>
            }
            error={
              <div className="flex items-center gap-2 p-4 text-sm text-destructive">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>Failed to load PDF</span>
              </div>
            }
          >
            {!loadError && currentPage !== null && (
              <Page
                pageNumber={currentPage}
                width={pageWidth * zoom.zoom}
                inputRef={zoom.target}
                renderTextLayer={true}
                renderAnnotationLayer={true}
                className="mx-auto w-fit"
              />
            )}
          </Document>

          {box}
        </div>
      </div>

      {!loadError && numPages !== null && currentPage !== null && (
        <div className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center border-t border-border/40 px-3 py-2">
          {numPages > 1 && (
            <div data-testid="pdf-pagination" className="col-start-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => onPageChange(Math.max(1, currentPage - 1))}
                disabled={currentPage <= 1}
                aria-label="Previous PDF page"
                className="p-1 rounded-icon hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-xs text-muted-foreground tabular-nums">
                {currentPage} / {numPages}
              </span>
              <button
                type="button"
                onClick={() => onPageChange(Math.min(numPages, currentPage + 1))}
                disabled={currentPage >= numPages}
                aria-label="Next PDF page"
                className="p-1 rounded-icon hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
          <div className="col-start-3 justify-self-end">
            <ZoomControls zoom={zoom} />
          </div>
        </div>
      )}
    </div>
  )
}
