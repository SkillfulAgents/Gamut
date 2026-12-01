import type { AppDatabase } from '../drivers/types'
import { agents } from '../schema'

/** Saved agents for tests that exercise an association or a workspace. No actor is opened. */
export async function seedAgents(db: Pick<AppDatabase, 'insert'>, ...slugs: string[]): Promise<void> {
  await db.insert(agents).values(slugs.map((slug) => ({
    slug, name: slug, avatarColor: 'tonal-cobalt', avatarShape: 'circle',
    createdAt: new Date(0), runtime: 'local',
  }))).onConflictDoNothing().run()
}
