import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { resolveAgentSlugs } from '@shared/lib/agent-actor/agent-catalog'
import { ReduceRecordExhaustedError } from '@shared/lib/app-state'
import { defineFixedWindow } from '@shared/lib/app-state/fixed-window'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getViewerUserId } from '@shared/lib/auth/ownership'
import {
  presenceBatchRequestSchema, presenceBatchResponseSchema, presenceReportSchema,
  type PresentPerson,
} from '@shared/lib/presence/presence-schema'
import { announcePresenceChanged, readPresence, reportPresence, signalPresenceReportDropped } from '@shared/lib/presence/presence-store'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'
import { AgentRead, getAgentId, getReadableAgentIds, getResolvedAgent } from '../middleware/auth'

// A report is a place and a tab id; a batch is at most 100 slugs.
const PRESENCE_BODY_MAX_BYTES = 32 * 1024

/**
 * Reports one person may post in a minute, over all their tabs and agents.
 * Honest use is far below it: a visible tab reports twice a minute, and a
 * change of place is two reports (left, here), so eight tabs leave room for
 * more than a hundred changes of place a minute. Each report is a
 * compare-and-set on a record every tab in the agent writes, which is what a
 * flood would cost the others.
 */
export const PRESENCE_REPORTS_PER_MINUTE = 240
export const presenceReports = defineFixedWindow({ name: 'rate:presence-report', limit: PRESENCE_REPORTS_PER_MINUTE, windowMs: 60_000 })

/**
 * POST /api/agents/:id/presence: a visible tab says where in the agent it is,
 * renews that every 30 s, and says when it leaves. Mounted after
 * Authenticated() and ResolveAgent() in the agent router.
 *
 * AgentRead, not AgentUser: anyone who can open the agent is shown as here
 * while they have it open, Viewers included. There is no way to be here
 * without being shown.
 */
const agentPresence = new Hono().post('/',
  AgentRead(),
  bodyLimit({ maxSize: PRESENCE_BODY_MAX_BYTES }),
  async (c) => {
    // One principal and nobody to show it to: accepted and dropped, so the
    // client needs no second code path.
    if (!isAuthMode()) return c.json({ ok: true })
    const userId = getViewerUserId(c)
    if (!userId) return c.json({ error: 'Unauthorized' }, 401)

    // An AppState failure is thrown: the report fails rather than going through uncounted.
    const hit = await presenceReports.hit(presenceReports.key(userId))
    if (!hit.admitted) return c.json({ error: 'Too many presence reports. Please slow down.' }, 429)

    const parsed = presenceReportSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid presence report' }, 400)
    const report = parsed.data

    // Otherwise this shows the caller as present in a session of someone
    // else's agent: the id is the caller's, so it counts only when it names
    // one of this agent's sessions. A dashboard slug is not checked: it would
    // cost a workspace listing per heartbeat, and a slug no dashboard has is
    // shown nowhere.
    if (report.state === 'here' && report.place.kind === 'session' && !(await getResolvedAgent(c).sessions.isKnown(report.place.sessionId))) {
      return c.json({ error: 'Session not found' }, 404)
    }

    const agentSlug = getAgentId(c)
    try {
      const { changed, dropped } = await reportPresence(agentSlug, userId, report)
      if (dropped) signalPresenceReportDropped(agentSlug, 'record-full')
      if (changed) announcePresenceChanged(agentSlug)
    } catch (error) {
      // More tabs wrote to this agent's record at once than the write retries.
      // The tab reports again within 30 s, so this is a report not kept, like
      // one past the record's limit, and not an error to hand the browser.
      if (!(error instanceof ReduceRecordExhaustedError)) throw error
      signalPresenceReportDropped(agentSlug, 'write-contended')
    }
    return c.json({ ok: true })
  },
)
export default agentPresence

/**
 * POST /api/agents/presence/batch: who is in each of the agents asked about,
 * and where. Collection route, shaped like the members batch: mounted after
 * Authenticated(), before /:id/* resolution, and each slug answers for itself
 * (200, 403 or 404). Profiles come with it, so a person who is here without
 * being a member (an admin) still has a name and a face.
 */
export const agentPresenceBatch = new Hono().post('/',
  bodyLimit({ maxSize: PRESENCE_BODY_MAX_BYTES }),
  zValidator('json', presenceBatchRequestSchema),
  async (c) => {
    if (!isAuthMode()) return c.notFound()
    const resolved = [...await resolveAgentSlugs(c.req.valid('json').agentSlugs)]
    const ids = [...new Set(resolved.flatMap(([, id]) => id ? [id] : []))]
    const readable = await getReadableAgentIds(c, ids)
    const presence = await readPresence([...readable])
    const profiles = await getUserSummaries([...presence.values()].flatMap(here => here.map(entry => entry.userId)))
    const hereIn = (id: string): PresentPerson[] => (presence.get(id) ?? []).flatMap(({ userId, place }) => {
      // A person deleted since their last report has no profile, and is not here.
      const profile = profiles.get(userId)
      return profile ? [{ id: profile.id, name: profile.name, email: profile.email, image: profile.image, avatarColor: profile.avatarColor, place }] : []
    })
    return c.json(presenceBatchResponseSchema.parse(Object.fromEntries(resolved.map(([slug, id]) => [
      slug,
      !id ? { status: 404 } : !readable.has(id) ? { status: 403 } : { status: 200, here: hereIn(id) },
    ]))))
  },
)
