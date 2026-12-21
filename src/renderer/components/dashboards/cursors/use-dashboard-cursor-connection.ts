import { useEffect, useRef } from 'react'
import { getApiBaseUrl } from '@renderer/lib/env'
import { pointerServerMessage, type DashboardPointerEvent } from '@shared/lib/dashboard-pointer/pointer-schema'
import { createDashboardPointerSender, type DashboardPointerSender } from './use-dashboard-pointer-sender'

/** How long the browser waits for the connection to open, and for the server's next ping once it has. */
const OPEN_TIMEOUT_MS = 10_000
const SILENCE_TIMEOUT_MS = 40_000
const RETRY_MAX_MS = 30_000

/**
 * The dashboard's cursor connection. Mounted only for the visible dashboard
 * with another account present, and for that long it keeps trying: a deploy
 * or a short outage drops every socket, and a blocked upgrade costs one
 * attempt every `RETRY_MAX_MS`. A close for lost access is retried too: a
 * session that ran out closes the same way, and the next attempt may carry a
 * new one (the desktop app's proxy renews its own). Never falls back to
 * polling or POST.
 */
export function useDashboardCursorConnection(
  agentSlug: string,
  dashboardSlug: string,
  onReady: (ready: boolean) => void,
  onBatch: (events: DashboardPointerEvent[]) => void,
) {
  const sender = useRef<DashboardPointerSender | null>(null)
  useEffect(() => {
    let disposed = false
    let failures = 0
    let socket: WebSocket | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let silence: ReturnType<typeof setTimeout> | undefined

    function connect() {
      const url =
        getApiBaseUrl().replace(/^http/, 'ws') +
        '/api/agents/' +
        encodeURIComponent(agentSlug) +
        '/dashboards/' +
        encodeURIComponent(dashboardSlug) +
        '/cursors'
      let ws: WebSocket
      try {
        ws = new WebSocket(url)
      } catch {
        return
      }
      socket = ws
      function closeAfter(ms: number) {
        clearTimeout(silence)
        silence = setTimeout(() => ws.close(), ms)
      }
      closeAfter(OPEN_TIMEOUT_MS)
      ws.onmessage = (event) => {
        if (disposed || ws !== socket || ws.readyState !== 1) return
        let frame: unknown
        try {
          frame = JSON.parse(event.data)
        } catch {
          return
        }
        const message = pointerServerMessage.safeParse(frame)
        if (!message.success) return
        const data = message.data
        switch (data.kind) {
          case 'ready':
            if (sender.current) return
            failures = 0
            closeAfter(SILENCE_TIMEOUT_MS)
            sender.current = createDashboardPointerSender((report) => {
              if (ws.readyState === 1) ws.send(JSON.stringify(report))
            })
            onReady(true)
            break
          case 'ping':
            ws.send('pong')
            closeAfter(SILENCE_TIMEOUT_MS)
            break
          case 'batch':
            onBatch(data.events)
            break
        }
      }
      ws.onclose = (event) => {
        if (disposed || ws !== socket) return
        clearTimeout(silence)
        sender.current?.dispose()
        sender.current = null
        onReady(false)
        onBatch([])
        // The server would not take a frame this code sent: the same code would send it again.
        if (event.code === 4400) return
        retry = setTimeout(connect, Math.min(RETRY_MAX_MS, 1000 * 2 ** failures++))
      }
    }
    connect()
    return () => {
      disposed = true
      clearTimeout(silence)
      clearTimeout(retry)
      sender.current?.dispose()
      sender.current = null
      socket?.close()
      onReady(false)
    }
  }, [agentSlug, dashboardSlug, onReady, onBatch])
  return sender
}
