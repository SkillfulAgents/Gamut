import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { format } from 'date-fns'
import { ArrowLeft, ArrowRight, ArrowRightLeft, ArrowUpRight, ChevronDown, Loader2, MoreHorizontal, Plus, Search, Settings2, Unlink, X } from 'lucide-react'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { Button } from '@renderer/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@renderer/components/ui/dropdown-menu'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { agentPoliciesQuery } from '@renderer/lib/agent-policies'
import { compactAgo } from '@renderer/lib/last-run'
import { cn } from '@shared/lib/utils/cn'
import { ConnectAgentDialog } from './connect-agent-dialog'
import { ConnectionEditor } from './flow'
import { useAgentConnections, type ConnectionsModel, type ConnectionSide, type Decision, type DecisionOrDefault, type Direction, type Operation, type Peer } from './use-agent-connections'

const SELF_ROW = 56
const ROW = 56
/** The space between cards; the trunk bridges it. */
const GAP = 8
const SELF_AVATAR = 32
/** The trunk's x: under the centre of this agent's avatar (the root card's 1px border, px-3, half the avatar). */
const RAIL_X = 1 + 12 + SELF_AVATAR / 2
/** The least a connector may be, from the page's left edge to an agent's card: it takes whatever room the card leaves. */
const CONNECTOR_W = 160
/** An agent's card: one width for all, against the page's right edge. */
const CARD_W = 400
/** The weight of every line in the tree. */
const RAIL_W = 1.5

const DIRECTIONS = ['in', 'out'] as const

/**
 * The page's one idea: two agents are connected or not, one way or both. Connected means calls that way, and
 * the reading that goes with them, go through without asking; not connected, that a person is asked first. The tree puts this agent on the left of
 * every branch, so an arrow to the right is a call out and one to the left a call in.
 */
const WAYS = [
  { key: 'both', label: 'Both ways', on: { in: true, out: true }, icon: ArrowRightLeft },
  { key: 'in', label: 'Calls in', on: { in: true, out: false }, icon: ArrowLeft },
  { key: 'out', label: 'Calls out', on: { in: false, out: true }, icon: ArrowRight },
  { key: 'off', label: 'Not connected', on: { in: false, out: false }, icon: X },
] as const

type WayKey = typeof WAYS[number]['key']
/** A direction's two rules: may it call, and may it read. */
const RULES = ['invoke', 'read'] as const


/** What a direction's two rules come to today. */
function effects(side: ConnectionSide): Record<Operation, Decision> {
  return { invoke: side.effective, read: side.read === 'default' ? side.inheritedRead : side.read }
}

/** A direction the four ways cannot describe: something is blocked, or reading is allowed where calls are not. */
function isCustomSide(side: ConnectionSide) {
  const { invoke, read } = effects(side)
  return invoke === 'block' || read === 'block' || (invoke !== 'allow' && read === 'allow')
}

/**
 * Which of the four ways a pair is in, or `custom`. A way is a preset of all four rules: a direction that is on
 * allows calls and reading, one that is off asks first for both, and anything else is custom. The pill's popover
 * shows the rules under the ways, so change a rule and the choice follows it.
 */
function stateOf(peer: Peer): WayKey | 'custom' {
  if (DIRECTIONS.some((direction) => isCustomSide(peer[direction]))) return 'custom'
  const on = { in: peer.in.effective === 'allow', out: peer.out.effective === 'allow' }
  const fits = DIRECTIONS.every((direction) => {
    const { invoke, read } = effects(peer[direction])
    return on[direction] ? read === 'allow' : invoke === 'review' && read === 'review'
  })
  if (!fits) return 'custom'
  return on.in && on.out ? 'both' : on.in ? 'in' : on.out ? 'out' : 'off'
}

/** Make a rule ask first: drop the row when what it inherits already asks, else pin Review. */
function askDecision(own: DecisionOrDefault, inherited: Decision): DecisionOrDefault {
  return own !== 'default' && inherited === 'review' ? 'default' : 'review'
}

interface Change { direction: Direction; operation: Operation; from: Decision; to: Decision; save: DecisionOrDefault }

/**
 * The rules to save to bring a pair to one of the four ways, so that it is that way and nothing else. A direction
 * switched on is allowed to call and to read, the reading that goes with calling: an agent follows up on what it
 * asked by reading the session. One switched off asks first for both. (The List view's Connect grants calls only.)
 */
