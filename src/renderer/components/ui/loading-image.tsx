import { useState } from 'react'
import { ImageOff } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { Skeleton } from '@renderer/components/ui/skeleton'
import type { ParsedToolResultImage } from '@renderer/lib/parse-tool-result'

/** A tool result's image. Refs load from the media endpoint the first time the
 * card is expanded — the expanded branch is what mounts this, so nothing is
 * fetched for a collapsed call, and the immutable response is cached for every
 * later expand.
 *
 * An <img> error event carries no reason: offline, a 5xx, a decode failure and
 * an actually-deleted image all arrive the same way. So the failure state says
 * only that it didn't load and offers a retry, rather than asserting the
 * transcript no longer has it. */
export function ToolResultImage({ image }: { image: ParsedToolResultImage }) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [attempt, setAttempt] = useState(0)

  if (failed) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-2 rounded-item border border-dashed border-border/70 px-3 py-2 text-xs text-muted-foreground"
      >
        <ImageOff className="h-3.5 w-3.5 shrink-0" />
        <span>Couldn&apos;t load image</span>
        <button
          type="button"
          onClick={() => {
            setFailed(false)
            setLoaded(false)
            setAttempt((n) => n + 1)
          }}
          className="underline underline-offset-2 hover:text-foreground transition-colors"
        >
          Retry
        </button>
      </div>
    )
  }

  // Cache-busting is for the fetched kind only: a query suffix on a data: URL
  // becomes part of the base64 payload and breaks an image that was fine. An
  // inline retry is just a remount, which `key` below already forces.
  const src =
    image.isRef && attempt > 0
      ? `${image.src}${image.src.includes('?') ? '&' : '?'}retry=${attempt}`
      : image.src

  // Inline images arrive with the payload and paint immediately; only a fetched
  // one has a gap worth covering.
  const pending = image.isRef && !loaded
  const sized = image.width !== undefined && image.height !== undefined

  return (
    <div
      className="relative overflow-hidden rounded-item border"
      style={
        sized
          ? // The exact box, held from first paint: the width the image will
            // actually occupy, and its own aspect ratio for the height. Without
            // this the element is a 2px sliver until the bytes land and then
            // displaces everything below it.
            { width: image.width, maxWidth: '100%', aspectRatio: `${image.width} / ${image.height}` }
          : // Nothing to go on — reserve enough that the card doesn't collapse.
            { minHeight: pending ? '8rem' : undefined }
      }
    >
      {pending && <Skeleton className="absolute inset-0 h-full w-full rounded-none" />}
      <img
        key={attempt}
        src={src}
        alt="Tool result"
        {...(sized ? { width: image.width, height: image.height } : {})}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
        className={cn(
          'block max-w-full',
          sized ? 'h-full w-full' : 'h-auto',
          // Held invisible rather than unmounted, so the browser is actually
          // fetching it while the skeleton shows.
          pending && 'opacity-0'
        )}
      />
    </div>
  )
}
