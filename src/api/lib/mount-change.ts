import { agentsHoldingDrives } from '@shared/lib/agent-actor'
import { agents } from '@shared/lib/agent-actor/agent-catalog'
import { agentsWithVolume, getMounts, listVolumes } from '@shared/lib/services/mount-service'
import { globalFeed } from '@shared/lib/notifications/global-feed'

type MountRow = Awaited<ReturnType<typeof getMounts>>[number]

async function syncDrives(agentSlug: string, change?: { release?: string[]; restore?: string[] }): Promise<void> {
  await (await agents.require(agentSlug)).container.syncDrives(change)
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
async function heldMounts(options?: { orStarting?: boolean }): Promise<Map<string, MountRow[] | null>> {
  const slugs = await agentsHoldingDrives(options)
  const reads = await Promise.allSettled(slugs.map(slug => getMounts(slug)))
  return new Map(reads.map((read, i) => {
    if (read.status === 'fulfilled') return [slugs[i], read.value]
    console.error(`[volumes] Could not read ${slugs[i]}'s drives:`, read.reason)
    return [slugs[i], null]
  }))
}

/** The agents let these drives go before the change, so their last writes upload while the app still serves them. A change that fails gives them back. */
async function whileReleased<T>(releasing: Map<string, string[]>, change: () => Promise<T>): Promise<T> {
  const settle = async (works: Promise<void>[]) => {
    for (const result of await Promise.allSettled(works)) {
      if (result.status === 'rejected') console.error('[volumes] Could not release or restore a drive on an agent:', result.reason)
    }
  }
  await settle([...releasing].map(([slug, ids]) => syncDrives(slug, { release: ids })))
  try {
    return await change()
  } finally {
    // Done or refused, the released drives leave the list of what to keep out: gone from the agent, or given back.
    await settle([...releasing].map(([slug, ids]) => syncDrives(slug, { restore: ids })))
  }
}

/** Removes one agent's attachment, asking only that agent: no other agent's drives change. */
export async function changeAgentDrive<T>(agentSlug: string, mountId: string, change: () => Promise<T>): Promise<T> {
  const result = await whileReleased(new Map([[agentSlug, [mountId]]]), change)
  globalFeed.publish({ type: 'volume_attention_changed' })
  return result
}

/**
 * Runs a change to drive settings, then syncs each running agent whose
 * drives it changed: a rename, global on or off, a drive gone. Saving the same
 * values, or a change an agent's own attachment overrides, syncs none. The
 * first read includes starts not yet at their drive read, so one that reads
 * during the change is compared too. Only a start that begins during the change reads the drives itself.
 *
 * `removes` picks each agent's drives the change takes away.
 */
export async function changeDrives<T>(change: () => Promise<T>, { accessChanged = false, removes }: { accessChanged?: boolean; removes?: (row: MountRow, agentSlug: string) => boolean } = {}): Promise<T> {
  const before = await heldMounts({ orStarting: true })
  const releasing = new Map([...before].flatMap(([slug, mounts]) => {
    const ids = removes && mounts ? mounts.filter(row => removes(row, slug)).map(row => row.id) : []
    return ids.length > 0 ? [[slug, ids] as const] : []
  }))
  const result = await whileReleased(releasing, change)
  // Older clients refresh their drive lists too. ACL-aware clients also recheck files and sharing.
  globalFeed.publish({ type: 'volume_attention_changed', ...(accessChanged && { accessChanged: true }) })
  const after = await heldMounts()
  const same = (slug: string, mounts: MountRow[]) => JSON.stringify(before.get(slug)) === JSON.stringify(mounts)
  await syncAll([...after].filter(([slug, mounts]) => mounts !== null && before.get(slug) !== null && !releasing.has(slug) && !same(slug, mounts)).map(([slug]) => slug))
  return result
}