function changesFor(peer: Peer, on: Record<Direction, boolean>): Change[] {
  return DIRECTIONS.flatMap((direction) => {
    const side = peer[direction]
    const now = effects(side)
    return RULES.flatMap((operation): Change[] => {
      const from = now[operation]
      if (on[direction]) return from === 'allow' ? [] : [{ direction, operation, from, to: 'allow', save: 'allow' }]
      if (from === 'review') return []
      return [{ direction, operation, from, to: 'review', save: askDecision(side[operation], inheritedOf(side, operation)) }]
    })
  })
}

/** What a rule inherits: what applies without a rule naming the other agent. */
function inheritedOf(side: ConnectionSide, operation: Operation): Decision {
  return operation === 'invoke' ? side.inheritedInvoke : side.inheritedRead
}

/**
 * The rules to save for Custom's starting point: every rule asks first, and says so itself. Saved as a rule even
 * where that is what the pair would get anyway, because the rule is what there is to find: it keeps the pair
 * listed on the next visit, where a pair with no rule at all is simply not connected.
 */
function customChanges(peer: Peer): Change[] {
  return DIRECTIONS.flatMap((direction) => RULES.flatMap((operation): Change[] => {
    const side = peer[direction]
    return side[operation] === 'review' ? [] : [{ direction, operation, from: effects(side)[operation], to: 'review', save: 'review' }]
  }))
}

/**
 * The rules to save to remove a connection: no rule left between the pair, so it is as an agent never connected.
 * Where what a rule inherits does not ask first, taking the rule away would allow or block instead, so there
 * the rule stays, asking first (`hasRule` does not count it).
 */
function removalChanges(peer: Peer): Change[] {
  return DIRECTIONS.flatMap((direction) => RULES.flatMap((operation): Change[] => {
    const side = peer[direction]
    const save: DecisionOrDefault = inheritedOf(side, operation) === 'review' ? 'default' : 'review'
    return side[operation] === save ? [] : [{ direction, operation, from: effects(side)[operation], to: 'review', save }]
  }))
}

/**
 * The pair as it will be once `changes` are saved. A way is several rules, saved one after another, and each one
 * landing redraws the pair: shown as they land, a tap would step through states nobody chose (Custom, mostly) on
 * its way to the one picked. So while they save, the row is drawn from this.
 */
function withChanges(peer: Peer, changes: Change[]): Peer {
  const next = { ...peer, in: { ...peer.in }, out: { ...peer.out } }
  for (const { direction, operation, to, save } of changes) {
    next[direction][operation] = save
    if (operation === 'invoke') next[direction].effective = to
  }
  return next
}

/** A card's "since when", as the app's search rows say an agent's last activity: "Connected 4m ago"; the date itself is the tooltip. */
function connectedAgo(since: Date): string {
  const ago = compactAgo(since)
  return ago === 'now' ? 'Connected just now' : `Connected ${ago} ago`
}

/** When a caller's rule letting it call `target` was last set, from the caller's policies; null without such a rule. */
function allowedAt(policies: { operation: string; targetAgentSlug: string | null; decision: string; updatedAt: string }[] | undefined, target: string): number | null {
  const row = policies?.find((policy) => policy.operation === 'invoke' && policy.targetAgentSlug === target && policy.decision === 'allow')
  const time = row ? new Date(row.updatedAt).getTime() : NaN
  return Number.isNaN(time) ? null : time
}

const OPENNESS: Record<Decision, number> = { block: 0, review: 1, allow: 2 }

/** When a pill's chevron shows: its row hovered, the pill focused from the keyboard, or its popover open. */
const REVEAL_CHEVRON = 'group-hover/row:ml-1 group-hover/row:w-3 group-hover/row:opacity-100 group-focus-visible/pill:ml-1 group-focus-visible/pill:w-3 group-focus-visible/pill:opacity-100 group-data-[state=open]/pill:ml-1 group-data-[state=open]/pill:w-3 group-data-[state=open]/pill:opacity-100'

/** A card's three-dot button waits for the pointer on its card, the keyboard, or its open menu; where nothing hovers, it shows. */
const REVEAL_MORE = 'group-hover/card:w-7 group-hover/card:opacity-100 focus-visible:w-7 focus-visible:opacity-100 data-[state=open]:w-7 data-[state=open]:opacity-100 [@media(hover:none)]:w-7 [@media(hover:none)]:opacity-100'


