import { z } from 'zod'
import { platformVolumeIdSchema } from '@shared/lib/volumes/volume-config-schema'

/** A deployment shares only the Gamut drive identity and upkeep metadata. Never its credentials or agent permissions. */
export const sharedBrainSchema = z.object({
  platformId: platformVolumeIdSchema,
  name: z.string().min(1),
  sources: z.array(z.string()),
  cron: z.string().nullable(),
  paused: z.boolean(),
  lastRunAt: z.iso.datetime().nullable(),
})
export const brainDiscoverySchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('no-brain') }),
  z.object({ state: z.literal('unsupported') }),
  z.object({ state: z.literal('found'), brain: sharedBrainSchema }),
])

const desktopBrainSchema = sharedBrainSchema.extend({
  deploymentUrl: z.url(),
  orgId: z.string().min(1),
  memberId: z.string().min(1),
})
export type DesktopBrain = z.infer<typeof desktopBrainSchema>

// Metadata may change between discovery and connecting. Never follow the deployment to a replacement drive.
export function sameCloudDrive(a: DesktopBrain, b: DesktopBrain): boolean {
  return a.platformId === b.platformId && a.deploymentUrl === b.deploymentUrl && a.orgId === b.orgId && a.memberId === b.memberId
}

const readersSchema = z.object({
  everyAgent: z.boolean(),
  agents: z.array(z.string().min(1)),
})
export type BrainReaders = z.infer<typeof readersSchema>

/** The local id changes on reconnect so an old mount, drawer or request cannot address the new connection. */
export const CLOUD_BRAIN_PREFIX = 'cloud-brain-'
export const cloudBrainConnectionSchema = readersSchema.extend({
  id: z.string().startsWith(CLOUD_BRAIN_PREFIX),
  revision: z.number().int().nonnegative(),
  brain: desktopBrainSchema,
})
export type CloudBrainConnection = z.infer<typeof cloudBrainConnectionSchema>

const expected = cloudBrainConnectionSchema.pick({ id: true, revision: true })
export const brainChangeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('connect'), brain: desktopBrainSchema, readers: readersSchema }),
  expected.extend({ action: z.literal('update'), readers: readersSchema }),
  expected.extend({ action: z.literal('disconnect') }),
])
export type BrainChange = z.infer<typeof brainChangeSchema>

export type CloudBrainDiscovery =
  | { state: 'no-brain' | 'unsupported' | 'unreachable' | 'no-workspace' | 'unavailable' }
  | { state: 'not-running'; status: 'starting' | 'asleep' | 'error' }
  | { state: 'found'; brain: DesktopBrain }

export type CloudBrainView = CloudBrainConnection & { previewId: string }

export interface CloudBrainApi {
  discover(): Promise<CloudBrainDiscovery>
  read(): Promise<CloudBrainView | null>
  change(request: BrainChange): Promise<CloudBrainView | null>
}

export function readsCloudBrain(readers: BrainReaders, slug: string): boolean {
  return readers.everyAgent || readers.agents.includes(slug)
}
