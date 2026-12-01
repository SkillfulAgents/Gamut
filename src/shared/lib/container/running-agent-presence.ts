import { z } from 'zod'
import { appState, defineNamespace } from '@shared/lib/app-state'
import { serializeByKey } from '@shared/lib/utils/keyed-queue'

/** Each actor owns its entry. Polling clients only need to know whether there is one. */
const running = defineNamespace({
  name: 'runtime:running',
  consistency: 'strong',
  schema: z.literal(true),
  expiry: { ttlMs: null, onUpdate: 'keep' },
})

export function hasReportedRunningAgent(): Promise<boolean> {
  return appState().hasAny(running)
}

export async function reportAgentRunning(slug: string, isRunning: boolean): Promise<void> {
  const state = appState()
  const key = running.key(slug)
  // A stop, restart or deletion can follow a previous observation before its write returns.
  await serializeByKey(key.path, async () => {
    if (isRunning) await state.set(key, true)
    else await state.delete(key)
  })
}
