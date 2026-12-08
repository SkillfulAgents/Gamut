import { sql, type SQL } from 'drizzle-orm'
import { user } from '@shared/lib/db/schema'
import { PERSON_COLORS, type PersonColor } from '@shared/lib/person-color'

/**
 * The color for a user row being inserted: the one the fewest rows hold,
 * the earliest in hand-out order among equals. An expression, not a value
 * read first, so the INSERT that makes the row also picks its color and no
 * statement runs between the count and the write. Two inserts at the same
 * moment can still pick the same color; nothing depends on colors being
 * unique.
 *
 * Every path that inserts a user row passes this (the sign-up hook in
 * auth/index.ts, team-directory/invited-users.ts). A path that does not
 * leaves the row on the column's default.
 */
export function leastUsedPersonColor(): SQL<PersonColor> {
  return sql<PersonColor>`(
    SELECT candidate.value
    FROM json_each(${JSON.stringify(PERSON_COLORS)}) AS candidate
    LEFT JOIN ${user} AS holder ON holder.avatar_color = candidate.value
    GROUP BY candidate.key, candidate.value
    ORDER BY count(holder.id), candidate.key
    LIMIT 1
  )`
}
