/**
 * Whose presence records a read of an agent looks at: the people who can
 * open it now. Presence is stored per person, so "who is on agent X" starts
 * from X's people, not from a record of X.
 */
import { and, eq, isNotNull, or } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { agentAcl, user } from '@shared/lib/db/schema'

/**
 * Per agent, the ids of the people who can open it: its members (any role,
 * Viewers too, as AgentRead lets them in) and every admin, who can open any
 * agent. One statement for every agent asked about: each user once, with
 * their rows on these agents. A person removed from an agent is not in its
 * list from the next read on, so they drop off its presence at once, while
 * their tab still reports.
 *
 * Callers authorize the reader on every agent first.
 */
export async function peopleWhoCanOpen(agentSlugs: readonly string[]): Promise<Map<string, string[]>> {
  const slugs = [...new Set(agentSlugs)]
  if (slugs.length === 0) return new Map()
  const audience = new Map(slugs.map(slug => [slug, new Set<string>()]))
  // The slugs travel as one bound parameter (`inList`): D1 allows 100 per
  // statement, and a batch asks about up to 100 agents.
  const rows = await db.select({ userId: user.id, role: user.role, agentSlug: agentAcl.agentSlug })
    .from(user)
    .leftJoin(agentAcl, and(eq(agentAcl.userId, user.id), inList(agentAcl.agentSlug, slugs)))
    .where(or(eq(user.role, 'admin'), isNotNull(agentAcl.agentSlug)))
    .all()
  for (const row of rows) {
    const opens = row.role === 'admin' ? slugs : row.agentSlug ? [row.agentSlug] : []
    for (const slug of opens) audience.get(slug)?.add(row.userId)
  }
  return new Map([...audience].map(([slug, people]) => [slug, [...people]]))
}
