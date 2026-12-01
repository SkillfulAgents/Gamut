import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { buildPptxTextLayer, PptxPresentation, type PptxTextRunInfo } from '@silurus/ooxml/pptx'
import { MAX_OFFICE_BYTES } from '@renderer/lib/file-types'
import { downloadZip } from './zip-archive'
import { useCommentBox } from '../comments/use-comment-box'
import { percentIn } from '../comments/kinds/types'
import type { SlideHit } from '../comments/kinds/slide'

interface FileProps { filePath: string; agentSlug: string }

function Slide({ deck, index, filePath, agentSlug }: FileProps & { deck: PptxPresentation; index: number }) {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const layer = useRef<HTMLDivElement>(null)
  const hit = useRef<SlideHit | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const number = index + 1
  const surface = { slide: { host, number, hit }, part: { label: 'Slide', value: number } }
  const { box, clickAt, enabled } = useCommentBox(host, status === 'ready' ? surface : null, filePath, agentSlug)

  useEffect(() => {
    const el = host.current!
    let generation = 0
    let lastWidth = 0
    // Coalesce drag-resizes. The previous canvas scales with its frame until the crisp replacement is ready.
    let timer: ReturnType<typeof setTimeout>
    async function paint(width: number) {
      const request = ++generation
      const runs: PptxTextRunInfo[] = []
      try {
        const bitmap = await deck.renderSlideToBitmap(index, {
          width, dpr: Math.min(window.devicePixelRatio, 2), onTextRun: run => runs.push(run),
        })
        try {
          if (request !== generation) return
          const target = canvas.current!
          target.width = bitmap.width
          target.height = bitmap.height
          target.getContext('2d')!.drawImage(bitmap, 0, 0)
          buildPptxTextLayer(layer.current!, runs, width, width * deck.slideHeight / deck.slideWidth, undefined, index)
          setStatus('ready')
        } finally { bitmap.close() }
      } catch {
        if (request === generation) setStatus('error')
      }
    }
    const resize = new ResizeObserver(() => {
      const width = el.clientWidth
      if (!width || width === lastWidth) return
      lastWidth = width
      clearTimeout(timer)
      timer = setTimeout(() => void paint(width), 75)
    })
    resize.observe(el)
    return () => { generation++; clearTimeout(timer); resize.disconnect() }
  }, [deck, index])

  useEffect(() => {
    if (!enabled) return
    const el = host.current!
    let generation = 0
    async function onClick(event: MouseEvent) {
      const target = event.target
      if (!(target instanceof Element) || target.closest('[data-comment-overlay], [data-comment-marker]')) return
      event.stopPropagation()
      const request = ++generation
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed && el.contains(selection.anchorNode)) return
      const { clientX, clientY } = event
      const point = percentIn(el.getBoundingClientRect(), clientX, clientY)
      const object = await deck.getElementContextAt(index, {
        x: point.x / 100 * deck.slideWidth, y: point.y / 100 * deck.slideHeight,
      }, { maxTextCharacters: 200 }).catch(() => null)
      if (request !== generation) return
      // A pending hit belongs to the original point even if a resize has replaced its text layer.
      hit.current = point
      if (object) {
        const fallback = object.shapeId ? object.elementType : `${object.elementType} ${object.elementIndex + 1}`
        hit.current = { ...point, shapeId: object.shapeId, name: object.name && object.name !== object.text ? object.name : fallback, quote: object.text }
      }
      clickAt({ on: 'click', target: el.contains(target) ? target : el, clientX, clientY })
      hit.current = null
    }
    el.addEventListener('click', onClick)
    return () => { generation++; el.removeEventListener('click', onClick) }
  }, [enabled, deck, index, clickAt])

  return (
    <div ref={host} data-testid="pptx-slide" className="relative mx-auto w-full bg-white shadow-sm" style={{
      aspectRatio: deck.slideWidth / deck.slideHeight,
      maxWidth: `max(10rem, calc((100dvh - 13rem) * ${deck.slideWidth / deck.slideHeight}))`,
    }}>
      <canvas ref={canvas} aria-label={`Slide ${number}`} className="absolute inset-0 h-full w-full" />
      <div ref={layer} className="absolute inset-0 overflow-hidden select-text [&_*]:select-text" />
      {status !== 'ready' && <p role="status" className="absolute inset-0 grid place-content-center bg-muted text-sm text-muted-foreground">
        {status === 'error' ? 'Slide preview unavailable' : 'Loading slide…'}
      </p>}
      {box}
    </div>
  )
}

export function PptxRenderer({ url, filePath, agentSlug }: FileProps & { url: string }) {
  const [deck, setDeck] = useState<PptxPresentation | null>(null)
  const [error, setError] = useState('')
  const [index, setIndex] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let presentation: PptxPresentation | undefined
    async function load() {
      const bytes = await downloadZip(url, controller.signal, MAX_OFFICE_BYTES)
      if (controller.signal.aborted) return
      if (!bytes) {
        setError('Presentations over 32 MiB are too large to preview')
        return
      }
      presentation = await PptxPresentation.load(bytes.buffer, { mode: 'worker', fonts: [] })
      if (controller.signal.aborted) presentation.destroy()
      else if (presentation.slideCount > 0) setDeck(presentation)
      else setError('PowerPoint preview unavailable')
    }
    load().catch(() => { if (!controller.signal.aborted) setError('PowerPoint preview unavailable') })
    return () => { controller.abort(); presentation?.destroy() }
  }, [url])

  if (!deck) return <p role="status" className="p-6 text-center text-sm text-muted-foreground">
    {error || 'Loading presentation…'}
  </p>
  const navigationClass = 'rounded-icon p-1.5 hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed'
  return (
    <div aria-label="PowerPoint preview" className="bg-muted/30 p-3">
      <Slide key={index} deck={deck} index={index} filePath={filePath} agentSlug={agentSlug} />
      <div className="flex items-center justify-center gap-3 pt-3">
        <button type="button" aria-label="Previous slide" className={navigationClass} disabled={index === 0} onClick={() => setIndex(index - 1)}>
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span aria-live="polite" className="text-xs tabular-nums text-muted-foreground">Slide {index + 1} of {deck.slideCount}</span>
        <button type="button" aria-label="Next slide" className={navigationClass} disabled={index + 1 === deck.slideCount} onClick={() => setIndex(index + 1)}>
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}
