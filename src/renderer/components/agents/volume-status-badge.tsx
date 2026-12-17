import { AlertTriangle, Loader2 } from 'lucide-react'
import type { VolumeAttention, VolumeSummaryWithHealth } from '@shared/lib/types/mount'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@renderer/components/ui/tooltip'

export function VolumeStatusBadge({ health, attention }: { health: VolumeSummaryWithHealth['health']; attention?: VolumeAttention }) {
  // A missing drive keeps its detail: it can still hold work GitHub lacks, such as a recovery copy, and the detail says where.
  const alert = health === 'missing' ? { label: 'Missing', tone: 'error' as const } : health === 'ok' ? attention?.badge : undefined
  if (alert) {
    const tone = alert.tone === 'error' ? 'bg-red-500/10 text-red-700 dark:text-red-400' : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
    const badge = (
      <span className={`inline-flex items-center gap-1 text-2xs px-1.5 py-0 rounded-full ${tone}`}>
        <AlertTriangle className="h-2.5 w-2.5" />
        {alert.label}
      </span>
    )
    if (!attention?.detail) return badge
    return (
      <TooltipProvider delayDuration={200}>
        <Tooltip>
          <TooltipTrigger asChild>{badge}</TooltipTrigger>
          <TooltipContent className="max-w-xs whitespace-pre-line">{attention.detail}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
  }
  if (health === 'ok') {
    return (
      <span className="text-2xs px-1.5 py-0 rounded-full bg-green-500/10 text-green-700 dark:text-green-400">
        OK
      </span>
    )
  }
  if (health === 'preparing') {
    return (
      <span className="inline-flex items-center gap-1 text-2xs px-1.5 py-0 rounded-full bg-muted text-muted-foreground">
        <Loader2 className="h-2.5 w-2.5 animate-spin" />
        Preparing
      </span>
    )
  }
}
