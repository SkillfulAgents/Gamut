import { useState, useRef, useMemo, useEffect } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { useCommentBox } from '../comments/use-comment-box'
import { useZoom } from './use-zoom'
import { ZoomControls } from './zoom-controls'

interface ImageRendererProps {
  url: string
  filePath: string
  agentSlug: string
}

interface Size {
  width: number
  height: number
}

export function ImageRenderer({ url, filePath, agentSlug }: ImageRendererProps) {
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [natural, setNatural] = useState<Size | null>(null)
  const [room, setRoom] = useState<Size | null>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLDivElement>(null)
  const surface = useMemo(() => ({ point: imageRef }), [])
  const { box, enabled } = useCommentBox(containerRef, surface, filePath, agentSlug)
  const zoom = useZoom(scrollerRef)

  useEffect(() => {
    setLoaded(false)
    setFailed(false)
  }, [url])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const measure = () => setRoom({ width: scroller.clientWidth - 32, height: window.innerHeight * 0.6 })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [])

  // The fitted size: within the pane's width and 60% of the window's height, never above the image's own size.
  const fitWidth = natural && room && room.width > 0
    ? Math.min(natural.width, room.width, (natural.width * room.height) / natural.height)
    : null

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-auto">
        <div ref={containerRef} className="relative flex w-max min-w-full min-h-[200px] p-4">
          {!loaded && !failed && (
            <div className="absolute inset-0 flex items-center justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          )}
          {failed ? (
            <p className="m-auto text-sm text-muted-foreground">Image preview unavailable</p>
          ) : (
            <div ref={imageRef} className="relative m-auto shrink-0">
              <img
                ref={zoom.target}
                src={url}
                alt={filePath.split('/').pop() || 'Preview'}
                className={cn('rounded-card', fitWidth === null && 'object-contain', enabled && 'cursor-crosshair')}
                style={fitWidth === null
                  ? { maxWidth: room && room.width > 0 ? room.width : undefined, maxHeight: '60vh' }
                  : { width: fitWidth * zoom.zoom }}
                onLoad={(e) => {
                  const { naturalWidth, naturalHeight } = e.currentTarget
                  if (naturalWidth > 0 && naturalHeight > 0) setNatural({ width: naturalWidth, height: naturalHeight })
                  setLoaded(true)
                }}
                onError={() => setFailed(true)}
              />
            </div>
          )}
          {!failed && box}
        </div>
      </div>
      {loaded && !failed && fitWidth !== null && (
        <div className="flex shrink-0 items-center justify-end border-t border-border/40 px-3 py-2">
          <ZoomControls zoom={zoom} />
        </div>
      )}
    </div>
  )
}