/** The gap between the tiles (`gap-1.5`), which the sliding outline steps over. */
const TILE_GAP_REM = 0.375

/**
 * The popover's choices: the three ways of being connected, and Custom for setting each rule yourself. Not
 * connected is not one of them: that is the card's "Remove connection". Custom starts from every rule asking
 * first, so a pair whose rules all ask is Custom's too.
 */
type TileKey = Exclude<WayKey, 'off'> | 'custom'
const WAY_TILES: { key: TileKey; label: string; icon: typeof Settings2 }[] = [
  ...WAYS.flatMap((option) => (option.key === 'off' ? [] : [{ key: option.key, label: option.label, icon: option.icon }])),
  { key: 'custom', label: 'Custom', icon: Settings2 },
]

/**
 * The pill's popover: the ways to choose from, Custom the fourth, and the pair's permissions. A way is a
 * preset of those rules: picking one sets them, and changing a rule moves the choice to whichever way the rules
 * now make, or to Custom when they make none. Picking Custom sets every rule to ask first, the place to start
 * from; on a pair already custom it changes nothing.
 *
 * The panel draws its own surfaces: the ways are a white card of buttons (an icon over its name), and the
 * permissions a grey chin tucked under the card's foot, a little narrower, as if the card sat on it. The chin is
 * always open, headed by the sentence that says what the chosen way means (Custom has none).
 */
