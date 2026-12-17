import type { HTMLAttributes } from 'react'
import { cn } from '@shared/lib/utils'

interface ProgressProps extends HTMLAttributes<HTMLDivElement> {
  /** Fill percentage, 0–100 (clamped). */
  percent: number
  /**
   * Color thresholds, by default on the REMAINING percent: at/below `critical`
   * → red, at/below `warning` → amber. With `on: 'used'` they apply to the
   * filled percent, at/above. Mirrors the platform web app's seat-quota bar
   * and spend meters. Omit for a plain bar (an upload bar must not read as
   * "failing" at 3%).
   */
  thresholds?: { warning: number; critical: number; on?: 'remaining' | 'used' }
  className?: string
  /** Fill color below the thresholds, or of a bar without them. */
  fillClassName?: string
}

export function Progress({ percent, thresholds, className, fillClassName, ...props }: ProgressProps) {
  const pct = Math.max(0, Math.min(100, percent))
  const base = fillClassName ?? 'bg-primary'
  const past = (mark: number) => thresholds?.on === 'used' ? pct >= mark : pct <= mark
  const color = !thresholds ? base : past(thresholds.critical) ? 'bg-red-500' : past(thresholds.warning) ? 'bg-amber-500' : base

  return (
    <div {...props} className={cn('h-1.5 w-full overflow-hidden rounded-full bg-muted', className)}>
      <div className={cn('h-full rounded-full transition-all', color)} style={{ width: `${pct}%` }} />
    </div>
  )
}
