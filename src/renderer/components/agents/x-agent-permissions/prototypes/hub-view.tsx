import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Loader2, Plus } from 'lucide-react'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { Popover, PopoverAnchor, PopoverContent } from '@renderer/components/ui/popover'
import { cn } from '@shared/lib/utils/cn'
import { ConnectionEditor, FlowMarkers, FlowPath, sCurve, useFlowingDots } from './flow'
import { useAgentConnections, type Direction, type Peer } from './use-agent-connections'

interface Anchor { x: number; y: number }
interface Geometry {
  width: number
  height: number
  callers: Array<{ slug: string; from: Anchor }>
  callees: Array<{ slug: string; to: Anchor }>
  centre: { left: number; right: number; top: number; bottom: number }
}

type Target = { kind: 'edit'; peer: string; direction: Direction } | { kind: 'add'; direction: Direction }
type Editing = Target & { at: Anchor }

/**
 * Prototype A, "Hub": this agent in the middle, the agents that can call it
 * stacked on the left, the agents it can call on the right, each column with
 * a + under it. A line per connection flows the way calls go. Click a card or
 * a line to manage that connection.
 */
export function HubView({ agentSlug }: { agentSlug: string }) {
  const model = useAgentConnections(agentSlug)
  const callers = useMemo(() => model.peers.filter((peer) => peer.in.effective === 'allow'), [model.peers])
  const callees = useMemo(() => model.peers.filter((peer) => peer.out.effective === 'allow'), [model.peers])
  const frameRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const centreRef = useRef<HTMLDivElement>(null)
  const cards = useRef(new Map<string, HTMLElement>())
  const [geometry, setGeometry] = useState<Geometry | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  useFlowingDots(svgRef)

  const shape = `${callers.map((p) => p.slug).join()}|${callees.map((p) => p.slug).join()}`
  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const measure = () => {
      const box = frame.getBoundingClientRect()
      const at = (el: Element | null | undefined) => {
        const r = el?.getBoundingClientRect()
        return r ? { left: r.left - box.left, right: r.right - box.left, top: r.top - box.top, bottom: r.bottom - box.top } : null
      }
      const centre = at(centreRef.current)
      if (!centre) return
      setGeometry({
        width: box.width,
        height: box.height,
        centre,
        callers: callers.flatMap((peer) => {
          const r = at(cards.current.get(`in:${peer.slug}`))
          return r ? [{ slug: peer.slug, from: { x: r.right, y: (r.top + r.bottom) / 2 } }] : []
        }),
        callees: callees.flatMap((peer) => {
          const r = at(cards.current.get(`out:${peer.slug}`))
          return r ? [{ slug: peer.slug, to: { x: r.left, y: (r.top + r.bottom) / 2 } }] : []
        }),
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    return () => observer.disconnect()
    // `shape` stands for the two lists: a re-measure when a card comes or goes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape])

  /** Lines meet the centre card spread along its edge, so their arrowheads don't pile up. */
  const spread = (i: number, n: number) => {
    const c = geometry!.centre
    const inset = Math.min(28, (c.bottom - c.top) / 4)
    return n === 1 ? (c.top + c.bottom) / 2 : c.top + inset + ((c.bottom - c.top - inset * 2) * i) / (n - 1)
  }

  const peerBySlug = new Map(model.peers.map((peer) => [peer.slug, peer]))
  const editingPeer = editing?.kind === 'edit' ? peerBySlug.get(editing.peer) : undefined
  const selfName = model.self?.name ?? 'This agent'
  const openAt = (el: HTMLElement, next: Target) => {
    const box = frameRef.current!.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    setEditing({ ...next, at: { x: r.left - box.left + r.width / 2, y: r.bottom - box.top } })
  }

  if (model.isLoading) {
    return <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
  }

  const column = (direction: Direction, peers: Peer[], title: string, addLabel: string) => (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
        {title} <span className="tabular-nums">· {peers.length}</span>
      </p>
      {peers.map((peer) => (
        <button
          key={peer.slug}
          type="button"
          ref={(el) => { if (el) cards.current.set(`${direction}:${peer.slug}`, el); else cards.current.delete(`${direction}:${peer.slug}`) }}
          onClick={(e) => openAt(e.currentTarget, { kind: 'edit', peer: peer.slug, direction })}
          className="flex items-center gap-2.5 rounded-card border bg-background px-3 py-2.5 text-left shadow-sm transition-colors hover:bg-accent/50"
          data-testid={`hub-${direction}-${peer.slug}`}
        >
          <AgentAvatar agent={peer} size={28} still />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium">{peer.name}</span>
            <span className="block truncate text-[11px] text-muted-foreground">
              {peer[direction].read === 'allow' || (peer[direction].read === 'default' && peer[direction].inheritedRead === 'allow') ? 'Messages and reading' : 'Messages'}
            </span>
          </span>
        </button>
      ))}
      <button
        type="button"
        onClick={(e) => openAt(e.currentTarget, { kind: 'add', direction })}
        className="flex items-center justify-center gap-1.5 rounded-card border border-dashed px-3 py-2.5 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
        data-testid={`hub-add-${direction}`}
      >
        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        {addLabel}
      </button>
    </div>
  )

  const candidates = editing?.kind === 'add'
    ? model.peers.filter((peer) => peer[editing.direction].effective !== 'allow')
    : []

  return (
    <div ref={frameRef} className="relative" data-testid="hub-view">
      <svg ref={svgRef} className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" aria-hidden="true">
        <FlowMarkers id="hub" />
        {geometry && (
          <g className="pointer-events-auto">
            {geometry.callers.map(({ slug, from }, i) => (
              <FlowPath
                key={`in:${slug}`}
                d={sCurve(from.x, from.y, geometry.centre.left - 2, spread(i, geometry.callers.length))}
                state="allow"
                markerId="hub"
                highlighted={editing?.kind === 'edit' && editing.peer === slug && editing.direction === 'in'}
                onClick={() => setEditing({ kind: 'edit', peer: slug, direction: 'in', at: { x: (from.x + geometry.centre.left) / 2, y: (from.y + spread(i, geometry.callers.length)) / 2 } })}
              />
            ))}
            {geometry.callees.map(({ slug, to }, i) => (
              <FlowPath
                key={`out:${slug}`}
                d={sCurve(geometry.centre.right, spread(i, geometry.callees.length), to.x - 2, to.y)}
                state="allow"
                markerId="hub"
                highlighted={editing?.kind === 'edit' && editing.peer === slug && editing.direction === 'out'}
                onClick={() => setEditing({ kind: 'edit', peer: slug, direction: 'out', at: { x: (to.x + geometry.centre.right) / 2, y: (to.y + spread(i, geometry.callees.length)) / 2 } })}
              />
            ))}
          </g>
        )}
      </svg>

      <div className="relative grid grid-cols-[minmax(0,15rem)_minmax(10rem,1fr)_minmax(0,15rem)] gap-x-16 pointer-events-none [&_button]:pointer-events-auto">
        {column('in', callers, 'Can call this agent', 'Let an agent call this one')}
        <div className="flex items-center justify-center">
          <div
            ref={centreRef}
            className={cn('flex w-44 flex-col items-center gap-2 rounded-card border bg-background px-4 py-5 text-center shadow-sm', 'min-h-[8rem]')}
            style={{ minHeight: `${Math.max(8, Math.max(callers.length, callees.length) * 2.5)}rem` }}
            data-testid="hub-centre"
          >
            <div className="flex flex-1 flex-col items-center justify-center gap-2">
              {model.self && <AgentAvatar agent={model.self} size={48} still />}
              <p className="text-sm font-medium">{selfName}</p>
              <p className="text-[11px] text-muted-foreground">This agent</p>
            </div>
          </div>
        </div>
        {column('out', callees, 'This agent can call', 'Let this agent call another')}
      </div>

      <Popover open={!!editing} onOpenChange={(open) => { if (!open) setEditing(null) }}>
        <PopoverAnchor asChild>
          <div className="pointer-events-none absolute h-px w-px" style={{ left: editing?.at.x ?? 0, top: editing?.at.y ?? 0 }} />
        </PopoverAnchor>
        <PopoverContent align="center" className="w-[26rem] max-w-[calc(100vw-2rem)] p-3" onOpenAutoFocus={(e) => e.preventDefault()}>
          {editing?.kind === 'edit' && editingPeer && (
            <ConnectionEditor model={model} peer={editingPeer} selfName={selfName} directions={[editing.direction]} />
          )}
          {editing?.kind === 'add' && (
            <div className="space-y-1">
              <p className="px-1 pb-1 text-xs font-medium">
                {editing.direction === 'in' ? `Which agent may call ${selfName}?` : `Which agent may ${selfName} call?`}
              </p>
              {candidates.length === 0 && <p className="px-1 text-xs text-muted-foreground">Every agent is connected.</p>}
              <div className="max-h-64 overflow-y-auto">
                {candidates.map((peer) => (
                  <button
                    key={peer.slug}
                    type="button"
                    disabled={!peer.canWiden}
                    title={peer.canWiden ? undefined : `You need User access to ${peer.name}`}
                    onClick={() => { void model.change(peer, editing.direction, 'invoke', 'allow'); setEditing(null) }}
                    className="flex w-full items-center gap-2 rounded-item px-2 py-1.5 text-left text-xs hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
                  >
                    <AgentAvatar agent={peer} size={20} still />
                    <span className="flex-1 truncate">{peer.name}</span>
                    <span className="text-[11px] text-muted-foreground">{peer[editing.direction].effective === 'block' ? 'Blocked' : 'Asks first'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  )
}
