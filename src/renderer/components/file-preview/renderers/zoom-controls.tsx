import { ZoomIn, ZoomOut } from 'lucide-react'
import { ZOOM_LEVELS, type Zoom } from './use-zoom'

const BUTTON_CLASS = 'p-1 rounded-icon hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed transition-colors'

/** Zoom out, the zoom in percent (click to fit), zoom in. */
export function ZoomControls({ zoom }: { zoom: Zoom }) {
  return (
    <div className="flex items-center gap-1" data-testid="zoom-controls">
      <button
        type="button"
        onClick={zoom.zoomOut}
        disabled={zoom.zoom <= ZOOM_LEVELS[0]}
        aria-label="Zoom out"
        className={BUTTON_CLASS}
      >
        <ZoomOut className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={zoom.fit}
        aria-label="Fit to view"
        title="Fit to view"
        className="min-w-[3rem] rounded-icon px-1 py-0.5 text-xs text-muted-foreground tabular-nums hover:bg-muted transition-colors"
      >
        {Math.round(zoom.zoom * 100)}%
      </button>
      <button
        type="button"
        onClick={zoom.zoomIn}
        disabled={zoom.zoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
        aria-label="Zoom in"
        className={BUTTON_CLASS}
      >
        <ZoomIn className="h-4 w-4" />
      </button>
    </div>
  )
}
