import { useEffect, useState, type RefObject } from 'react'
import { subscribeToAmbientFrames } from '@renderer/lib/ambient-frames'
import { prefersReducedMotion } from '@renderer/components/team-brain/team-brain-radial-parts'
import { AlertCircle, ArrowLeft, ArrowRight } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { PolicyDecisionDropdown } from '@renderer/components/ui/policy-decision-toggle'
import { cn } from '@shared/lib/utils/cn'
import { disconnectDecision, type ConnectionsModel, type Direction, type Operation, type Peer, type DecisionOrDefault } from './use-agent-connections'

/** The dotted flow along a connection: dot, gap. */
export const FLOW_DASH = '0.01 9'
const FLOW_SPEED = 18 // px a second

/**
 * Moves the dots of every `[data-flow]` path inside `rootRef` along the path,
 * start to end. Decoration (docs/animations.md): held still in a window that is
 * not in use, off under reduced motion. The arrowheads say the direction with
 * or without it.
 */
export function useFlowingDots(rootRef: RefObject<Element | null>) {
  useEffect(() => {
    if (prefersReducedMotion()) return
    const start = performance.now()
    return subscribeToAmbientFrames((now) => {
      const root = rootRef.current
      if (!root) return
      const offset = String(-(((now - start) / 1000) * FLOW_SPEED) % 9)
      for (const path of root.querySelectorAll<SVGPathElement>('[data-flow]')) path.style.strokeDashoffset = offset
    }, { kind: 'decoration', fps: 30 })
  }, [rootRef])
}

