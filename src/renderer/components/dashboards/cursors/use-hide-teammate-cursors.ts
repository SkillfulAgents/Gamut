import { useCallback, useSyncExternalStore } from 'react'

/** Per browser, for every dashboard, as the switch for the agent is (`gamut:dashboard-agent-hidden`). */
export const TEAMMATE_CURSORS_HIDDEN_KEY = 'gamut:dashboard-teammate-cursors-hidden'
const listeners = new Set<() => void>()
/** What was last chosen in this window, for when storage cannot be read or written (private mode, a blocked origin). */
let chosen: boolean | null = null

function read(): boolean {
  if (chosen !== null) return chosen
  try { return window.localStorage.getItem(TEAMMATE_CURSORS_HIDDEN_KEY) === 'true' } catch { return false }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Whether this person has hidden teammates' cursors on dashboards, and the
 * switch for it. It changes only what you see: your own cursor is still shown
 * to others. Kept on this device, since it is a way of looking, not a fact
 * about the account. The control is in the dashboard header's eye menu, next
 * to the switch for the agent.
 */
export function useHideTeammateCursors(): [hidden: boolean, setHidden: (hidden: boolean) => void] {
  const hidden = useSyncExternalStore(subscribe, read, () => false)
  const setHidden = useCallback((next: boolean) => {
    chosen = next
    try {
      window.localStorage.setItem(TEAMMATE_CURSORS_HIDDEN_KEY, String(next))
    } catch { /* kept for this window only */ }
    for (const listener of [...listeners]) listener()
  }, [])
  return [hidden, setHidden]
}

/** Test seam: forgets the choice made in this window. */
export function _resetHideTeammateCursorsForTest(): void {
  chosen = null
}
