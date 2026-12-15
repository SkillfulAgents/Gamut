import { useEffect, useRef } from 'react'
import { getApiBaseUrl } from '@renderer/lib/env'
import {
  DASHBOARD_POINTER_STREAM_EVENT,
  dashboardPointerEventSchema,
  type DashboardPointerEvent,
} from '@shared/lib/dashboard-pointer/pointer-schema'

/**
 * While `enabled`, follows the pointers of everyone on one dashboard and hands
 * each valid event to `onEvent`. The stream carries the data itself, not a hint
 * to refetch, and the server replays nothing: each time the stream opens
 * (`onOpen`: the first time and after every reconnect) what was known before
 * may have ended unheard, and the cursors come back with their owners' next
 * move or keepalive.
 */
export function useDashboardPointerStream({ agentSlug, dashboardSlug, enabled, onEvent, onOpen }: {
  agentSlug: string
  dashboardSlug: string
  enabled: boolean
  onEvent: (event: DashboardPointerEvent) => void
  onOpen: () => void
}): void {
  const latest = useRef({ onEvent, onOpen })
  useEffect(() => { latest.current = { onEvent, onOpen } })

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return
    const source = new EventSource(`${getApiBaseUrl()}/api/agents/${encodeURIComponent(agentSlug)}/dashboards/${encodeURIComponent(dashboardSlug)}/live`)
    const onPointer = (event: Event) => {
      let payload: unknown
      try { payload = JSON.parse((event as MessageEvent<string>).data) } catch { return }
      const parsed = dashboardPointerEventSchema.safeParse(payload)
      if (parsed.success) latest.current.onEvent(parsed.data)
    }
    // The server's first event on every connection.
    const onReady = () => latest.current.onOpen()
    source.addEventListener(DASHBOARD_POINTER_STREAM_EVENT, onPointer)
    source.addEventListener('ready', onReady)
    return () => {
      source.removeEventListener('ready', onReady)
      source.removeEventListener(DASHBOARD_POINTER_STREAM_EVENT, onPointer)
      source.close()
    }
  }, [agentSlug, dashboardSlug, enabled])
}