function WayTilesPanel({ model, peer, selfName, state, meaning, busy, canSet, onSet }: {
  model: ConnectionsModel
  peer: Peer
  selfName: string
  state: WayKey | 'custom'
  meaning: Record<WayKey | 'custom', string>
  busy: boolean
  canSet: (choice: TileKey) => boolean
  onSet: (choice: TileKey) => void
}) {
  const sentence = state === 'both' ? `${selfName} and ${peer.name} can call each other` : meaning[state]
  const groupLabel = `How ${selfName} and ${peer.name} are connected`
  // Every rule asking first is where Custom starts, so it is Custom's tile that such a pair has chosen.
  const shown = state === 'off' ? 'custom' : state
  const chosen = WAY_TILES.findIndex((tile) => tile.key === shown)
  /** What every drawing of a way shares: its radio semantics, and what picking it does. */
  const choice = (tile: typeof WAY_TILES[number]) => {
    const selected = tile.key === shown
    return {
      type: 'button' as const,
      role: 'radio' as const,
      'aria-checked': selected,
      // Only a choice this person may not make is disabled. While one saves the others stay as they are and ignore
      // taps, so the row of buttons doesn't dim and come back with every choice.
      disabled: !selected && !canSet(tile.key),
      // The chosen tile does nothing: least of all Custom, which would undo the rules that made the pair custom.
      onClick: () => { if (!busy && !selected) onSet(tile.key) },
      'data-testid': `tree-tile-${tile.key}-${peer.slug}`,
    }
  }
  const FOCUS = 'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50'
  return (
    <div className="w-[24rem] max-w-[calc(100vw-2rem)]">
      <div className="relative z-10 rounded-popover border bg-popover p-3 shadow">
        <div role="radiogroup" aria-label={groupLabel} aria-busy={busy} className="relative flex gap-1.5">
          {/* The chosen way's outline is one box that slides between the buttons, each an equal share of the row less the gaps. */}
          <span
            aria-hidden="true"
            className={cn('pointer-events-none absolute left-0 top-0 h-14 rounded-control border border-foreground/50 bg-foreground/[0.06] transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none', chosen < 0 && 'opacity-0')}
            style={{ width: `calc((100% - ${(WAY_TILES.length - 1) * TILE_GAP_REM}rem) / ${WAY_TILES.length})`, transform: `translateX(calc(${Math.max(chosen, 0)} * (100% + ${TILE_GAP_REM}rem)))` }}
          />
          {WAY_TILES.map((tile) => {
            const Icon = tile.icon
            return (
              <button
                key={tile.key}
                {...choice(tile)}
                className={cn(
                  'flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-control border text-[11px] transition-colors', FOCUS,
                  'border-border', tile.key === shown ? 'font-medium text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="max-w-full truncate px-1">{tile.label}</span>
              </button>
            )
          })}
        </div>
      </div>
      {/* The chin starts under the card's foot (the overlap its top padding makes up for) and ends in the popover's own corners. */}
      <div className="mx-1 -mt-3 space-y-4 rounded-b-popover border border-t-0 bg-muted px-3 pb-3.5 pt-7 shadow-sm">
        {/* What the chosen way means heads the rules that make it so. Custom has no one meaning: its rules say it. */}
        {shown !== 'custom' && (
          <p key={state} className="px-1 py-1.5 text-xs font-medium text-foreground duration-300 animate-in fade-in-0 motion-reduce:animate-none" data-testid={`tree-chin-meaning-${peer.slug}`}>{sentence}</p>
        )}
        <ConnectionEditor model={model} peer={peer} selfName={selfName} directions={['in', 'out']} plain blockClassName="bg-background shadow-sm" />
      </div>
    </div>
  )
}

/** Connected in either direction. */
function isConnected(peer: Peer) {
  return peer.in.effective === 'allow' || peer.out.effective === 'allow'
}

/**
 * A rule someone set between the pair, in either direction: what lists an agent that isn't connected (a pair set
 * to Custom, a block). Not an "ask first" over something inherited that doesn't ask: that one is how such a pair
 * is disconnected, and must not keep it listed.
 */
function hasRule(peer: Peer) {
  return DIRECTIONS.some((direction) => RULES.some((operation) => {
    const own = peer[direction][operation]
    return own !== 'default' && !(own === 'review' && inheritedOf(peer[direction], operation) !== 'review')
  }))
}

/** The filter appears once the list is long enough to need one. */
const FILTER_FROM = 8

/** An agent's branch: one line from the trunk to its card, however far that is, the trunk's own line whatever the connection. */
function Branch({ y }: { y: number }) {
  return <line x1={RAIL_X} y1={y} x2="100%" y2={y} strokeWidth={RAIL_W} className="stroke-foreground/30" />
}

/**
 * Prototype D, "Tree": Lanes laid out as a file tree. This agent heads the
 * list, a rail drops from its avatar, and each agent hangs off the rail on one
 * branch. Every agent is its own card, and the lines run outside them. A pill
 * in the middle of each branch says which way calls go (in, out, both), and
 * opens a popover to change it: the ways as tiles, Custom the fourth, and the
 * pair's permissions in a chin under them. Only connected agents are listed;
 * "Connect an agent", in the page's title row, searches the agents and connects the one picked, both ways.
 */
export function TreeView({ agentSlug, titleActions }: {
  agentSlug: string
  /** The page title's actions slot: "Connect an agent" goes there, as other pages' main action does. */
  titleActions: HTMLElement | null
}) {
  const model = useAgentConnections(agentSlug)
  const navigate = useNavigate()
  // When each connection was made. A rule keeps the time it was last set, and a caller's rules come with its own
  // policies: this agent's (already fetched for the model, so this shares that request) say when its calls out
  // were allowed, and each calling agent's say when its calls in were. A prototype's way of asking: one request
  // per calling agent, where the page's inbound list could carry the time itself.
  const ownPolicies = useQuery(agentPoliciesQuery(agentSlug))
  const callers = useMemo(() => model.peers.filter((peer) => peer.in.invoke === 'allow').map((peer) => peer.slug), [model.peers])
  // A caller this person may not open answers 403: its card then shows no date, without a retry (a query's failure is silent).
  const callerPolicies = useQueries({ queries: callers.map((slug) => ({ ...agentPoliciesQuery(slug), retry: false })) })
  /** Since when the pair has been connected: the earlier of the two directions' allows. Null when no rule says (an allow that is only inherited). */
  const connectedSince = (peer: Peer): Date | null => {
    const times = [
      allowedAt(ownPolicies.data?.policies, peer.slug),
      allowedAt(callerPolicies[callers.indexOf(peer.slug)]?.data?.policies, agentSlug),
    ].filter((time): time is number => time !== null)
    return times.length > 0 ? new Date(Math.min(...times)) : null
  }
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  // The row whose connection is open (its pill's popover): held here so the row's card can open it too.
  const [openRow, setOpenRow] = useState<string | null>(null)
  // The pair whose way is being saved, as it will be when the saves land: see `withChanges`.
  const [pending, setPending] = useState<Peer | null>(null)
  // Agents connected or switched off during this visit stay listed, so a row
  // doesn't vanish under the pointer when its last lane goes off.
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set())
  // The agents connected from here during this visit, oldest first. The list is by name, so on the next visit
  // these fall back into it by name.
  const [added, setAdded] = useState<readonly string[]>([])
  const [connectOpen, setConnectOpen] = useState(false)

  useEffect(() => {
    setKept(new Set())
    setAdded([])
  }, [agentSlug])

  const keep = (slug: string) => setKept((prev) => (prev.has(slug) ? prev : new Set(prev).add(slug)))

  // An agent with a rule of the pair's own is listed too: someone set it, where "not connected" is only the lack of one.
  const listed = useMemo(() => model.peers.filter((peer) => isConnected(peer) || hasRule(peer) || kept.has(peer.slug)), [model.peers, kept])
  const rows = useMemo(() => listed
    .filter((peer) => !filter || peer.name.toLowerCase().includes(filter.toLowerCase()))
    // By name (then slug, for agents that share one), so a row keeps its place when a lane is switched. An agent
    // connected during this visit goes last instead, newest at the bottom.
    .sort((a, b) => {
      const [ia, ib] = [added.indexOf(a.slug), added.indexOf(b.slug)]
      if (ia !== ib) return ia === -1 ? -1 : ib === -1 ? 1 : ia - ib
      return a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug)
    }), [listed, filter, added])
  const candidates = useMemo(() => model.peers.filter((peer) => !listed.includes(peer)), [model.peers, listed])
  const selfName = model.self?.name ?? 'This agent'
  const connected = model.peers.filter(isConnected).length

  if (model.isLoading) {
    return <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
  }

  /** Save a set of rule changes for a pair, drawn at once as it will be (`withChanges`). */
  const apply = async (peer: Peer, changes: Change[]) => {
    if (changes.length === 0) return
    keep(peer.slug)
    setBusy(`set:${peer.slug}`)
    setPending(withChanges(peer, changes))
    try {
      for (const { direction, operation, save } of changes) await model.change(peer, direction, operation, save)
    } finally {
      // Each save resolves once its queries have refetched, so the pair itself is what was drawn by now.
      setPending(null)
      setBusy(null)
    }
  }

  /** What a tile saves: a way's rules, or Custom's starting point. */
  const tileChanges = (peer: Peer, choice: TileKey) => (
    choice === 'custom' ? customChanges(peer) : changesFor(peer, WAYS.find((option) => option.key === choice)?.on ?? WAYS[0].on)
  )

  /**
   * May this person save these changes? Calls out are the caller's rule, which needs a User of both agents.
   * Calls in, a User of this agent can narrow; opening them further needs both, and so does taking away a rule
   * that asks or blocks, which could open them.
   */
  const permitted = (peer: Peer, changes: Change[]) => changes.every(({ direction, operation, from, to, save }) => {
    if (direction === 'out' || OPENNESS[to] > OPENNESS[from]) return peer.canWiden
    if (save === 'default' && peer[direction][operation] !== 'allow') return peer.canWiden
    return model.canNarrow
  })

  /** Remove a connection: no rule left between the pair (`removalChanges`), and its row gone at once. */
  const remove = async (peer: Peer) => {
    await apply(peer, removalChanges(peer))
    setKept((prev) => { const next = new Set(prev); next.delete(peer.slug); return next })
    setAdded((prev) => prev.filter((slug) => slug !== peer.slug))
  }

  const connect = async (peer: Peer) => {
    setAdded((prev) => (prev.includes(peer.slug) ? prev : [...prev, peer.slug]))
    setConnectOpen(false)
    // Both ways, the pill's first choice: which way calls go is changed there.
    await apply(peer, changesFor(peer, WAYS[0].on))
  }

  // Root card's bottom edge to the last agent's branch, where the tree ends in an L: every card is a fixed height.
  const trunkLength = GAP + (rows.length - 1) * (ROW + GAP) + ROW / 2

  return (
    <div className="space-y-3" data-testid="tree-view">
      {/* The page's main action, in its title row; it opens the app's search, for agents alone. */}
      {titleActions && createPortal(
        <Button size="sm" disabled={busy !== null} onClick={() => setConnectOpen(true)} data-testid="tree-connect">
          <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Connect an agent
        </Button>,
        titleActions,
      )}
      <ConnectAgentDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        selfName={selfName}
        candidates={candidates}
        onConnect={(peer) => void connect(peer)}
      />
      {listed.length >= FILTER_FROM && (
        <div className="flex justify-end">
          <div className="relative w-48">
            <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <Input placeholder="Filter agents..." value={filter} onChange={(e) => setFilter(e.target.value)} className="h-7 pl-6 text-xs" />
          </div>
        </div>
      )}

      {/* Each agent is its own card, all one width, against the page's right edge (under the title's action); the root spans the page. The trunk and the branches run between them, each branch as long as the room left. */}
      <div className="relative">
        {/* The root: this agent. The trunk drops from under its avatar. */}
        <div className="flex items-center gap-2.5 rounded-card border bg-background px-3 shadow-sm" style={{ height: SELF_ROW }} data-testid="tree-root">
          {model.self && <AgentAvatar agent={model.self} size={SELF_AVATAR} still />}
          <p className="min-w-0 flex-1 truncate text-sm font-medium">{selfName}</p>
          {/* How many it is connected to, at the row's far end: the tree's summary, not a second line under the name. */}
          <p className="shrink-0 pr-1 text-xs text-muted-foreground" data-testid="tree-root-count">
            {connected === 0 ? 'Not connected to any agent' : `Connected to ${connected} ${connected === 1 ? 'agent' : 'agents'}`}
          </p>
        </div>

        {/* The trunk: one line from under the root card to the last branch, the same line as every branch. */}
        {rows.length > 0 && (
        <svg className="pointer-events-none absolute left-0 overflow-visible" style={{ top: SELF_ROW }} width={RAIL_X + 2} height={trunkLength} aria-hidden="true">
          <path d={`M ${RAIL_X} 0 L ${RAIL_X} ${trunkLength}`} className="fill-none stroke-foreground/30" strokeWidth={RAIL_W} />
        </svg>
        )}

        <div className="flex flex-col" style={{ gap: GAP, marginTop: GAP }}>
          {rows.map((saved) => {
            const peer = pending?.slug === saved.slug ? pending : saved
            const state = stateOf(peer)
            // The pill says what the popover's tiles say: one of the three ways, or Custom, which every rule asking
            // first is too.
            const current = WAYS.find((option) => option.key === state && option.key !== 'off')
            const CurrentIcon = current?.icon ?? Settings2
            // What each way means for this pair: the head of the popover's chin, and the pill's tooltip.
            const meaning = {
              both: 'These agents can call each other',
              in: `Only ${peer.name} can call ${selfName}`,
              out: `Only ${selfName} can call ${peer.name}`,
              off: `Calls between ${selfName} and ${peer.name} ask you first`,
              custom: `${selfName} and ${peer.name} have custom permissions`,
            }
            // From the saved pair: a way still being saved has no rule, and so no time, yet.
            const since = isConnected(peer) ? connectedSince(saved) : null
            const open = openRow === peer.slug
            const onOpenChange = (next: boolean) => setOpenRow(next ? peer.slug : null)
            // A press on the row's own card is the card's to answer (it closes what it opened), not a press outside.
            const keepForCard = (event: Event) => {
              if (event.target instanceof Element && event.target.closest(`[data-tree-card="${peer.slug}"]`)) event.preventDefault()
            }
            // The pill: the same button whichever way it opens.
            const pill = (
              <button
                type="button"
                disabled={busy !== null}
                className="group/pill absolute top-1/2 flex h-7 min-w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border bg-background px-1.5 shadow-sm transition-colors hover:bg-accent"
                style={{ left: `calc(50% + ${RAIL_X / 2}px)` }}
                aria-label={`${selfName} and ${peer.name}: ${(current?.label ?? 'Custom').toLowerCase()}`}
                title={state === 'both' ? `${selfName} and ${peer.name} can call each other` : meaning[state]}
                data-testid={`tree-way-${peer.slug}`}
              >
                {/* Keyed by the way, so a new one fades in where the old one was. */}
                <CurrentIcon key={current?.key ?? 'custom'} className={cn('h-4 w-4 duration-200 animate-in fade-in-0 zoom-in-75 motion-reduce:animate-none', (state === 'off' || state === 'custom') && 'text-muted-foreground')} aria-hidden="true" />
                {/* The chevron waits for the pointer (on the pill or anywhere on its row), the keyboard, or the open popover. */}
                <ChevronDown className={cn('ml-0 h-3 w-0 text-muted-foreground opacity-0 transition-[width,margin,opacity] duration-150', REVEAL_CHEVRON)} aria-hidden="true" />
              </button>
            )
            return (
              <div key={peer.slug} className="group/row flex items-stretch" style={{ height: ROW }} data-testid={`tree-row-${peer.slug}`}>
                {/* One branch from the trunk to the card, and on it the pill that says which way calls go. */}
                <div className="relative min-w-0 flex-1" style={{ minWidth: CONNECTOR_W }}>
                  <svg className="absolute inset-0 h-full w-full overflow-visible" aria-hidden="true">
                    <Branch y={ROW / 2} />
                  </svg>
                  <Popover open={open} onOpenChange={onOpenChange}>
                    <PopoverTrigger asChild>{pill}</PopoverTrigger>
                    {/* The panel draws its own surfaces (a card and its chin), so the popover is only where they go. */}
                    <PopoverContent align="start" className="w-auto max-w-[calc(100vw-2rem)] border-0 bg-transparent p-0 shadow-none" onOpenAutoFocus={(e) => e.preventDefault()} onInteractOutside={keepForCard} data-testid={`tree-tiles-${peer.slug}`}>
                      <WayTilesPanel
                        model={model}
                        peer={peer}
                        selfName={selfName}
                        state={state}
                        meaning={meaning}
                        busy={busy !== null}
                        canSet={(choice) => permitted(peer, tileChanges(peer, choice))}
                        onSet={(choice) => void apply(peer, tileChanges(peer, choice))}
                      />
                    </PopoverContent>
                  </Popover>
                </div>

                <div className="group/card flex min-w-0 flex-initial items-center rounded-card border bg-background pr-2 shadow-sm transition-colors hover:bg-accent/50" style={{ width: CARD_W }}>
                  {/* The card opens what the pill opens, where the pill opens it: one way into a connection, two places to press. */}
                  <button
                    type="button"
                    className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-l-card py-2.5 pl-3 pr-2 text-left"
                    aria-label={`Connection between ${selfName} and ${peer.name}`}
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    onClick={() => setOpenRow(open ? null : peer.slug)}
                    data-tree-card={peer.slug}
                    data-testid={`tree-card-${peer.slug}`}
                  >
                    <AgentAvatar agent={peer} size={28} still />
                    {/* The name alone: which way calls go is the pill's to say. */}
                    <span className="min-w-0 flex-1 truncate text-xs font-medium">{peer.name}</span>
                    {/* Since when, at the card's far end as the root's count is at its own. */}
                    {since && (
                      <span className="shrink-0 text-[11px] text-muted-foreground" title={format(since, 'PPp')} data-testid={`tree-card-since-${peer.slug}`}>
                        {connectedAgo(since)}
                      </span>
                    )}
                  </button>
                  {/* The card's own menu: what to do with the agent, apart from how it is connected. Its button takes no room until it shows, so what is at the card's end moves over for it. */}
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className={cn('flex h-7 w-0 shrink-0 items-center justify-center overflow-hidden rounded-control text-muted-foreground opacity-0 transition-[width,opacity,color,background-color] duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-reduce:transition-none', REVEAL_MORE)}
                        aria-label={`More for ${peer.name}`}
                        data-testid={`tree-card-more-${peer.slug}`}
                      >
                        <MoreHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-44">
                      <DropdownMenuItem
                        disabled={!peer.canOpen}
                        onSelect={() => void navigate({ to: '/agents/$slug', params: { slug: peer.slug } })}
                        data-testid={`tree-card-open-${peer.slug}`}
                      >
                        <ArrowUpRight className="mr-2 h-4 w-4" aria-hidden="true" />
                        Go to this agent
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive focus:bg-destructive/10 focus:text-destructive"
                        disabled={busy !== null || !permitted(saved, removalChanges(saved))}
                        onSelect={() => void remove(saved)}
                        data-testid={`tree-card-remove-${peer.slug}`}
                      >
                        <Unlink className="mr-2 h-4 w-4" aria-hidden="true" />
                        Remove connection
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>

                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
