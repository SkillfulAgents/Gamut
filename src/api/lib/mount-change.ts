import { agentsHoldingDrives } from '@shared/lib/agent-actor'
import { agents } from '@shared/lib/agent-actor/agent-catalog'
import { agentsWithVolume, getMounts, listVolumes } from '@shared/lib/services/mount-service'
import { globalFeed } from '@shared/lib/notifications/global-feed'


async function syncDrives(agentSlug: string): Promise<void> {
  await (await agents.require(agentSlug)).container.syncDrives()
}

/** A running agent mounts the change at once. Every window shows the change. */
export async function afterMountChange(agentSlug: string): Promise<void> {
  globalFeed.publish({ type: 'volume_attention_changed' })
  await syncDrives(agentSlug)
}

/** One agent that can't be synced doesn't undo the change. */
async function syncAll(slugs: string[]): Promise<void> {
  const results = await Promise.allSettled(slugs.map(slug => syncDrives(slug)))
  for (const result of results) {
    if (result.status === 'rejected') console.error('[volumes] Could not bring an agent the changed drives:', result.reason)
  }
}

/** A drive's source changed under every running agent that has it, a start past its drive read included. A stopped one picks it up at its next start. */
export async function afterVolumeChange(volumeId: string): Promise<void> {
  globalFeed.publish({ type: 'volume_attention_changed' })
  try {
    const holding = new Set(await agentsHoldingDrives())
    await syncAll((await agentsWithVolume(volumeId)).filter(slug => holding.has(slug)))
  } catch (error) {
    console.error('[volumes] Could not find the agents a drive change reached:', error)
  }
}

/** A reconnected account can bring back a drive a running agent started without. Reading the agents' drives again tells them. */
export async function recheckAgentDrives(): Promise<void> {
  await Promise.all((await agentsHoldingDrives()).map((slug) => listVolumes(slug)))
}

/** Each agent's drives, or null for one that could not be read, which is then left out rather than the rest. */
async function heldMounts(options?: { orStarting?: boolean }): Promise<Map<string, string | null>> {
  const slugs = await agentsHoldingDrives(options)
  const reads = await Promise.allSettled(slugs.map(async slug => JSON.stringify(await getMounts(slug))))
  return new Map(reads.map((read, i) => {
    if (read.status === 'fulfilled') return [slugs[i], read.value]
    console.error(`[volumes] Could not read ${slugs[i]}'s drives:`, read.reason)
    return [slugs[i], null]
  }))
}

/**
 * Runs a change to drive settings, then syncs each running agent whose
 * drives it changed: a rename, global on or off, a drive gone. Saving the same
 * values, or a change an agent's own attachment overrides, syncs none. The
 * first read includes starts not yet at their drive read, so one that reads
 * during the change is compared too. Only a start that begins during the change reads the drives itself.
 */
export async function changeDrives<T>(change: () => Promise<T>, { accessChanged = false } = {}): Promise<T> {
  const before = await heldMounts({ orStarting: true })
  const result = await change()
  // Older clients refresh their drive lists too. ACL-aware clients also recheck files and sharing.
  globalFeed.publish({ type: 'volume_attention_changed', ...(accessChanged && { accessChanged: true }) })
  const after = await heldMounts()
  await syncAll([...after].filter(([slug, mounts]) => mounts !== null && before.get(slug) !== null && before.get(slug) !== mounts).map(([slug]) => slug))
  return result
}
