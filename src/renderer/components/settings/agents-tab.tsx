import { useState } from 'react'
import { z } from 'zod'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, Loader2, MoreVertical, Search, Trash2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Progress } from '@renderer/components/ui/progress'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { HomeBudget, limitCaption, SPEND_METER_THRESHOLDS } from '@renderer/components/agents/agent-home/home-budget'
import { HomeCardLookContext, type HomeCardLook } from '@renderer/components/agents/agent-home/home-collapsible'
import { DeleteAgentConfirmDialog } from '@renderer/components/agents/delete-agent-confirm-dialog'
import { SidebarMemberIndicator } from '@renderer/components/agents/sidebar-member-indicator'
import { useAgentBudget, type AgentBudget } from '@renderer/hooks/use-agent-budget'
import { apiFetch } from '@renderer/lib/api'
import { formatCost } from '@renderer/lib/currency'
import { SettingsHeaderActions } from './settings-page'
import { SPEND_WINDOW_IDS } from '@shared/lib/config/agent-budget-schema'
import { agentAvatarSchema } from '@shared/lib/types/agent-avatar'

const adminAgentsSchema = z.array(z.object({
  slug: z.string(),
  name: z.string(),
  avatar: agentAvatarSchema,
}))
type AdminAgent = z.infer<typeof adminAgentsSchema>[number]

// Name takes the slack, and Members ends on the column's right edge with the row's menu.
// Members never gets narrower than five faces and the menu, so a phone squeezes Name, ID and Budget instead.
const ROW_GRID = 'grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(7.5rem,1fr)] gap-2 px-2'
/** The Budget section bare, since the popover is already its card. */
const POPOVER_LOOK: HomeCardLook = { card: '', section: '', media: '', label: 'text-[12px]/5 text-muted-foreground', defaultOpen: false }

/** The limit closest to refusing runs: the highest share of its limit spent. */
function tightestLimit({ spend, limits }: AgentBudget) {
  return SPEND_WINDOW_IDS
    .flatMap((window) => {
      const limit = limits[window]
      return limit === undefined ? [] : [{ window, limit, spent: spend[window], pct: (spend[window] / limit) * 100 }]
    })
    .sort((a, b) => b.pct - a.pct)
    .at(0)
}

export function AgentsTab() {
  const [search, setSearch] = useState('')
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc')
  const [deleteTarget, setDeleteTarget] = useState<AdminAgent | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const queryClient = useQueryClient()

  const { data: agents, isLoading, error } = useQuery({
    queryKey: ['admin-agents'],
    queryFn: async () => {
      const res = await apiFetch('/api/admin/agents')
      if (!res.ok) throw new Error('Failed to load agents')
      return adminAgentsSchema.parse(await res.json())
    },
  })

  if (error) {
    return <div className="text-sm text-destructive">Failed to load agents.</div>
  }

  const query = search.trim().toLowerCase()
  const shown = (agents ?? [])
    .filter(agent => !query || agent.name.toLowerCase().includes(query) || agent.slug.includes(query))
    .sort((a, b) => (sortDirection === 'asc' ? 1 : -1) * a.name.localeCompare(b.name))

  return (
    <div className="space-y-4">
      {/* Search sits on the page title's row. */}
      <SettingsHeaderActions>
        <div className="relative w-36 sm:w-64">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search agents..."
            aria-label="Search agents"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 h-8"
            data-testid="agents-search"
          />
        </div>
      </SettingsHeaderActions>

      {isLoading ? (
        <div className="flex items-center justify-center py-8 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin mr-2" />
          Loading agents...
        </div>
      ) : shown.length === 0 ? (
        <div className="text-center py-8 text-sm text-muted-foreground">
          {query ? 'No agents match your search.' : 'No agents yet.'}
        </div>
      ) : (
        <div className="space-y-1">
          <div className={`${ROW_GRID} py-1 text-xs font-medium text-muted-foreground`}>
            <button
              className="flex items-center hover:text-foreground transition-colors cursor-pointer"
              onClick={() => setSortDirection(d => (d === 'asc' ? 'desc' : 'asc'))}
            >
              Name
              {sortDirection === 'asc' ? <ChevronUp className="h-3 w-3 ml-0.5" /> : <ChevronDown className="h-3 w-3 ml-0.5" />}
            </button>
            <span>ID</span>
            <span>Budget</span>
            <span>Members</span>
          </div>
          {shown.map(agent => (
            <AgentRow
              key={agent.slug}
              agent={agent}
              onDelete={() => { setDeleteTarget(agent); setDeleteOpen(true) }}
            />
          ))}
        </div>
      )}

      {agents && (
        <p className="text-xs text-muted-foreground">
          {agents.length} agent{agents.length !== 1 ? 's' : ''} total
        </p>
      )}

      {deleteTarget && (
        <DeleteAgentConfirmDialog
          agentSlug={deleteTarget.slug}
          agentName={deleteTarget.name}
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onDeleted={() => void queryClient.invalidateQueries({ queryKey: ['admin-agents'] })}
        />
      )}
    </div>
  )
}

function AgentRow({ agent, onDelete }: { agent: AdminAgent, onDelete: () => void }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const { data: budget, isError: budgetError } = useAgentBudget(agent.slug, { poll: false })
  const tightest = budget && tightestLimit(budget)
  return (
    <div
      data-testid={`agent-row-${agent.slug}`}
      className={`${ROW_GRID} items-center py-1.5 rounded-item text-sm`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <AgentAvatar agent={agent} size={20} state="idle" still />
        <span className="truncate">{agent.name}</span>
      </div>
      <span className="truncate font-mono text-xs text-muted-foreground">{agent.slug}</span>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid={`agent-budget-${agent.slug}`}
            className="-ml-1.5 flex min-w-0 items-center rounded-item px-1.5 py-1 text-left text-xs cursor-pointer hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {!budget ? (
              budgetError && <span className="text-muted-foreground">Could not load budget</span>
            ) : tightest ? (
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block truncate tabular-nums">
                  {formatCost(tightest.spent)} <span className="text-muted-foreground">{limitCaption(tightest.window, tightest.limit)}</span>
                </span>
                <Progress percent={tightest.pct} thresholds={SPEND_METER_THRESHOLDS} fillClassName="bg-brand" className="h-1" aria-hidden="true" />
              </span>
            ) : (
              <span className="truncate text-muted-foreground">No limit · {formatCost(budget.spend['30d'])}/30d</span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 p-0" data-testid={`agent-budget-popover-${agent.slug}`}>
          <p className="truncate px-4 pt-3 text-sm font-medium">{agent.name}</p>
          <HomeCardLookContext.Provider value={POPOVER_LOOK}>
            <HomeBudget agentSlug={agent.slug} />
          </HomeCardLookContext.Provider>
        </PopoverContent>
      </Popover>
      <div className="flex min-w-0 items-center gap-2">
        {/* Agent Home's member stack and roster, here for every agent. */}
        <SidebarMemberIndicator
          variant="page"
          standalone
          agentSlug={agent.slug}
          agentName={agent.name}
          maxFaces={5}
          className="-ml-0.5 min-w-0 shrink"
        />
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="ml-auto h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={`Actions for ${agent.name}`}
              data-testid={`agent-menu-${agent.slug}`}
            >
              <MoreVertical className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-44 p-1">
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false)
                onDelete()
              }}
              className="flex w-full items-center gap-2 rounded-item px-2 py-1.5 text-left text-sm text-destructive hover:bg-muted"
              data-testid={`agent-delete-${agent.slug}`}
            >
              <Trash2 className="h-4 w-4" />
              Delete agent
            </button>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
