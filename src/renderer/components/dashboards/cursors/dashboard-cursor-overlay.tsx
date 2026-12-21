import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { cn } from '@shared/lib/utils'
import { agentAvatarAccent } from '@shared/lib/types/agent-avatar-orbs'
import type { DashboardLocateItem } from '@shared/lib/dashboard-inspect-schema'
import { DASHBOARD_POINTER_SEND_INTERVAL_MS, type DashboardPointerAnchor, type DashboardPointerSender } from '@shared/lib/dashboard-pointer/pointer-schema'
import { scrollDashboardTo, useDashboardAnchorBoxes, useDashboardFramePointer, type DashboardAnchorBoxes } from '../comments/dashboard-frame'
import { CURSOR_NAME_ON_ARRIVAL_MS, cursorsToDraw, looksToDraw, type CursorRoster } from './cursor-roster'
import './dashboard-cursors.css'

/** How near your pointer must be to a teammate's arrow to count as resting on it, in px from the arrow's middle. */
export const CURSOR_HOVER_RADIUS_PX = 18
/** Resting on an arrow this long shows its name. */
export const CURSOR_HOVER_SHOW_MS = 150
/** The name goes this long after you leave the arrow. */
export const CURSOR_HOVER_HIDE_MS = 300

const ARROW_WIDTH = 16
const ARROW_HEIGHT = 19
/** The tip is the path's first point, at the origin: the arrow points at exactly the spot it is placed on. */
const ARROW_PATH = 'M0 0 L0 13.6 L3.7 10.3 L6.1 15.7 L8.4 14.7 L6 9.4 L11 9.4 Z'
/** An edge chip stays this far inside the layer's sides. */
const EDGE_CHIP_INSET_PX = 48

/** The one color that stands for a person outside their avatar: their stored colorway's rim, as an agent's cursor uses its own. */
function accentOf(sender: DashboardPointerSender): string {
  return agentAvatarAccent(sender.avatarColor)
}

function firstNameOf(sender: DashboardPointerSender): string {
  return sender.name.trim().split(/\s+/)[0] || 'Someone'
}

/** Where an anchor is in this window, in the frame's CSS pixels (which are the layer's: it covers the frame). */
interface Spot {
  x: number
  y: number
  /** `above` and `below`: scrolled out of view, toward that edge. */
  where: 'in' | 'above' | 'below'
}

/** An anchor the page is asked about, with the page of the dashboard it was made on. */
interface AskedAnchor extends DashboardLocateItem {
  route: string
}

function asked(key: string, anchor: DashboardPointerAnchor): AskedAnchor {
  return { key, ...anchor }
}

/**
 * Where each anchor the page found is in this window. Worked out from the
 * anchors the answer is for, not the newest list: a cursor that has moved
 * since stays where it was drawn until the page says where it is now. An
 * anchor of another page of the dashboard, or one the page cannot find, has
 * no spot and is not drawn.
 */
function spotsOf(located: DashboardAnchorBoxes<AskedAnchor>): ReadonlyMap<string, Spot> {
  const spots = new Map<string, Spot>()
  for (const anchor of located.anchors) {
    const found = located.boxes.get(anchor.key)
    if (!found || anchor.route !== located.route) continue
    const x = found.rect.x + found.rect.width * anchor.fx
    const y = found.rect.y + found.rect.height * anchor.fy
    spots.set(anchor.key, { x, y, where: found.inView ? 'in' : y < 0 ? 'above' : 'below' })
  }
  return spots
}

/**
 * Whose arrow your own pointer is resting on. Not a DOM hover: the layer takes
 * no pointer events, so the page reports your pointer and it is compared with
 * each arrow's middle. The name comes up after a short rest and goes a little
 * after you leave, so passing over an arrow does not flash it.
 */
