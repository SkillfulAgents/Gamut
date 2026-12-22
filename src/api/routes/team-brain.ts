import { and, eq } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { agentConnectedAccounts, connectedAccounts } from '@shared/lib/db/schema'
import { getTeamBrain } from '@shared/lib/config/settings'
import { sharedBrainSchema } from '@shared/lib/config/cloud-team-brain-schema'
import { getMounts } from '@shared/lib/services/mount-service'
import { isPublicVolume } from '@shared/lib/services/volume-service'
import { listPendingScheduledTasks } from '@shared/lib/services/scheduled-task-service'
import { storedPlatformVolumeConfigSchema } from '@shared/lib/volumes/volume-config-schema'
import { Hono } from 'hono'
import { z } from 'zod'
import { BRAIN_UPKEEP_NAME, TEAM_BRAIN_LOCATION_IDS, teamBrainChoicesSchema } from '@shared/lib/config/team-brain-schema'
import { Authenticated, IsAdmin, getReadableAgentIds } from '../middleware/auth'
import { claimSetup, dropSetup, markReady, readSetupView, saveSetup, TeamBrainSetupError } from '../lib/team-brain-setup'

const setupIdSchema = z.string().min(1)

const saveBodySchema = teamBrainChoicesSchema.partial().extend({
  setupId: setupIdSchema,
  agent: z.object({ slug: z.string().min(1).nullable(), replaces: z.string().nullable() }).strict().optional(),
  drive: z.object({
    volumeId: z.string().min(1).nullable(),
    location: z.enum(TEAM_BRAIN_LOCATION_IDS).nullable(),
    replaces: z.string().nullable(),
  }).strict().optional(),
}).strict()

const setupIdBodySchema = z.object({ setupId: setupIdSchema }).strict()

// Admins set up Team Brain, as they make drives global. The set-up itself runs through the app's own routes; these
// hold its claim (see team-brain-setup.ts).
const routes = new Hono()
routes.use('*', Authenticated())

// A member can discover only a ready brain they can open. A missing endpoint (older deployment) is distinct
// from this endpoint successfully answering that the workspace has no brain.
routes.get('/share', async (c) => {
  const brain = await getTeamBrain()
  if (!brain) return c.json({ state: 'no-brain' })
  if (!(await getReadableAgentIds(c, [brain.agentSlug])).has(brain.agentSlug) || !(await isPublicVolume(brain.volumeId))) {
    return c.json({ error: 'Forbidden' }, 403)
  }
  const volume = (await getMounts(brain.agentSlug)).find(mount => mount.volumeId === brain.volumeId)
  if (!volume) return c.json({ error: 'Drive unavailable' }, 403)
  if (volume.type !== 'platform') return c.json({ state: 'unsupported' })
  const { volumeId: platformId } = storedPlatformVolumeConfigSchema.parse(volume.config)
  const [tasks, accounts] = await Promise.all([
    listPendingScheduledTasks(brain.agentSlug),
    db.selectDistinct({ toolkit: connectedAccounts.toolkitSlug }).from(agentConnectedAccounts)
      .innerJoin(connectedAccounts, eq(connectedAccounts.id, agentConnectedAccounts.connectedAccountId))
      .where(and(eq(agentConnectedAccounts.agentSlug, brain.agentSlug), eq(connectedAccounts.status, 'active'))).all(),
  ])
  const upkeep = tasks.find(task => task.name === BRAIN_UPKEEP_NAME)
  return c.json({ state: 'found', brain: sharedBrainSchema.parse({
    platformId, name: volume.volumeName, sources: accounts.map(a => a.toolkit),
    cron: upkeep?.scheduleExpression ?? null, paused: upkeep?.status === 'paused',
    lastRunAt: upkeep?.lastExecutedAt?.toISOString() ?? null,
  }) })
})

routes.use('*', IsAdmin())
routes.onError((error, c) => {
  if (error instanceof TeamBrainSetupError) return c.json({ error: error.message, reason: error.reason }, error.status)
  // A visibility change can win the race between setup's check and its settings write.
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause.message.includes('Team Brain requires a public drive')) {
      return c.json({ error: 'Team Brain requires a public drive', reason: 'drive' }, 409)
    }
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: 'Invalid Team Brain set-up request' }, 400)
  console.error('[team-brain] Set-up request failed:', error)
  return c.json({ error: 'Team Brain set-up failed' }, 500)
})

// GET /api/team-brain/setup - The set-up in progress and what of it is still there; 404 when there is none.
routes.get('/setup', async (c) => c.json(await readSetupView()))

// POST /api/team-brain/setup - Claim the workspace's one set-up, before anything is made for it.
routes.post('/setup', async (c) => c.json(await claimSetup(), 201))

// PATCH /api/team-brain/setup - Record the agent or drive just made or about to be removed, and the choices.
routes.patch('/setup', async (c) => {
  const { setupId, ...changes } = saveBodySchema.parse(await c.req.json())
  return c.json(await saveSetup(setupId, changes))
})

// DELETE /api/team-brain/setup?setupId= - Discard: drop the claim and answer the agent and drive for the page to remove.
routes.delete('/setup', async (c) => c.json(await dropSetup(setupIdSchema.parse(c.req.query('setupId')))))

// POST /api/team-brain/setup/ready - Start chat's last call: the set-up becomes the Team Brain and members get it.
routes.post('/setup/ready', async (c) => {
  const { setupId } = setupIdBodySchema.parse(await c.req.json())
  return c.json(await markReady(setupId))
})

export default routes
