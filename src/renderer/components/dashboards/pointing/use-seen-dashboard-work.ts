import { useEffect, useRef, useState } from 'react'
import type { DashboardRequestView } from '@shared/lib/dashboard-requests/schema'

/**
 * How long finished work stays on the dashboard for a person, counted from
 * when they first have it in front of them. The outline and the request's pin
 * say "this is what changed" once, then leave: they are a notice, not a part
 * of the dashboard. Matches the fade in `dashboard-pointing.css` (`dashboard-point-leave`).
 */
export const DASHBOARD_FINISHED_WORK_SHOWN_MS = 10_000

/** Per browser: it changes only what this person sees. */
const SEEN_KEY = 'gamut:dashboard-work-seen'
/** Newest kept. Rows leave the list after a day, so this is far more than a dashboard holds. */
const SEEN_MAX = 300

/**
 * One finished piece of work, as this person may have seen it. A later mark in
 * the same session is new work on the same row, so it is shown again.
 */
function versionOf(request: Pick<DashboardRequestView, 'id' | 'changed' | 'closedAt'>): string {
  return `${request.id}:${request.changed?.at ?? request.closedAt ?? 0}`
}

function readSeen(): string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? '[]')
    return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

function writeSeen(seen: readonly string[]): void {
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(seen.slice(-SEEN_MAX)))
  } catch {
    // Private mode: it is remembered until the page is closed.
  }
}

/**
 * Which finished work this person has already been shown. Work that is over
 * (`done`) is new to them once; `watching` says the dashboard is on screen, and
 * only then does its time run.
 */
export function useSeenDashboardWork(requests: readonly DashboardRequestView[], watching: boolean): (request: DashboardRequestView) => boolean {
  const [seen, setSeen] = useState<readonly string[]>(readSeen)
  const [tabVisible, setTabVisible] = useState(() => document.visibilityState === 'visible')
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  useEffect(() => {
    const onVisibility = () => setTabVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    const running = timers.current
    if (!watching || !tabVisible) {
      // Not in front of them: nothing counts as shown, and what was counting starts over.
      for (const timer of running.values()) clearTimeout(timer)
      running.clear()
      return
    }
    for (const request of requests) {
      const version = versionOf(request)
      if (request.status !== 'done' || seen.includes(version) || running.has(version)) continue
      running.set(version, setTimeout(() => {
        running.delete(version)
        setSeen((current) => {
          if (current.includes(version)) return current
          const next = [...current, version]
          writeSeen(next)
          return next
        })
      }, DASHBOARD_FINISHED_WORK_SHOWN_MS))
    }
  }, [requests, seen, watching, tabVisible])

  useEffect(() => {
    const running = timers.current
    return () => {
      for (const timer of running.values()) clearTimeout(timer)
      running.clear()
    }
  }, [])

  return (request) => request.status === 'done' && seen.includes(versionOf(request))
}
