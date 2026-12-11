import { useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { Search } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import { HighlightMatch } from '@renderer/components/ui/highlight-match'
import { ResultRow, ResultSection, lastActive } from '@renderer/components/search/search-dialog'
import { useAgents, type ApiAgent } from '@renderer/hooks/use-agents'
import type { Peer } from './use-agent-connections'

function time(date: ApiAgent['lastActivityAt']): number {
  return date ? new Date(date).getTime() : 0
}

interface Candidate { peer: Peer; agent: ApiAgent }

type KeyHandler = (event: KeyboardEvent) => void

/**
 * "Connect an agent": the app's search, for agents alone. The same box, field, sections and rows as the global
 * search (SearchDialog), whose row components it draws with, and the same keys: the arrows move the selection and
 * Enter takes it. What it lists is the agents not yet connected, the most recently active first, and what picking
 * one does is connect it. Which way calls go is not asked here: that is the connection's pill, afterwards.
 */
export function ConnectAgentDialog({ open, onOpenChange, selfName, candidates, onConnect }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  selfName: string
  /** The agents not yet connected. */
  candidates: Peer[]
  onConnect: (peer: Peer) => void
}) {
  // The keys are handled on the dialog's content element by the palette inside it, which knows the rows.
  const keyHandler = useRef<KeyHandler | null>(null)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* The global search's box: 640 by 560 (less only when the window is), top-anchored on a phone. */}
      <DialogContent
        className="search-anim flex h-[560px] max-w-[640px] flex-col gap-0 overflow-hidden p-0 top-4 translate-y-0 mt-[env(safe-area-inset-top)] md:top-[50%] md:-translate-y-1/2 md:mt-0 [&>button]:top-6 [&>button]:right-5 md:[&>button]:hidden"
        onKeyDown={(event) => keyHandler.current?.(event)}
        aria-label={`Connect an agent to ${selfName}`}
        data-testid="tree-connect-dialog"
      >
        <DialogTitle className="sr-only">Connect an agent to {selfName}</DialogTitle>
        <DialogDescription className="sr-only">Find an agent by name and connect it</DialogDescription>
        <ConnectPalette candidates={candidates} onConnect={onConnect} keyHandler={keyHandler} />
      </DialogContent>
    </Dialog>
  )
}

/** The field and the results. Mounted with the dialog's content, so every open starts from an empty field. */
function ConnectPalette({ candidates, onConnect, keyHandler }: {
  candidates: Peer[]
  onConnect: (peer: Peer) => void
  keyHandler: RefObject<KeyHandler | null>
}) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  // The rows are the global search's, which draw an agent from the agents list (its avatar's state, its last activity).
  const { data: agents } = useAgents({ poll: false })

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])

  const trimmed = query.trim()
  const matching = useMemo<Candidate[]>(() => {
    const bySlug = new Map((agents ?? []).map((agent) => [agent.slug, agent]))
    const needle = trimmed.toLowerCase()
    return candidates
      .flatMap((peer) => { const agent = bySlug.get(peer.slug); return agent ? [{ peer, agent }] : [] })
      .filter(({ peer }) => !needle || peer.name.toLowerCase().includes(needle))
      .sort((a, b) => time(b.agent.lastActivityAt) - time(a.agent.lastActivityAt) || a.peer.name.localeCompare(b.peer.name))
  }, [agents, candidates, trimmed])
  // Connecting takes a User of both agents: the ones this person only views are listed apart, and can't be picked.
  const connectable = useMemo(() => matching.filter(({ peer }) => peer.canWiden), [matching])
  const locked = useMemo(() => matching.filter(({ peer }) => !peer.canWiden), [matching])

  useEffect(() => {
    setActiveIndex((index) => (connectable.length === 0 ? 0 : Math.min(index, connectable.length - 1)))
  }, [connectable.length])

  // Keep the selection in view as the arrows move it. Not on mount: nothing has moved.
  const shownIndex = useRef(activeIndex)
  useEffect(() => {
    if (shownIndex.current === activeIndex) return
    shownIndex.current = activeIndex
    listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const handleKeyDown: KeyHandler = (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((index) => (connectable.length === 0 ? 0 : (index + 1) % connectable.length))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((index) => (connectable.length === 0 ? 0 : (index - 1 + connectable.length) % connectable.length))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const picked = connectable[activeIndex]
      if (picked) onConnect(picked.peer)
    }
  }
  useImperativeHandle(keyHandler, () => handleKeyDown)

  return (
    <>
      <div className="flex shrink-0 items-center gap-4 pb-3 pl-6 pr-12 pt-5 md:pr-6">
        <Search className="h-[18px] w-[18px] shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveIndex(0) }}
          placeholder="Search agents..."
          className="min-w-0 flex-1 bg-transparent text-lg outline-none placeholder:text-muted-foreground/60"
          data-testid="tree-connect-input"
        />
      </div>
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3" data-testid="tree-connect-results">
        {matching.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-muted-foreground">
            {trimmed ? 'No matches found' : 'Every agent is connected'}
          </div>
        ) : (
          <>
            {/* Only agents are listed, so the list needs no heading to say so. */}
            {connectable.length > 0 && (
              <div role="group" aria-label="Agents" className="mt-2 space-y-0.5">
                {connectable.map(({ peer, agent }, index) => (
                  <ResultRow
                    key={peer.slug}
                    index={index}
                    active={activeIndex === index}
                    agent={agent}
                    title={<HighlightMatch text={peer.name} query={trimmed} />}
                    subtitle={lastActive(agent.lastActivityAt)}
                    onSelect={() => onConnect(peer)}
                    onActivate={setActiveIndex}
                    data-testid={`tree-connect-${peer.slug}`}
                  />
                ))}
              </div>
            )}
            <ResultSection label="You need User access to connect these" count={locked.length}>
              {locked.map(({ peer, agent }) => (
                <div key={peer.slug} className="pointer-events-none opacity-50" aria-disabled="true">
                  <ResultRow
                    index={-1}
                    active={false}
                    agent={agent}
                    title={<HighlightMatch text={peer.name} query={trimmed} />}
                    subtitle={lastActive(agent.lastActivityAt)}
                    onSelect={() => {}}
                    onActivate={() => {}}
                    data-testid={`tree-connect-locked-${peer.slug}`}
                  />
                </div>
              ))}
            </ResultSection>
          </>
        )}
      </div>
    </>
  )
}
