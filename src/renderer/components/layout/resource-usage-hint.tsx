import { DonutChart } from '@renderer/components/ui/donut-chart'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useRequiredTray } from '@renderer/context/session-tray-context'
import { useUser } from '@renderer/context/user-context'
import { useAgent } from '@renderer/hooks/use-agents'
import { usagePercent, useResourceUsage } from '@renderer/hooks/use-resource-usage'
import { MEMORY_CRITICAL_PERCENT, MEMORY_WARNING_PERCENT } from '@shared/lib/container/health-monitor'
import { cn } from '@shared/lib/utils/cn'

/** The labels turn yellow and red at the same thresholds as the ring. */
export function memoryToneClass(percent: number): string | undefined {
  if (percent >= MEMORY_CRITICAL_PERCENT) return 'text-destructive'
  if (percent >= MEMORY_WARNING_PERCENT) return 'text-yellow-600 dark:text-yellow-400'
  return undefined
}

/**
 * "Resource Usage" and a ring of the agent's memory, next to Context Usage.
 * Shown while the agent runs, to those who may use it. Opens the Resources tab.
 */
export function ResourceUsageHint({ agentSlug }: { agentSlug: string }) {
  const tray = useRequiredTray()
  const { canUseAgent } = useUser()
  const { data: agent } = useAgent(agentSlug)
  const enabled = canUseAgent(agentSlug) && agent?.status === 'running'
  const { data: usage } = useResourceUsage(agentSlug, enabled)
  if (!enabled || !usage) return null

  const percent = usagePercent(usage)
  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={`Open Resource Usage, ${percent}% of memory used`}
            onClick={() => tray.openUtility('resources')}
            data-testid="resource-usage-hint"
            className={cn(
              'relative z-10 flex items-center gap-1.5 whitespace-nowrap rounded-icon py-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              memoryToneClass(percent),
            )}
          >
            <span>Resource Usage</span>
            <DonutChart
              percent={percent}
              thresholds={[MEMORY_WARNING_PERCENT, MEMORY_CRITICAL_PERCENT]}
              size="sm"
              showLabel={false}
            />
          </button>
        </TooltipTrigger>
        <TooltipContent>
          <p>{percent}% of memory</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
