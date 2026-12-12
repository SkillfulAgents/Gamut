import { useState } from 'react'
import { z } from 'zod'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, Loader2, Search, Trash2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { UserAvatarStack } from '@renderer/components/ui/user-avatar-stack'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { AgentSharePopover } from '@renderer/components/agents/agent-share-popover'
import { DeleteAgentConfirmDialog } from '@renderer/components/agents/delete-agent-confirm-dialog'
import { useAgentMembers } from '@renderer/hooks/use-agent-members'
import { apiFetch } from '@renderer/lib/api'
import type { AgentMember } from '@shared/lib/agent-members-schema'
import { agentAvatarSchema } from '@shared/lib/types/agent-avatar'

const adminAgentsSchema = z.array(z.object({
  slug: z.string(),
  name: z.string(),
  avatar: agentAvatarSchema,
}))
type AdminAgent = z.infer<typeof adminAgentsSchema>[number]

const ROLE_ORDER: Record<AgentMember['role'], number> = { owner: 0, user: 1, viewer: 2 }
const MEMBERS_SHOWN = 4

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
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          placeholder="Search agents..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-9 h-8"
          data-testid="agents-search"
        />
      </div>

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
          <div className="grid grid-cols-[minmax(0,1fr)_110px_minmax(0,1.6fr)] gap-2 px-2 py-1 text-xs font-medium text-muted-foreground">
            <button
              className="flex items-center hover:text-foreground transition-colors cursor-pointer"
              onClick={() => setSortDirection(d => (d === 'asc' ? 'desc' : 'asc'))}
            >
              Name
              {sortDirection === 'asc' ? <ChevronUp className="h-3 w-3 ml-0.5" /> : <ChevronDown className="h-3 w-3 ml-0.5" />}
            </button>
            <span>ID</span>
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
  const { data: members, isError } = useAgentMembers(agent.slug)
  const sorted = (members ?? []).filter(member => !member.invited).sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role])

  return (
    <div
      data-testid={`agent-row-${agent.slug}`}
      className="grid grid-cols-[minmax(0,1fr)_110px_minmax(0,1.6fr)] gap-2 items-center px-2 py-1.5 rounded-item text-sm"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AgentAvatar agent={agent} size={20} state="idle" still />
        <span className="truncate">{agent.name}</span>
      </div>
      <span className="truncate font-mono text-xs text-muted-foreground">{agent.slug}</span>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <AgentSharePopover
          agentSlug={agent.slug}
          agentName={agent.name}
          membersOnly
          trigger={(
            <button
              type="button"
              data-testid={`agent-members-${agent.slug}`}
              className="flex min-w-0 items-center gap-2 rounded-item px-1.5 py-1 text-left cursor-pointer hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {isError ? (
                <span className="text-xs text-muted-foreground">Could not load members</span>
              ) : !members ? null : sorted.length === 0 ? (
                <span className="text-xs text-muted-foreground">{members.length ? 'Invited, not joined yet' : 'No members'}</span>
              ) : (
                <>
                  <UserAvatarStack users={sorted.slice(0, MEMBERS_SHOWN)} size="md" />
                  <span className="text-xs text-muted-foreground">{sorted.length} {sorted.length === 1 ? 'member' : 'members'}</span>
                </>
              )}
            </button>
          )}
        />
        <Button
          variant="ghost"
          size="sm"
          className="h-6 w-6 shrink-0 p-0"
          onClick={onDelete}
          title="Delete agent"
          aria-label={`Delete ${agent.name}`}
          data-testid={`agent-delete-${agent.slug}`}
        >
          <Trash2 className="h-3.5 w-3.5 text-muted-foreground hover:text-destructive" />
        </Button>
      </div>
    </div>
  )
}
