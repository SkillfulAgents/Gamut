import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { Popover, PopoverAnchor, PopoverContent } from '@renderer/components/ui/popover'
import { cn } from '@shared/lib/utils/cn'
import { ConnectionEditor, FlowMarkers, FlowPath, useFlowingDots } from './flow'
import { useAgentConnections, type ConnectionSide, type Peer } from './use-agent-connections'

const CENTRE_R = 34
const PEER_R = 20
/** Half the gap between the two lanes of a two-way connection. */
const LANE = 5

/** The line a direction draws: allowed flows; Review set on purpose is dashed; anything else is not drawn. */
function laneState(side: ConnectionSide): 'allow' | 'review' | null {
  if (side.effective === 'allow') return 'allow'
  if (side.invoke === 'review') return 'review'
  return null
}

/** A straight lane from a to b, shifted sideways by `shift` and trimmed to the two circles. */
function lane(ax: number, ay: number, ar: number, bx: number, by: number, br: number, shift: number): string {
  const dx = bx - ax
  const dy = by - ay
  const len = Math.hypot(dx, dy) || 1
  const ux = dx / len
  const uy = dy / len
  const nx = -uy * shift
  const ny = ux * shift
  const x1 = ax + ux * ar + nx
  const y1 = ay + uy * ar + ny
  const x2 = bx - ux * (br + 3) + nx
  const y2 = by - uy * (br + 3) + ny
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`
}

/**
 * Prototype B, "Map": this agent at the centre and every agent connected to it
 * either way around it. Each direction is its own lane, flowing the way calls
 * go: one lane = one way, two lanes = both ways, dashed = asks first. Click a
 * line or an agent to manage both directions at once.
 */
export function MapView({ agentSlug }: { agentSlug: string }) {
  const model = useAgentConnections(agentSlug)
  const frameRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [width, setWidth] = useState(720)
  const [editing, setEditing] = useState<{ peer: string; x: number; y: number } | null>(null)
  useFlowingDots(svgRef)

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(frame)
    return () => observer.disconnect()
  }, [])

  const connected = useMemo(() => model.peers.filter((peer) => laneState(peer.in) === 'allow' || laneState(peer.out) === 'allow'), [model.peers])
  const others = useMemo(() => model.peers.filter((peer) => !connected.includes(peer)), [model.peers, connected])

  const height = Math.max(380, Math.min(560, width * 0.62))
  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) / 2 - 56
  const placed = connected.map((peer, i) => {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(connected.length, 1)
    return { peer, x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius }
  })

  const selfName = model.self?.name ?? 'This agent'
  const editingPeer = editing ? model.peers.find((peer) => peer.slug === editing.peer) : undefined
  const open = (peer: Peer, x: number, y: number) => setEditing({ peer: peer.slug, x, y })

  if (model.isLoading) {
    return <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
  }

  return (
    <div className="space-y-4" data-testid="map-view">
      <div ref={frameRef} className="relative rounded-card border bg-muted/20" style={{ height }}>
        <svg ref={svgRef} width={width} height={height} className="absolute inset-0 overflow-visible" aria-hidden="true">
          <FlowMarkers id="map" />
          {placed.map(({ peer, x, y }) => {
            const out = laneState(peer.out)
            const into = laneState(peer.in)
            const both = !!out && !!into
            const shift = both ? LANE : 0
            const selected = editing?.peer === peer.slug
            const onClick = () => open(peer, (cx + x) / 2, (cy + y) / 2)
            return (
              <g key={peer.slug}>
                {out && <FlowPath d={lane(cx, cy, CENTRE_R, x, y, PEER_R, shift)} state={out} markerId="map" highlighted={selected} onClick={onClick} />}
                {into && <FlowPath d={lane(x, y, PEER_R, cx, cy, CENTRE_R, shift)} state={into} markerId="map" highlighted={selected} onClick={onClick} />}
              </g>
            )
          })}
        </svg>

        {/* The nodes are HTML over the SVG: real buttons, the app's avatars. */}
        <div className="absolute flex flex-col items-center" style={{ left: cx, top: cy, transform: 'translate(-50%, -50%)' }}>
          <div className="flex items-center justify-center rounded-full border-2 border-foreground/15 bg-background shadow-sm" style={{ width: CENTRE_R * 2, height: CENTRE_R * 2 }}>
            {model.self && <AgentAvatar agent={model.self} size={CENTRE_R * 2 - 12} still />}
          </div>
          <p className="absolute top-full mt-1.5 whitespace-nowrap rounded-full border bg-background px-2 py-0.5 text-xs font-medium shadow-sm">{selfName}</p>
        </div>
        {placed.map(({ peer, x, y }) => {
          const below = y >= cy - 1
          return (
            <button
              key={peer.slug}
              type="button"
              onClick={() => open(peer, x, y + PEER_R)}
              className="group absolute flex flex-col items-center"
              style={{ left: x, top: y, transform: 'translate(-50%, -50%)' }}
              data-testid={`map-node-${peer.slug}`}
            >
              <span
                className={cn(
                  'flex items-center justify-center rounded-full border bg-background shadow-sm transition-shadow group-hover:shadow-md',
                  editing?.peer === peer.slug && 'ring-2 ring-ring',
                )}
                style={{ width: PEER_R * 2, height: PEER_R * 2 }}
              >
                <AgentAvatar agent={peer} size={PEER_R * 2 - 8} still />
              </span>
              <span className={cn('absolute whitespace-nowrap text-[11px] text-muted-foreground group-hover:text-foreground', below ? 'top-full mt-1' : 'bottom-full mb-1')}>
                {peer.name}
              </span>
            </button>
          )
        })}

        {connected.length === 0 && (
          <p className="absolute inset-x-0 bottom-6 text-center text-xs text-muted-foreground">Not connected to any agent yet. Pick one below.</p>
        )}

        <div className="absolute bottom-3 left-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span>One lane: one way</span>
          <span>Two lanes: both ways</span>
          <span>Dashed: asks first</span>
        </div>

        <Popover open={!!editing} onOpenChange={(isOpen) => { if (!isOpen) setEditing(null) }}>
          <PopoverAnchor asChild>
            <div className="pointer-events-none absolute h-px w-px" style={{ left: editing?.x ?? 0, top: editing?.y ?? 0 }} />
          </PopoverAnchor>
          <PopoverContent align="center" className="w-[26rem] max-w-[calc(100vw-2rem)] p-3" onOpenAutoFocus={(e) => e.preventDefault()}>
            {editingPeer && <ConnectionEditor model={model} peer={editingPeer} selfName={selfName} directions={['in', 'out']} />}
          </PopoverContent>
        </Popover>
      </div>

      {others.length > 0 && (
        <div className="space-y-1.5">
          <p className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Not connected</p>
          <div className="flex flex-wrap gap-2">
            {others.map((peer) => (
              <button
                key={peer.slug}
                type="button"
                onClick={(e) => {
                  const box = frameRef.current!.getBoundingClientRect()
                  const r = e.currentTarget.getBoundingClientRect()
                  open(peer, r.left - box.left + r.width / 2, r.top - box.top)
                }}
                className="flex items-center gap-1.5 rounded-full border bg-background py-1 pl-1 pr-3 text-xs hover:bg-accent/50"
                data-testid={`map-other-${peer.slug}`}
              >
                <AgentAvatar agent={peer} size={20} still />
                {peer.name}
                {(peer.in.effective === 'block' || peer.out.effective === 'block') && (
                  <span className="rounded px-1 text-[10px] font-medium bg-orange-100 text-orange-700 dark:bg-orange-950/60 dark:text-orange-400">Blocked</span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