/** Arrowhead markers, one per state, for `marker-end="url(#…)"`. */
export function FlowMarkers({ id }: { id: string }) {
  return (
    <defs>
      {(['allow', 'review'] as const).map((state) => (
        <marker key={state} id={`${id}-${state}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 1 L 9 5 L 0 9 z" className={state === 'allow' ? 'fill-foreground/70' : 'fill-muted-foreground/50'} />
        </marker>
      ))}
    </defs>
  )
}

/** A connection's line: a faint base, the moving dots on an allowed one, an arrowhead at its end. */
export function FlowPath({ d, state, markerId, onClick, highlighted }: {
  d: string
  state: 'allow' | 'review'
  markerId: string
  onClick?: () => void
  highlighted?: boolean
}) {
  return (
    <g className={cn('group/edge', onClick && 'cursor-pointer')} onClick={onClick}>
      {/* A wide invisible stroke, so the thin line is easy to click. */}
      {onClick && <path d={d} className="fill-none stroke-transparent" strokeWidth={14} pointerEvents="stroke" />}
      <path
        d={d}
        markerEnd={`url(#${markerId}-${state})`}
        strokeDasharray={state === 'review' ? '4 5' : undefined}
        strokeWidth={highlighted ? 2.25 : 1.5}
        className={cn(
          'fill-none transition-[stroke-width]',
          state === 'allow' ? 'stroke-foreground/25 group-hover/edge:stroke-foreground/45' : 'stroke-muted-foreground/40 group-hover/edge:stroke-muted-foreground/70',
        )}
        pointerEvents="none"
      />
      {state === 'allow' && (
        <path d={d} data-flow="" strokeDasharray={FLOW_DASH} strokeLinecap="round" strokeWidth={3.5} className="fill-none stroke-foreground/70" pointerEvents="none" />
      )}
    </g>
  )
}

/** A horizontal S-curve from (x1, y1) to (x2, y2). */
export function sCurve(x1: number, y1: number, x2: number, y2: number): string {
  const mid = (x1 + x2) / 2
  return `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`
}

const OPERATIONS = [['invoke', 'Send messages and files'], ['read', 'Read sessions and files']] as const

const DIRECTION_LABEL: Record<Direction, (peer: string, self: string) => string> = {
  out: (peer, self) => `${self} → ${peer}`,
  in: (peer, self) => `${peer} → ${self}`,
}

/**
 * Manage a connection: one direction, or both (`directions`). The rules are
 * the page's: out needs a User of both agents; in, a User of this agent can
 * narrow and both are needed to widen. `plain` leaves each direction as its
 * name and its two rules, each rule's value drawn as a settings row's (muted
 * text, no box), for a view that connects and disconnects elsewhere.
 */
export function ConnectionEditor({ model, peer, selfName, directions, plain, blockClassName }: {
  model: ConnectionsModel
  peer: Peer
  selfName: string
  directions: Direction[]
  plain?: boolean
  /** Plain only: the surface of each direction's block of rules, when grey would not show on what it sits on. */
  blockClassName?: string
}) {
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const run = async (direction: Direction, operation: Operation, decision: DecisionOrDefault) => {
    setError(null)
    setSaving(true)
    try {
      await model.change(peer, direction, operation, decision)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className={plain ? 'space-y-4' : 'space-y-3'} data-testid={`connection-editor-${peer.slug}`}>
      {directions.map((direction) => {
        const side = peer[direction]
        const canEdit = direction === 'out' ? peer.canWiden : model.canNarrow
        const locked = (value: DecisionOrDefault): DecisionOrDefault[] =>
          peer.canWiden ? [] : value === 'allow' ? ['allow'] : ['allow', 'default']
        const Arrow = direction === 'out' ? ArrowRight : ArrowLeft
        const control = (operation: Operation) => (
          <PolicyDecisionDropdown
            value={side[operation]}
            inheritedValue={operation === 'invoke' ? side.inheritedInvoke : side.inheritedRead}
            inheritedLabel={plain ? undefined : 'inherited'}
            variant={plain ? 'row' : 'outline'}
            className={plain ? undefined : 'w-52'}
            disabled={!canEdit || saving}
            disabledValues={direction === 'in' ? locked(side[operation]) : []}
            onChange={(next) => void run(direction, operation, next)}
          />
        )
        return (
          <div key={direction} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              {plain ? (
                // Caller, an arrow icon, target: the arrow is the heading's point, so it is drawn, not typed. The heading
                // is a settings group's quiet label; the rule names under it take the grey of their values, so the
                // coloured decision icon is what a row is read by.
                <p className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground" aria-label={DIRECTION_LABEL[direction](peer.name, selfName)}>
                  <span className="truncate">{direction === 'out' ? selfName : peer.name}</span>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{direction === 'out' ? peer.name : selfName}</span>
                </p>
              ) : (
                <p className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
                  <Arrow className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{DIRECTION_LABEL[direction](peer.name, selfName)}</span>
                </p>
              )}
              {!plain && side.effective === 'allow' && canEdit && (
                <Button variant="ghost" size="xs" disabled={saving} onClick={() => void run(direction, 'invoke', disconnectDecision(side))}>
                  Disconnect
                </Button>
              )}
              {!plain && side.effective !== 'allow' && peer.canWiden && (
                <Button variant="ghost" size="xs" disabled={saving} onClick={() => void run(direction, 'invoke', 'allow')}>
                  Connect
                </Button>
              )}
            </div>
            {plain ? (
              // The group's rules share one grey block under its label, as a settings group's rows share a card.
              <div className={cn('rounded-card px-3 py-1', blockClassName ?? 'bg-muted')}>
                {OPERATIONS.map(([operation, label]) => (
                  <div key={operation} className="flex items-center justify-between gap-3">
                    <span className="whitespace-nowrap text-xs text-muted-foreground/70">{label}</span>
                    {control(operation)}
                  </div>
                ))}
              </div>
            ) : OPERATIONS.map(([operation, label]) => (
              <div key={operation} className="flex items-center justify-between gap-3 pl-5">
                <span className="whitespace-nowrap text-xs text-muted-foreground">{label}</span>
                {control(operation)}
              </div>
            ))}
          </div>
        )
      })}
      {error && (
        <p className="flex items-center gap-1.5 text-xs text-destructive" role="alert">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      )}
    </div>
  )
}
