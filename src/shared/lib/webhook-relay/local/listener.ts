/**
 * The local relay's HTTP listener: its own port, apart from the app's API, so
 * an operator exposes only the webhook routes to the internet (through a
 * reverse proxy, a load balancer or a tunnel) and never the app itself.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { getRequestListener } from '@hono/node-server'
import { background } from '@shared/lib/background'

export interface WebhookListener {
  /** Where it is listening; the port is the one the OS gave when 0 was asked for. */
  readonly host: string
  readonly port: number
  close(): Promise<void>
}

export interface ListenOptions {
  host: string
  port: number
  /** Answers one request that reached the listener: the relay's own routes. It makes no request itself. */
  handle(request: Request): Promise<Response>
}

/** Senders get a few seconds to send a request, so a slow one can't hold sockets open. */
const REQUEST_TIMEOUT_MS = 30_000
const HEADERS_TIMEOUT_MS = 15_000

export type ListenForWebhooks = (options: ListenOptions) => Promise<WebhookListener>

export const listenForWebhooks: ListenForWebhooks = async ({ host, port, handle }) => {
  const answer = getRequestListener((request) => handle(request), {
    // The app's own server decides the process's Request and Response.
    overrideGlobalObjects: false,
    errorHandler: (error) => {
      console.warn('[WebhookRelay] Listener failed to answer a request:', error)
      return new Response(JSON.stringify({ message: 'Webhook processing failed' }), {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    },
  })
  const server: Server = createServer((incoming, outgoing) => {
    background(answer(incoming, outgoing), { name: 'webhook-relay.answer-request' })
  })
  server.requestTimeout = REQUEST_TIMEOUT_MS
  server.headersTimeout = HEADERS_TIMEOUT_MS

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      resolve()
    })
  })
  server.on('error', (error) => console.warn('[WebhookRelay] Listener error:', error))
  const address = server.address() as AddressInfo

  return {
    host: address.address,
    port: address.port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      // Keep-alive sockets would hold close() open until they time out.
      server.closeAllConnections()
    }),
  }
}