function useHoveredCursor(frameRef: RefObject<HTMLIFrameElement | null>, spots: ReadonlyMap<string, Spot>, cursorKeys: readonly string[]): string | null {
  const [hovered, setHovered] = useState<string | null>(null)
  const state = useRef<{ own: { x: number; y: number } | null; candidate: string | null; shown: string | null; show: ReturnType<typeof setTimeout> | null; hide: ReturnType<typeof setTimeout> | null }>(
    { own: null, candidate: null, shown: null, show: null, hide: null },
  )
  const latest = useRef({ spots, cursorKeys })
  latest.current = { spots, cursorKeys }

  const evaluate = useRef(() => {
    const at = state.current
    let nearest: string | null = null
    let nearestDistance = CURSOR_HOVER_RADIUS_PX
    if (at.own) {
      for (const key of latest.current.cursorKeys) {
        const spot = latest.current.spots.get(key)
        if (!spot || spot.where !== 'in') continue
        const distance = Math.hypot(at.own.x - (spot.x + ARROW_WIDTH / 2), at.own.y - (spot.y + ARROW_HEIGHT / 2))
        if (distance <= nearestDistance) { nearest = key; nearestDistance = distance }
      }
    }
    if (nearest === at.candidate) return
    at.candidate = nearest
    if (at.show !== null) { clearTimeout(at.show); at.show = null }
    if (nearest !== null) {
      // Back on the arrow whose name is up: it stays.
      if (nearest === at.shown && at.hide !== null) { clearTimeout(at.hide); at.hide = null }
      if (nearest !== at.shown) {
        at.show = setTimeout(() => {
          at.show = null
          if (at.hide !== null) { clearTimeout(at.hide); at.hide = null }
          at.shown = nearest
          setHovered(nearest)
        }, CURSOR_HOVER_SHOW_MS)
      }
      return
    }
    if (at.shown !== null && at.hide === null) {
      at.hide = setTimeout(() => {
        at.hide = null
        at.shown = null
        setHovered(null)
      }, CURSOR_HOVER_HIDE_MS)
    }
  })

  // Only while there is an arrow to rest on.
  useDashboardFramePointer(frameRef, cursorKeys.length > 0, {
    onPointer: (pointer) => {
      state.current.own = pointer.at ? { x: pointer.at.x, y: pointer.at.y } : null
      evaluate.current()
    },
  })
  useEffect(() => () => {
    const at = state.current
    if (at.show !== null) clearTimeout(at.show)
    if (at.hide !== null) clearTimeout(at.hide)
    state.current = { own: null, candidate: null, shown: null, show: null, hide: null }
  }, [])

  // An arrow that moves under your resting pointer, or away from it, counts too.
  useEffect(() => { evaluate.current() }, [spots, cursorKeys])

  return hovered
}

function Arrow({ fill }: { fill: string }) {
  return (
    <svg width={ARROW_WIDTH} height={ARROW_HEIGHT} viewBox={`0 0 ${ARROW_WIDTH} ${ARROW_HEIGHT}`} overflow="visible" className="dashboard-cursor-arrow" aria-hidden>
      <path d={ARROW_PATH} fill={fill} stroke="#ffffff" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  )
}

const CURSOR_TIMING = { '--cursor-glide': `${DASHBOARD_POINTER_SEND_INTERVAL_MS}ms` } as CSSProperties
const NAME_ON_ARRIVAL: CSSProperties = { animationDuration: `${CURSOR_NAME_ON_ARRIVAL_MS}ms` }

interface DashboardCursorOverlayProps {
  /** Without what has run out (`pruneCursorRoster`). */
  roster: CursorRoster
  /** The time `roster` is drawn at: the owner's clock, which moves on at the roster's deadlines. */
  now: number
  frameRef: RefObject<HTMLIFrameElement | null>
  /** Changes each time the frame loads a document. */
  frameLoads: number
  /** The person followed an edge chip to where a teammate points. */
  onFollowed?: () => void
}

