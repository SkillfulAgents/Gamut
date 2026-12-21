import { useSyncExternalStore } from 'react'

/** Each switch changes only this browser's view, across dashboards and mounts. */
function hiddenPreference(key: string) {
  const listeners = new Set<() => void>()
  let fallback: boolean | undefined
  const read = () => {
    if (fallback !== undefined) return fallback
    try { return window.localStorage.getItem(key) === 'true' } catch { return false }
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const setHidden = (hidden: boolean) => {
    try {
      window.localStorage.setItem(key, String(hidden))
      fallback = undefined
    } catch {
      fallback = hidden
    }
    for (const listener of listeners) listener()
  }
  return function useHidden() {
    return [useSyncExternalStore(subscribe, read, () => false), setHidden] as const
  }
}

export const useHideDashboardAgent = hiddenPreference('gamut:dashboard-agent-hidden')
export const useHideTeammateCursors = hiddenPreference('gamut:dashboard-teammate-cursors-hidden')
