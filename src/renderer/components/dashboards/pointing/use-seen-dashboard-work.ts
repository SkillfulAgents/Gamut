import { useEffect, useRef, useState } from 'react'
import type { DashboardRequestView } from '@shared/lib/dashboard-requests/schema'

/**
 * How long finished work stays on an open dashboard once it is drawn and
 * nobody is reading it. The outline and the request's pin say "this is what
 * changed" once, then leave: they are a notice, not a part of the dashboard.
 * Matches the fade in `dashboard-pointing.css` (`dashboard-point-leave-a`, `-b`).
 */
export const DASHBOARD_FINISHED_WORK_SHOWN_MS = 4_000

/** When a piece of work ended, as the server's clock had it. A later mark on the same row is later work. */
export function dashboardWorkFinishedAt(request: Pick<DashboardRequestView, 'changed' | 'closedAt'>): number {
  return Math.max(request.changed?.at ?? 0, request.closedAt ?? 0)
}

interface SeenDashboardWorkOptions {
  /** How far the account has been shown this dashboard's finished work, from the server (another device counts). */
  seenThrough: number
  /**
   * The latest finished work that is drawn on the page right now, as when it
   * ended; 0 when none is. Work that is not drawn (the frame is loading, its
   * element is on another page or out of view) is not being shown, so its
   * time does not run.
   */
  drawnThrough: number
  /** False while the person is reading it, or the frame is not showing a loaded page. */
  running: boolean
  onSeen: (through: number) => void
}

/**
 * Which finished work this person has already been shown. What is newer than
 * `seenThrough` and drawn stays for a few seconds, then is hidden and reported
 * through `onSeen`.
 *
 * `showing` changes each time those few seconds start (again): whatever is
 * easing out restarts with them, so the fade and the removal cannot drift
 * apart. The time runs whether or not the tab is in front: someone who was
 * elsewhere when the work ended does not need the notice when they come back.
 */
export function useSeenDashboardWork({ seenThrough, drawnThrough, running, onSeen }: SeenDashboardWorkOptions): {
  seen: (request: DashboardRequestView) => boolean
  showing: number
} {
  // What this view has shown, ahead of the server hearing about it.
  const [shownThrough, setShownThrough] = useState(0)
  const [showing, setShowing] = useState(0)
  const through = Math.max(seenThrough, shownThrough)
  const report = useRef(onSeen)
  report.current = onSeen

  useEffect(() => {
    if (!running || drawnThrough <= through) return
    setShowing((count) => count + 1)
    const timer = setTimeout(() => {
      setShownThrough(drawnThrough)
      report.current(drawnThrough)
    }, DASHBOARD_FINISHED_WORK_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [running, drawnThrough, through])

  return { seen: (request) => request.status === 'done' && dashboardWorkFinishedAt(request) <= through, showing }
}
