import { cn } from '@shared/lib/utils/cn'
import { formatCost } from '@renderer/lib/currency'
import { useAgentBudget } from '@renderer/hooks/use-agent-budget'
import type { SpendWindow } from '@shared/lib/services/agent-spend-service'
import { useHomeCardLook } from './home-collapsible'

const ROWS: { window: SpendWindow; label: string }[] = [
  { window: 'day', label: 'last day' },
  { window: 'week', label: 'last 7 days' },
  { window: '30d', label: 'last 30 days' },
]

/** The agent's spend at API rates over the platform's rolling windows. */
export function HomeBudget({ agentSlug, className }: { agentSlug: string; className?: string }) {
  const look = useHomeCardLook()
  const { data, isError } = useAgentBudget(agentSlug)
  const spend = data?.spend

  return (
    <div className={cn(look.card, !look.grouped && className)} data-testid="home-budget-card">
      <div className="divide-y divide-border/50">
        <div className="flex min-h-12 items-center justify-between gap-2 px-4">
          <span className={look.label}>Budget</span>
          {isError && !spend && <span className="text-[12px]/5 text-muted-foreground">Couldn&apos;t load spend</span>}
          {spend && spend['30d'] === 0 && <span className="text-[12px]/5 text-muted-foreground">No spend in the last 30 days</span>}
        </div>
        {spend && spend['30d'] > 0 && ROWS.map(({ window, label }) => (
          <p key={window} className="flex min-h-12 items-center justify-between gap-2 px-4 text-[12px]/4" data-testid={`home-budget-spend-${window}`}>
            <span className="font-medium tabular-nums">{formatCost(spend[window])}</span>
            <span className="text-muted-foreground">{label}</span>
          </p>
        ))}
      </div>
    </div>
  )
}
