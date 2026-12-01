import { Suspense, type RefObject } from 'react'
import { Loader2 } from 'lucide-react'
import { MarkdownRenderer } from './markdown-renderer'
import { TextRenderer } from './text-renderer'
import { CsvRenderer } from './csv-renderer'
import { ImageRenderer } from './image-renderer'
import { VideoRenderer } from './video-renderer'
import { AudioRenderer } from './audio-renderer'
import { HtmlRenderer } from './html-renderer'
import { UnsupportedRenderer } from './unsupported-renderer'
import { previewKind } from '@renderer/lib/file-types'
import { lazyWithReload } from '@renderer/lib/lazy-with-reload'

const XlsxRenderer = lazyWithReload(() => import('./xlsx-renderer').then(m => ({ default: m.XlsxRenderer })))
const PdfRenderer = lazyWithReload(() => import('./pdf-renderer').then(m => ({ default: m.PdfRenderer })))
const DocxRenderer = lazyWithReload(() => import('./docx-renderer').then(m => ({ default: m.DocxRenderer })))
const ArchiveRenderer = lazyWithReload(() => import('./archive-renderer').then(m => ({ default: m.ArchiveRenderer })))
const PptxRenderer = lazyWithReload(() => import('./pptx-renderer').then(m => ({ default: m.PptxRenderer })))

export const LAZY_FALLBACK = (
  <div className="flex items-center justify-center py-12">
    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
  </div>
)

interface FileRendererProps {
  filePath: string
  fileUrl: string
  agentSlug?: string
  downloadUrl?: string
  scrollPane?: RefObject<HTMLElement | null>
  pdfPage: number
  onPdfPageChange: (page: number) => void
}

export function FileRenderer({
  filePath,
  fileUrl,
  agentSlug = '',
  downloadUrl,
  scrollPane,
  pdfPage,
  onPdfPageChange,
}: FileRendererProps) {
  switch (previewKind(filePath)) {
    case 'markdown':
      return <MarkdownRenderer key={filePath} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />

    case 'html':
      return <HtmlRenderer url={fileUrl} />

    case 'csv':
      return <CsvRenderer key={filePath} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />

    case 'xlsx':
      return (
        <Suspense fallback={LAZY_FALLBACK}>
          <XlsxRenderer key={`${filePath}:${fileUrl}`} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />
        </Suspense>
      )

    case 'text':
      return <TextRenderer key={filePath} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />

    case 'image':
      return <ImageRenderer key={filePath} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />

    case 'pptx':
      return (
        <Suspense fallback={LAZY_FALLBACK}>
          <PptxRenderer key={`${filePath}:${fileUrl}`} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />
        </Suspense>
      )

    case 'video':
      return <VideoRenderer key={`${filePath}:${fileUrl}`} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />

    case 'audio':
      return <AudioRenderer key={`${filePath}:${fileUrl}`} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />

    case 'docx':
      return (
        <Suspense fallback={LAZY_FALLBACK}>
          <DocxRenderer
            key={`${filePath}:${fileUrl}`}
            url={fileUrl} filePath={filePath} agentSlug={agentSlug}
            scrollPane={scrollPane}
          />
        </Suspense>
      )

    case 'pdf':
      return (
        <Suspense fallback={LAZY_FALLBACK}>
          <PdfRenderer
            key={`${filePath}:${fileUrl}`}
            url={fileUrl}
            filePath={filePath}
            agentSlug={agentSlug}
            pageNumber={pdfPage}
            onPageChange={onPdfPageChange}
          />
        </Suspense>
      )

    case 'archive':
      return (
        <Suspense fallback={LAZY_FALLBACK}>
          <ArchiveRenderer key={`${filePath}:${fileUrl}`} url={fileUrl} filePath={filePath} downloadUrl={downloadUrl} />
        </Suspense>
      )

    default:
      return <UnsupportedRenderer filePath={filePath} downloadUrl={downloadUrl} />
  }
}
