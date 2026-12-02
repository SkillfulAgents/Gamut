import { and, eq, like } from 'drizzle-orm'
import { chatIntegrations } from '../schema'
import type { DataMigration } from './index'

/** Integrations paused only because a retry limit ran out; reconnects now retry until they succeed. */
export const resumeRetryCappedIntegrations: DataMigration = {
  id: 12,
  name: 'resume-retry-capped-integrations',
  async run(db) {
    await db.update(chatIntegrations).set({ status: 'error', updatedAt: new Date() })
      .where(and(eq(chatIntegrations.status, 'paused'), like(chatIntegrations.errorMessage, 'Auto-paused after % failed reconnection attempts'))).run()
  },
}
