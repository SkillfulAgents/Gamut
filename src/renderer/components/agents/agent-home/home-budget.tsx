import { useState } from 'react'
import { ChevronRight, Plus } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { formatCost } from '@renderer/lib/currency'
import { useAgentBudget, useUpdateAgentBudget } from '@renderer/hooks/use-agent-budget'
import { useUser } from '@renderer/context/user-context'
import { useAgent } from '@renderer/hooks/use-agents'
import { SPEND_WINDOW_IDS, type SpendWindow } from '@shared/lib/config/agent-budget-schema'
import { formatDollars } from '@shared/lib/utils/format-dollars'
import { Button } from '@renderer/components/ui/button'
import { Progress } from '@renderer/components/ui/progress'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select'
import { PresetNumberSelect } from '@renderer/components/settings/preset-number-select'
import { useHomeCardLook } from './home-collapsible'

const WINDOWS: Record<SpendWindow, { spendLabel: string; option: string; suffix: string }> = {
  day: { spendLabel: 'last day', option: 'Per day', suffix: '/day' },
  week: { spendLabel: 'last 7 days', option: 'Per week', suffix: '/week' },
  '30d': { spendLabel: 'last 30 days', option: 'Per 30 days', suffix: '/30d' },
}

/** "of $300/30d": the limit a meter's spend is read against. */
export const limitCaption = (window: SpendWindow, limitUsd: number) => `of ${formatDollars(limitUsd)}${WINDOWS[window].suffix}`

/** The platform's meterTone: amber from 80% of the limit, red from 95%. */
export const SPEND_METER_THRESHOLDS = { warning: 80, critical: 95, on: 'used' } as const

