import { captureException, captureMessage } from '@shared/lib/error-reporting'
import type { ContainerClient } from './types'
import { volumeStopResponseSchema, volumeSyncResponseSchema } from './volume-stop-schema'
import type { ContainerVolume } from '@shared/lib/types/mount'

// Each drive waits up to 10 s to mount, then 10 s to read its index, drives side by side. A removal drains up to
// 15 s in a post that mounts nothing. With the 20 s wait for a first copy before them, a sync whose posts answer
// stays under the 60 s cut cloud puts on the request that made it. A post that times out marks the agent for a restart.
const SYNC_TIMEOUT_MS = 30_000

/** The agent gets 15s to stop writers/drain and 3s to preserve its cache. This
 * hook always returns: pending uploads must never veto stop/delete/restart. */
export async function prepareVolumeStop(client: Pick<ContainerClient, 'fetch'>, agentId: string): Promise<void> {
  const signal = AbortSignal.timeout(20_000)
  let abort = () => {}
  const timeout = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    await Promise.race([timeout, (async () => {
      const response = await client.fetch('/volumes/prepare-stop', { method: 'POST', signal })
      if (response.status === 404) return // Older images retain their existing shutdown behavior.
      if (!response.ok) throw new Error(`Volume preparation returned ${response.status}`)
      const result = volumeStopResponseSchema.parse(await response.json())
      if (!result.drained || result.recoveryErrors > 0) {
        captureMessage('Volume uploads unfinished at stop; workspace recovery required', {
          level: 'warning', tags: { component: 'volumes', operation: 'stop-recovery' },
          extra: { agentId, ...result },
        })
      }
    })()])
  } catch (error) {
    // The cache lives in the workspace even if the API cannot move it into the
    // recovery folder. Report the failed handshake and use normal runtime stop.
    captureException(error, {
      tags: { component: 'volumes', operation: 'prepare-stop' },
      extra: { agentId, recoveryDirectory: '.volume-cache' },
    })
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** The container answered a drive sync with an error, so asking again gets the same. */
export class DriveSyncRefusedError extends Error {
  constructor(readonly status: number) {
    super(`Drive sync returned ${status}`)
  }
}

/** Sends a running container the drives it should hold. Returns the ids it has mounted. A `quiet` step tells no session: a later sync completes its change. */
export async function syncVolumes(client: Pick<ContainerClient, 'fetch'>, agentId: string, volumes: ContainerVolume[], leave: string[], quiet = false): Promise<string[]> {
  const response = await client.fetch('/volumes/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ volumes, leave, ...(quiet && { quiet }) }),
    signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
  })
  const answer = response.ok ? volumeSyncResponseSchema.safeParse(await response.json().catch(() => null)) : null
  if (!answer?.success) throw new DriveSyncRefusedError(response.status)
  const { volumes: mounted, ...recovery } = answer.data
  if (recovery.recovered > 0 || recovery.recoveryErrors > 0) {
    captureMessage('Volume uploads unfinished at removal; workspace recovery required', {
      level: 'warning', tags: { component: 'volumes', operation: 'remove-recovery' },
      extra: { agentId, ...recovery },
    })
  }
  return mounted
}

