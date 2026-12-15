import { serve } from '@hono/node-server'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createMessageProxy, type LlmProxyOptions } from './llm-proxy'

export async function startLlmProxy(options: LlmProxyOptions) {
  const proxy = createMessageProxy(options)
  const key = randomUUID()
  const server = serve({ port: 0, hostname: '127.0.0.1', fetch: async req => {
    if (req.headers.get('authorization') !== `Bearer ${key}` && req.headers.get('x-api-key') !== key) return new Response(null, { status: 401 })
    return proxy.send(req, await req.json())
  } })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test address')
  return {
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: key },
    async close() {
      if ('closeAllConnections' in server) server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
export type LlmProxyHandle = Awaited<ReturnType<typeof startLlmProxy>>
