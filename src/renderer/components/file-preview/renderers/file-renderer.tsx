import { Suspense, useEffect, type ReactNode, type RefObject } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { useFilePreview, type FileTab } from '@renderer/context/file-preview-context'
import { parseUserTags } from '@shared/lib/utils/mentions'
import { MarkdownRenderer } from './markdown-renderer'
import { TextRenderer } from './text-renderer'
import { CsvRenderer } from './csv-renderer'
import { ImageRenderer } from './image-renderer'
import { VideoRenderer } from './video-renderer'
import { AudioRenderer } from './audio-renderer'
import { HtmlRenderer } from './html-renderer'
import { UnsupportedRenderer } from './unsupported-renderer'
import { fileLoadErrorText, fileLoadErrorTone, useFileContent, type FileContent } from './use-file-content'
import { previewKind } from '@renderer/lib/file-types'
import { lazyWithReload } from '@renderer/lib/lazy-with-reload'

const MarkdownEditor = lazyWithReload(() => import('./markdown-editor'))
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

export function FileLoadError({ error, fallback }: { error: unknown, fallback?: string }) {
  return (
    <div className={`flex items-center gap-2 p-4 text-sm ${fileLoadErrorTone(error)}`}>
      <AlertCircle className="h-4 w-4 shrink-0" />
      <span>{fileLoadErrorText(error, fallback)}</span>
    </div>
  )
}

/** Text previews share one load: the spinner and the load error show here, and a renderer draws the loaded text. */
function LoadedText({ url, filePath, agentSlug, children }: {
  url: string
  filePath: string
  agentSlug: string
  children: (data: FileContent, isPlaceholderData: boolean, draft?: FileTab['draft']) => ReactNode
}) {
  const { data, isPlaceholderData, error } = useFileContent(url)
  const { editsFor, recordShownText, openTabs } = useFilePreview()
  const tab = openTabs?.find(t => t.kind === 'file' && t.filePath === filePath && t.agentSlug === agentSlug)
  const draft = tab?.kind === 'file' ? tab.draft : undefined
  // A file that fails to load after showing text (deleted, say) reads as emptied, which hides its highlight.
  const emptied = !draft?.dirty && error !== null && editsFor(filePath, agentSlug) !== undefined
  useEffect(() => {
    if (emptied) recordShownText(filePath, agentSlug, '')
  }, [emptied, filePath, agentSlug, recordShownText])
  if (draft?.dirty) {
    return children({ text: draft.text, etag: draft.etag, editable: true, truncated: false }, false, draft)
  }
  if (error) return <FileLoadError error={error} />
  if (!data) return LAZY_FALLBACK
  return children(data, isPlaceholderData, draft?.etag === data.etag ? draft : undefined)
}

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
      return (
        <LoadedText key={filePath} url={fileUrl} filePath={filePath} agentSlug={agentSlug}>
          {(data, isPlaceholderData, draft) => {
            const props = { data, isPlaceholderData, filePath, agentSlug }
            const reader = <MarkdownRenderer {...props} />
            if (!agentSlug || isPlaceholderData || !data.editable || !data.etag || data.truncated
              || data.text.includes('\uFFFD') || parseUserTags(data.text).mentions.length) return reader
            return (
              <Suspense fallback={reader}>
                <MarkdownEditor key={`${fileUrl}:${draft?.initialTag ?? data.etag}`}
                  {...props} url={fileUrl} etag={data.etag} existing={draft} />
              </Suspense>
            )
          }}
        </LoadedText>
      )

    case 'html':
      return <HtmlRenderer url={fileUrl} />

    case 'csv':
      return (
        <LoadedText key={filePath} url={fileUrl} filePath={filePath} agentSlug={agentSlug}>
          {data => <CsvRenderer data={data} filePath={filePath} agentSlug={agentSlug} />}
        </LoadedText>
      )

    case 'xlsx':
      return (
        <Suspense fallback={LAZY_FALLBACK}>
          <XlsxRenderer key={`${filePath}:${fileUrl}`} url={fileUrl} filePath={filePath} agentSlug={agentSlug} />
        </Suspense>
      )

    case 'text':
      return (
        <LoadedText key={filePath} url={fileUrl} filePath={filePath} agentSlug={agentSlug}>
          {data => <TextRenderer data={data} filePath={filePath} agentSlug={agentSlug} />}
        </LoadedText>
      )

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
