import type { QueryClient } from '@tanstack/react-query'
import { apiFetch } from './api'
import { MAX_PRESENCE_BATCH_SIZE, presenceBatchResponseSchema, type PresentPerson } from '@shared/lib/presence/presence-schema'

type PendingRead = {
  agentSlug: string
  signal: AbortSignal
  resolve: (here: PresentPerson[]) => void
  reject: (error: unknown) => void
}

async function fetchBatch(requests: PendingRead[]) {
  const controller = new AbortController()
  const abortIfUnused = () => {
    if (requests.every(request => request.signal.aborted)) controller.abort()
  }
  for (const request of requests) request.signal.addEventListener('abort', abortIfUnused)
  try {
    const response = await apiFetch('/api/agents/presence/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentSlugs: [...new Set(requests.map(request => request.agentSlug))] }),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error('Could not load who is here')
    const results = presenceBatchResponseSchema.parse(await response.json())
    for (const request of requests) {
      if (request.signal.aborted) continue
      const result = results[request.agentSlug]
      if (result?.status === 200) request.resolve(result.here)
      else request.reject(new Error(`Could not load who is here (${result?.status ?? 'missing result'})`))
    }
  } catch (error) {
    for (const request of requests) request.reject(error)
  } finally {
    for (const request of requests) request.signal.removeEventListener('abort', abortIfUnused)
  }
}

/**
 * One request for every agent whose presence is asked for in the same tick.
 * The route answers several agents at once, like the members roster's
 * (agent-members-loader.ts), and this is its one caller. Today a page reads
 * one agent (the one whose session, dashboard or home is open), so a request
 * carries one slug.
 */
function createLoader() {
  let pending: PendingRead[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  return (agentSlug: string, signal: AbortSignal): Promise<PresentPerson[]> => new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    pending.push({
      agentSlug,
      signal,
      resolve: here => {
        signal.removeEventListener('abort', onAbort)
        resolve(here)
      },
      reject: error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    })
    timer ??= setTimeout(() => {
      const requests = pending.filter(request => !request.signal.aborted)
      pending = []
      timer = undefined
      for (let start = 0; start < requests.length; start += MAX_PRESENCE_BATCH_SIZE) {
        void fetchBatch(requests.slice(start, start + MAX_PRESENCE_BATCH_SIZE))
      }
    }, 0)
  })
}

// Scoped to the cache, so sign-out drops pending reads with it.
const loaders = new WeakMap<QueryClient, ReturnType<typeof createLoader>>()
export function loadAgentPresence(client: QueryClient, agentSlug: string, signal: AbortSignal) {
  let loader = loaders.get(client)
  if (!loader) {
    loader = createLoader()
    loaders.set(client, loader)
  }
  return loader(agentSlug, signal)
}
