import { useEffect, useRef, useState } from 'react'
import type { DashboardRequestView } from '@shared/lib/dashboard-requests/schema'

/**
 * How long finished work stays on an open dashboard. The outline and the
 * request's pin say "this is what changed" once, then leave: they are a notice,
 * not a part of the dashboard. Matches the fade in `dashboard-pointing.css`
 * (`dashboard-point-leave`).
 */
export const DASHBOARD_FINISHED_WORK_SHOWN_MS = 4_000

/** When a piece of work ended, as the server's clock had it. A later mark on the same row is later work. */
function finishedAt(request: Pick<DashboardRequestView, 'changed' | 'closedAt'>): number {
  return Math.max(request.changed?.at ?? 0, request.closedAt ?? 0)
}

/**
 * Which finished work this person has already been shown. The server keeps how
 * far they have seen (`seenThrough`, per account, so another device does not
 * show it again); this shows what is newer for a few seconds, then reports it
 * seen through `onSeen`.
 *
 * The time runs whether or not the tab is in front: someone who was elsewhere
 * when the work ended does not need the notice when they come back. It does
 * not run while `open` is false, which is also how the caller holds work that
 * is being read: the full time starts again when they let go.
 */
export function useSeenDashboardWork(
  requests: readonly DashboardRequestView[],
  seenThrough: number,
  open: boolean,
  onSeen: (through: number) => void,
): (request: DashboardRequestView) => boolean {
  // What this view has shown, ahead of the server hearing about it.
  const [shownThrough, setShownThrough] = useState(0)
  const through = Math.max(seenThrough, shownThrough)
  const newest = requests.reduce((latest, request) => (request.status === 'done' ? Math.max(latest, finishedAt(request)) : latest), 0)
  const report = useRef(onSeen)
  report.current = onSeen

  useEffect(() => {
    if (!open || newest <= through) return
    // Restarts when newer work ends meanwhile, so each piece gets its full time.
    const timer = setTimeout(() => {
      setShownThrough(newest)
      report.current(newest)
    }, DASHBOARD_FINISHED_WORK_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [open, newest, through])

  return (request) => request.status === 'done' && finishedAt(request) <= through
}