/**
 * Teammates' cursors over a dashboard: an arrow in each person's color where
 * they point, their name when the arrow arrives, calls for a look or is
 * hovered, a chip at the edge for one pointing outside your view, and the
 * "look here" ring. Laid over the frame and taking no click from it.
 *
 * The page is asked where every anchor is (`useDashboardAnchorBoxes`); the app
 * never reads the frame. Mount it only on a loaded page, keyed by the frame's
 * load: what an earlier document answered is not where things are on this one.
 */
export function DashboardCursorOverlay({ roster, now, frameRef, frameLoads, onFollowed }: DashboardCursorOverlayProps) {
  const cursors = useMemo(() => cursorsToDraw(roster, now), [roster, now])
  const looks = useMemo(() => looksToDraw(roster, now), [roster, now])
  const anchors = useMemo(() => [
    ...cursors.map(cursor => asked(cursor.key, cursor.anchor)),
    ...looks.map(look => asked(look.id, look.anchor)),
  ], [cursors, looks])
  const located = useDashboardAnchorBoxes(frameRef, anchors, frameLoads)
  const spots = useMemo(() => spotsOf(located), [located])
  const cursorKeys = useMemo(() => cursors.map(cursor => cursor.key), [cursors])
  const hovered = useHoveredCursor(frameRef, spots, cursorKeys)

  return (
    <div className="dashboard-cursor-layer" style={CURSOR_TIMING} data-testid="dashboard-cursors">
      {cursors.map(cursor => {
        const spot = spots.get(cursor.key)
        if (!spot) return null
        const name = firstNameOf(cursor.sender)
        if (spot.where !== 'in') {
          const below = spot.where === 'below'
          const Icon = below ? ArrowDown : ArrowUp
          return (
            <button
              key={cursor.key}
              type="button"
              className={cn('dashboard-cursor-edge-chip', below ? 'dashboard-cursor-edge-chip-below' : 'dashboard-cursor-edge-chip-above')}
              style={{ left: `clamp(${EDGE_CHIP_INSET_PX}px, ${Math.round(spot.x)}px, calc(100% - ${EDGE_CHIP_INSET_PX}px))` }}
              onClick={() => {
                scrollDashboardTo(frameRef.current, cursor.anchor.selector)
                onFollowed?.()
              }}
              aria-label={`${cursor.sender.name || 'Someone'} is pointing outside your view. Scroll there`}
              data-testid="dashboard-cursor-edge-chip"
              data-cursor-key={cursor.key}
            >
              <span className="dashboard-cursor-edge-dot" style={{ background: accentOf(cursor.sender) }}><Icon className="h-3 w-3" strokeWidth={3} /></span>
              {name}
            </button>
          )
        }
        return (
          <span
            key={cursor.key}
            className={cn('dashboard-cursor', cursor.idle && 'dashboard-cursor-idle')}
            style={{ transform: `translate(${spot.x}px, ${spot.y}px)` }}
            // The header's faces say who is here; an arrow's place means nothing without sight of the page.
            aria-hidden
            data-testid="dashboard-cursor"
            data-cursor-key={cursor.key}
            data-idle={cursor.idle ? 'true' : undefined}
          >
            <Arrow fill={accentOf(cursor.sender)} />
            {/* Keyed by the arrival: the name's few seconds start when it is drawn, here, for each one.
                So they never run out unseen, on a page still loading or for an arrow not yet in view. */}
            <span
              key={cursor.arrivedAt}
              className={cn('dashboard-cursor-label', hovered === cursor.key && 'dashboard-cursor-label-hovered')}
              style={NAME_ON_ARRIVAL}
              data-testid="dashboard-cursor-name"
              data-hovered={hovered === cursor.key ? 'true' : undefined}
            >
              {name}
            </span>
          </span>
        )
      })}
      {looks.map(look => {
        const spot = spots.get(look.id)
        if (!spot || spot.where !== 'in') return null
        return (
          <span key={look.id} className="dashboard-cursor-look" style={{ transform: `translate(${spot.x}px, ${spot.y}px)` }} aria-hidden data-testid="dashboard-cursor-look">
            <span style={{ borderColor: accentOf(look.sender) }} />
          </span>
        )
      })}
    </div>
  )
}