/** The agent's spend at API rates over the platform's rolling windows, and the limits that refuse new runs. */
export function HomeBudget({ agentSlug, className }: { agentSlug: string; className?: string }) {
  const look = useHomeCardLook()
  const { data, isError } = useAgentBudget(agentSlug)
  const { canAdminAgent, isAuthMode, isAdmin } = useUser()
  // Members see the spend and meters; owners and Admins, whom the PUT route lets through, change limits.
  const canEdit = canAdminAgent(agentSlug) || (isAuthMode && isAdmin)
  const [editing, setEditing] = useState<SpendWindow | 'new' | null>(null)
  const spend = data?.spend
  const limits = data?.limits ?? {}
  const unused = SPEND_WINDOW_IDS.filter((window) => limits[window] === undefined)
  // Spend rows leave the limit rows' chevron room, so every caption ends on the same edge.
  const chevronRoom = canEdit && unused.length < SPEND_WINDOW_IDS.length

  return (
    <div className={cn(look.card, !look.grouped && className)} data-testid="home-budget-card">
      <div className="divide-y divide-border/50">
        <div className="flex min-h-12 items-center justify-between gap-2 px-4">
          <span className={look.label}>Budget</span>
          {isError && !spend && <span className="text-[12px]/5 text-muted-foreground">Couldn&apos;t load spend</span>}
          {canEdit && spend && unused.length > 0 && (
            <button
              type="button"
              onClick={() => setEditing('new')}
              className="flex items-center gap-1 rounded-item px-1 text-[12px]/5 text-muted-foreground hover:text-foreground"
              data-testid="home-budget-add"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add limit
            </button>
          )}
        </div>
        {spend && SPEND_WINDOW_IDS.map((window) => {
          const limit = limits[window]
          if (limit === undefined) {
            return spend['30d'] > 0 && (
              <p key={window} className={cn('flex min-h-12 items-center justify-between gap-2 px-4 text-[12px]/4', chevronRoom && 'pr-11')} data-testid={`home-budget-spend-${window}`}>
                <span className="font-medium tabular-nums">{formatCost(spend[window])}</span>
                <span className="text-muted-foreground">{WINDOWS[window].spendLabel}</span>
              </p>
            )
          }
          const pct = (spend[window] / limit) * 100
          const caption = limitCaption(window, limit)
          const meter = (
              <div className="min-w-0 flex-1 space-y-1.5 py-2.5">
                <p className="flex items-baseline justify-between gap-2 text-[12px]/4">
                  <span className="font-medium tabular-nums">{formatCost(spend[window])}</span>
                  <span className="truncate text-muted-foreground">{caption}</span>
                </p>
                <Progress
                  percent={pct}
                  thresholds={SPEND_METER_THRESHOLDS}
                  fillClassName="bg-brand"
                  role="meter"
                  aria-label={`${formatCost(spend[window])} ${caption}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(100, Math.round(pct))}
                />
              </div>
          )
          if (!canEdit) {
            return <div key={window} className="flex min-h-12 items-center px-4" data-testid={`home-budget-limit-${window}`}>{meter}</div>
          }
          return (
            <button
              key={window}
              type="button"
              onClick={() => setEditing(window)}
              className="group flex min-h-12 w-full items-center gap-3 px-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              data-testid={`home-budget-limit-${window}`}
            >
              {meter}
              <ChevronRight className={cn('h-4 w-4 shrink-0 text-muted-foreground', look.grouped && 'opacity-50')} aria-hidden="true" />
            </button>
          )
        })}
        {spend && spend['30d'] === 0 && unused.length === SPEND_WINDOW_IDS.length && (
          <p className="flex min-h-12 items-center px-4 text-[12px]/5 text-muted-foreground">No spend in the last 30 days</p>
        )}
      </div>
      {editing && (
        <LimitDialog
          agentSlug={agentSlug}
          editedWindow={editing === 'new' ? undefined : editing}
          limit={editing === 'new' ? undefined : limits[editing]}
          windows={editing === 'new' ? unused : [editing]}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  )
}

interface LimitDialogProps {
  agentSlug: string
  /** The limit being edited; undefined adds one. */
  editedWindow?: SpendWindow
  limit?: number
  /** The windows it may set: the unused ones when adding, the edited one otherwise. */
  windows: readonly SpendWindow[]
  onClose: () => void
}

function LimitDialog({ agentSlug, editedWindow, limit, windows, onClose }: LimitDialogProps) {
  const update = useUpdateAgentBudget(agentSlug)
  const { data: agent } = useAgent(agentSlug)
  // Adding starts on the longest unused window.
  const [chosen, setChosen] = useState<SpendWindow>(editedWindow ?? windows[windows.length - 1])
  const [amount, setAmount] = useState<number | undefined>(limit)
  const save = (limitUsd: number | null) => update.mutate({ window: chosen, limitUsd }, { onSuccess: onClose })

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent data-testid="home-budget-dialog">
        <DialogHeader>
          <DialogTitle>{editedWindow ? 'Edit spend limit' : 'Add spend limit'}</DialogTitle>
          <DialogDescription>
            Caps what {agent?.name ?? 'this agent'} spends on models, at API prices. Once its spend reaches the limit, new runs are refused until older spend leaves the window.
          </DialogDescription>
        </DialogHeader>
        <div className="divide-y divide-border/50 rounded-card border">
          <div className="flex items-center justify-between gap-2 px-4 py-2">
            <label htmlFor="budget-window" className="text-sm">Window</label>
            <Select
              variant="row"
              value={chosen}
              onValueChange={(value) => setChosen(windows.find((w) => w === value) ?? chosen)}
              disabled={!!editedWindow || update.isPending}
            >
              <SelectTrigger id="budget-window"><SelectValue /></SelectTrigger>
              <SelectContent>
                {windows.map((w) => <SelectItem key={w} value={w}>{WINDOWS[w].option}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center justify-between gap-2 px-4 py-2">
            <label htmlFor="budget-amount" className="text-sm">Limit</label>
            <PresetNumberSelect
              id="budget-amount"
              label="Spend limit in US dollars"
              value={amount}
              unsetLabel="Choose amount"
              presets={[5, 10, 20, 50, 100, 300]}
              format={formatDollars}
              min={0.01}
              step={0.01}
              fractional
              onChange={setAmount}
              disabled={update.isPending}
            />
          </div>
        </div>
        <DialogFooter className="sm:items-center sm:justify-between sm:space-x-0">
          {update.error
            ? <p role="alert" className="text-xs text-red-600">{update.error.message}</p>
            : <p className="text-xs text-muted-foreground">Applies from the next run.</p>}
          <div className="flex items-center gap-2">
            {editedWindow && (
              <Button type="button" variant="outline" disabled={update.isPending} onClick={() => save(null)} data-testid="home-budget-remove">
                Remove
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onClose} disabled={update.isPending}>Cancel</Button>
            <Button
              type="button"
              disabled={update.isPending || amount === undefined}
              // A custom amount can carry more than cents; limits are whole cents.
              onClick={() => { if (amount !== undefined) save(Math.round(amount * 100) / 100) }}
              data-testid="home-budget-save"
            >
              {update.isPending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
