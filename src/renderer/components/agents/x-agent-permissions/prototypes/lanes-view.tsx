import { useMemo, useRef, useState } from 'react'
import { ChevronDown, Loader2, Search } from 'lucide-react'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { cn } from '@shared/lib/utils/cn'
import { ConnectionEditor, FlowMarkers, FlowPath, useFlowingDots } from './flow'
import { disconnectDecision, useAgentConnections, type Direction, type Peer } from './use-agent-connections'

/** The order rows sort in: both ways first, then one way, then the rest. */
function weight(peer: Peer) {
  return (peer.in.effective === 'allow' ? 2 : 0) + (peer.out.effective === 'allow' ? 2 : 0) + (peer.in.effective === 'block' || peer.out.effective === 'block' ? -1 : 0)
}

/**
 * Prototype C, "Lanes": a row per agent, with a two-lane connector between it
 * and this agent. Each lane is a toggle: the top one is calls coming in, the
 * bottom one calls going out, and an on lane flows. Scales to dozens of agents,
 * where a hub or a map gets crowded.
 */
export function LanesView({ agentSlug }: { agentSlug: string }) {
  const model = useAgentConnections(agentSlug)
  const listRef = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  useFlowingDots(listRef)

  const rows = useMemo(() => model.peers
    .filter((peer) => !filter || peer.name.toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name)), [model.peers, filter])
  const selfName = model.self?.name ?? 'This agent'

  if (model.isLoading) {
    return <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
  }

  const toggle = async (peer: Peer, direction: Direction) => {
    const side = peer[direction]
    setBusy(`${direction}:${peer.slug}`)
    try {
      await model.change(peer, direction, 'invoke', side.effective === 'allow' ? disconnectDecision(side) : 'allow')
    } finally {
      setBusy(null)
    }
  }

  const ROW = 56
  const LANE_W = 160

  return (
    <div className="space-y-3" data-testid="lanes-view">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-4 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1.5"><span className="font-medium text-foreground">Top lane</span> calls into {selfName}</span>
          <span className="flex items-center gap-1.5"><span className="font-medium text-foreground">Bottom lane</span> calls from {selfName}</span>
        </div>
        <div className="relative w-48">
          <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <Input placeholder="Filter agents..." value={filter} onChange={(e) => setFilter(e.target.value)} className="h-7 pl-6 text-xs" />
        </div>
      </div>

      {/* One frame loop moves the lanes of every row. */}
      <div ref={listRef} className="relative overflow-hidden rounded-card border bg-background">
        {rows.map((peer, i) => {
          const lanes = ([['in', ROW / 2 - 7], ['out', ROW / 2 + 7]] as const)
          return (
            <div key={peer.slug} className={cn('relative flex items-center gap-3 px-3', i > 0 && 'border-t')} style={{ height: ROW }} data-testid={`lanes-row-${peer.slug}`}>
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <AgentAvatar agent={peer} size={28} still />
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium">{peer.name}</p>
                  <p className="truncate font-mono text-[11px] text-muted-foreground">{peer.displaySlug}</p>
                </div>
              </div>

              {/* The connector: peer on the left, this agent on the right, a lane each way. */}
              <div className="relative shrink-0" style={{ width: LANE_W, height: ROW }}>
                <svg className="absolute inset-0 overflow-visible" width={LANE_W} height={ROW} aria-hidden="true">
                  <FlowMarkers id={`lanes-${i}`} />
                  {lanes.map(([direction, ly]) => {
                    const side = peer[direction]
                    const on = side.effective === 'allow'
                    const d = direction === 'in' ? `M 8 ${ly} L ${LANE_W - 10} ${ly}` : `M ${LANE_W - 8} ${ly} L 10 ${ly}`
                    return on
                      ? <FlowPath key={direction} d={d} state="allow" markerId={`lanes-${i}`} />
                      : <path key={direction} d={d} strokeDasharray="2 4" className={cn('fill-none', side.effective === 'block' ? 'stroke-orange-500/50' : 'stroke-muted-foreground/30')} strokeWidth={1.25} />
                  })}
                </svg>
                {lanes.map(([direction, ly]) => {
                  const side = peer[direction]
                  const canToggle = side.effective === 'allow' ? (direction === 'out' ? peer.canWiden : model.canNarrow) : peer.canWiden
                  const label = direction === 'in' ? `${peer.name} calls ${selfName}` : `${selfName} calls ${peer.name}`
                  return (
                    <button
                      key={direction}
                      type="button"
                      disabled={!canToggle || busy !== null}
                      onClick={() => void toggle(peer, direction)}
                      aria-pressed={side.effective === 'allow'}
                      aria-label={label}
                      title={`${label}: ${side.effective === 'allow' ? 'on' : side.effective === 'block' ? 'blocked' : 'asks first'}`}
                      className="absolute left-0 right-0 rounded-full hover:bg-accent/60 disabled:cursor-not-allowed"
                      style={{ top: ly - 6, height: 12 }}
                      data-testid={`lanes-${direction}-${peer.slug}`}
                    />
                  )
                })}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {model.self && <span title={selfName}><AgentAvatar agent={model.self} size={24} still /></span>}
                <Popover>
                  <PopoverTrigger asChild>
                    <button type="button" className="flex items-center rounded-control p-1 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label={`Permissions between ${peer.name} and ${selfName}`}>
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-[26rem] max-w-[calc(100vw-2rem)] p-3" onOpenAutoFocus={(e) => e.preventDefault()}>
                    <ConnectionEditor model={model} peer={peer} selfName={selfName} directions={['in', 'out']} />
                  </PopoverContent>
                </Popover>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
