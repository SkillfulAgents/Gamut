import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { appState, defineNamespace } from '../app-state'

// The SDK can send its first request before the host receives the new session ID.
const launches = defineNamespace({
  name: 'llm:launch', consistency: 'strong', schema: z.string().min(1),
  expiry: { ttlMs: 60_000, onUpdate: 'keep' },
})

export async function issueLaunch(agent: string, connection: string) {
  const launch = randomUUID()
  await appState().set(launches.key(agent, 'pending', launch), connection)
  return launch
}

export async function bindLaunch(agent: string, launch: string, session: string) {
  const pending = await appState().consume(launches.key(agent, 'pending', launch))
  if (!pending.consumed) return false
  const result = await appState().insertIfAbsent(launches.key(agent, 'session', session), pending.entry.value)
  return result.inserted
}

export async function launchingConnection(agent: string, session: string) {
  return (await appState().get(launches.key(agent, 'session', session)))?.value
}
