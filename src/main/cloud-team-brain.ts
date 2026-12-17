import { randomUUID } from 'node:crypto'
import { runWithRequestUser } from '@shared/lib/platform-attribution'
import { changeDrives } from '../api/lib/mount-change'
import {
  CLOUD_BRAIN_PREFIX, brainChangeSchema, brainDiscoverySchema, cloudBrainConnectionSchema, sameCloudDrive,
  type CloudBrainDiscovery, type CloudBrainView, type DesktopBrain,
} from '@shared/lib/config/cloud-team-brain-schema'
import { getSettings, updateSettings, type AppSettings } from '@shared/lib/config/settings'
import { brainView, connectedBrain, sameBrainAccount } from '@shared/lib/services/cloud-brain-drive'
import { getCloudWorkspace } from '@shared/lib/services/cloud-workspace-service'
import { PlatformMountableVolume } from '@shared/lib/volumes/platform-mountable-volume'
import { hasPlatformDrive } from '@shared/lib/services/volume-service'
import type { CloudEndpoint } from './api-target'

type Endpoint = () => Promise<CloudEndpoint | null>

function sameWorkspace(settings: Readonly<AppSettings>, brain: DesktopBrain) {
  const workspace = settings.cloudWorkspace
  return sameBrainAccount(settings, brain) && workspace?.memberId === brain.memberId &&
    workspace.orgId === brain.orgId && workspace.deploymentUrl.replace(/\/+$/, '') === brain.deploymentUrl
}

/** Only main constructs the proxy URL. A 404 from an older deployment says nothing about whether it has a brain. */
export async function discoverCloudBrain(endpoint: Endpoint): Promise<CloudBrainDiscovery> {
  const status = await getCloudWorkspace()
  if (status.discoveryFailed || !status.available) return { state: 'unreachable' }
  if (!status.found) {
    switch (status.status) {
      case 'pending':
      case 'deploying': return { state: 'not-running', status: 'starting' }
      case 'destroying':
      case 'destroyed': return { state: 'not-running', status: 'asleep' }
      case 'error': return { state: 'not-running', status: 'error' }
      case null: return { state: 'no-workspace' }
      default: return { state: 'unreachable' }
    }
  }
  if (!status.hasValidToken || !status.orgId) return { state: 'unreachable' }
  const cloud = await endpoint()
  const { platformAuth } = await getSettings()
  if (!cloud || !platformAuth?.memberId || platformAuth.orgId !== status.orgId ||
      status.deploymentUrl?.replace(/\/+$/, '') !== cloud.deploymentUrl) return { state: 'unreachable' }
  try {
    const response = await fetch(`${cloud.baseUrl}/api/team-brain/share`, { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return { state: response.status === 403 || response.status === 404 ? 'unavailable' : 'unreachable' }
    const result = brainDiscoverySchema.parse(await response.json())
    if (result.state !== 'found') return result
    const brain = { ...result.brain, deploymentUrl: cloud.deploymentUrl, orgId: status.orgId, memberId: platformAuth.memberId }
    const current = await getSettings()
    if (current.platformAuth?.token !== platformAuth.token || !sameWorkspace(current, brain)) return { state: 'unreachable' }
    return { state: 'found', brain }
  } catch {
    // Never put a fetch error containing the keyed URL in an IPC error or a log.
    return { state: 'unreachable' }
  }
}

export async function readCloudBrain(): Promise<CloudBrainView | null> {
  return brainView(await connectedBrain())
}

/** Re-discover at Connect. Neither stale UI nor an IPC argument can pick a different drive for the agents. */
async function verifyDrive(expected: DesktopBrain, endpoint: Endpoint): Promise<DesktopBrain> {
  const result = await discoverCloudBrain(endpoint)
  if (result.state !== 'found' || !sameCloudDrive(result.brain, expected)) {
    throw new Error('The cloud Team Brain changed or is unavailable. Go back and check again.')
  }
  const { brain } = result
  if (await hasPlatformDrive(brain.platformId)) {
    throw new Error('This Gamut drive is already on this computer. Remove it in Settings → Drives before connecting read only.')
  }
  const volume = new PlatformMountableVolume(randomUUID(), 'Team Brain', { volumeId: brain.platformId })
  // IPC has no HTTP middleware. Use the same member context as a local Authenticated() drive request.
  const health = await runWithRequestUser('local', () => volume.health())
  if (health.kind !== 'directory') throw new Error('Could not open the Team Brain drive.')
  return brain
}

export async function changeCloudBrain(input: unknown, endpoint: Endpoint): Promise<CloudBrainView | null> {
  const request = brainChangeSchema.parse(input)
  const connection = request.action === 'connect' ? cloudBrainConnectionSchema.parse({
    id: CLOUD_BRAIN_PREFIX + randomUUID(), revision: 0, brain: await verifyDrive(request.brain, endpoint), ...request.readers,
  }) : null
  const { after } = await changeDrives(() => updateSettings((draft, current) => {
    if (connection) {
      if (current.teamBrain || current.cloudTeamBrain || !sameWorkspace(current, connection.brain)) {
        throw new Error('Team Brain or your account changed. Reopen Team Brain and try again.')
      }
      draft.cloudTeamBrain = connection
      return
    }
    const previous = current.cloudTeamBrain
    if (request.action === 'connect' || !previous || previous.id !== request.id ||
        previous.revision !== request.revision || !sameBrainAccount(current, previous.brain)) {
      throw new Error('This connection changed. Check the current settings and try again.')
    }
    if (request.action === 'disconnect') delete draft.cloudTeamBrain
    else draft.cloudTeamBrain = cloudBrainConnectionSchema.parse({ ...previous, ...request.readers, revision: previous.revision + 1 })
  }), { accessChanged: true })
  return brainView(after.cloudTeamBrain ?? null)
}
