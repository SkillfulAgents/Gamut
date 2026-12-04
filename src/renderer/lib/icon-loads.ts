import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'

/**
 * What this window has learned about loading remote icon URLs: which loaded and which failed.
 * Every site icon on screen shares it, so a host whose `/favicon.ico` 404'd is not asked again
 * by the next card, and a row that can show only some of its icons can put the ones that load
 * first. It lasts for the window's lifetime only and is bounded. An evicted URL is simply tried again.
 */
export type IconOutcome = 'loaded' | 'failed'

const MAX_REMEMBERED = 1000
const outcomes = new Map<string, IconOutcome>()
const probing = new Set<string>()
const listeners = new Map<string, Set<() => void>>()

export function iconOutcome(href: string): IconOutcome | undefined {
  return outcomes.get(href)
}

export function recordIconOutcome(href: string, outcome: IconOutcome): void {
  if (outcomes.get(href) === outcome) return
  outcomes.delete(href)
  outcomes.set(href, outcome)
  if (outcomes.size > MAX_REMEMBERED) {
    const oldest = outcomes.keys().next().value
    if (oldest !== undefined) outcomes.delete(oldest)
  }
  listeners.get(href)?.forEach((notify) => notify())
}

/** Load an icon off-screen to learn whether it loads. One request per URL, however many ask. */
function probe(href: string): void {
  if (outcomes.has(href) || probing.has(href)) return
  probing.add(href)
  const img = new Image()
  const settle = (outcome: IconOutcome) => {
    probing.delete(href)
    recordIconOutcome(href, outcome)
  }
  img.onload = () => settle('loaded')
  img.onerror = () => settle('failed')
  img.src = href
}

/**
 * The first of a page's icon candidates that loads: its URL; null once every candidate has
 * failed; undefined while one is still being tried.
 */
export function firstLoadedIcon(candidates: readonly string[]): string | null | undefined {
  for (const href of candidates) {
    const outcome = outcomes.get(href)
    if (outcome === 'loaded') return href
    if (outcome === undefined) return undefined
  }
  return null
}

/**
 * Try a page's candidates in order, one at a time: the next is requested only once the one
 * before it has failed, so a page whose first icon loads costs one request. `notify` runs on
 * every outcome recorded for any of them.
 */
function watchCandidates(candidates: readonly string[], notify: () => void): () => void {
  const advance = () => {
    const next = candidates.find((href) => outcomes.get(href) !== 'failed')
    if (next !== undefined && !outcomes.has(next)) probe(next)
  }
  const onOutcome = () => {
    advance()
    notify()
  }
  for (const href of candidates) {
    let set = listeners.get(href)
    if (!set) listeners.set(href, (set = new Set()))
    set.add(onOutcome)
  }
  advance()
  return () => {
    for (const href of candidates) {
      const set = listeners.get(href)
      set?.delete(onOutcome)
      if (set?.size === 0) listeners.delete(href)
    }
  }
}

const PENDING = '?'
const NONE = '-'

/**
 * For each page, the first of its icon candidates that loads (see {@link firstLoadedIcon}),
 * starting the requests that answer it and re-rendering as they settle. Lists are compared by
 * value, so callers may rebuild them every render.
 */
export function useLoadedIcons(lists: readonly (readonly string[])[]): (string | null | undefined)[] {
  // Hold the lists until their value changes, so a list rebuilt every render keeps one subscription.
  const key = JSON.stringify(lists)
  const [watched, setWatched] = useState({ key, lists })
  if (watched.key !== key) setWatched({ key, lists })
  const subscribe = useCallback(
    (notify: () => void) => {
      const stops = watched.lists.map((list) => watchCandidates(list, notify))
      return () => stops.forEach((stop) => stop())
    },
    [watched],
  )
  // A string snapshot keeps the value stable between outcomes. Every entry is non-empty, so ''
  // means no lists. Hrefs come from URL.toString(), which never leaves a raw newline in its
  // output, so a newline cannot split one entry into two.
  const getSnapshot = () =>
    lists
      .map((list) => {
        const icon = firstLoadedIcon(list)
        return icon === undefined ? PENDING : icon === null ? NONE : icon
      })
      .join('\n')
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return useMemo(
    () =>
      snapshot === ''
        ? []
        : snapshot.split('\n').map((entry) => (entry === PENDING ? undefined : entry === NONE ? null : entry)),
    [snapshot],
  )
}
