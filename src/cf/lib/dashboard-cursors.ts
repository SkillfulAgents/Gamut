import type { WorkerWebSocket } from 'cloudflare:workers'
import { admitCursors, serveCursors } from '../../main/dashboard-cursor-socket'
import { WebSocket } from '../build/shims/ws'

export async function upgradeCursors(request: Request): Promise<Response> {
  // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- the Worker receives an absolute URL
  const url = new URL(request.url)
  // A copy: the connection checks access again with these long after this request has been answered.
  const admission = await admitCursors(url.pathname, new Headers(request.headers), url.host)
  if ('status' in admission) return new Response(null, { status: admission.status })
  const [client, server] = Object.values(new WebSocketPair()) as [WorkerWebSocket, WorkerWebSocket]
  await serveCursors(WebSocket.accepted(server), admission)
  return new Response(null, { status: 101, webSocket: client } as ResponseInit)
}
