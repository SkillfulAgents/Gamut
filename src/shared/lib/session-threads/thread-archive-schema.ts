import { z } from 'zod'
import { isSessionIdWellFormed } from '../agent-actor/session-store'
import { RuntimeOptionsPatchSchema } from '../container/runtime-options'
import { THREAD_REPLY_MAX } from './thread-schema'

// One bounded entry per page, including the first reply's thread settings.
// A continuation at the start of a page belongs to the previous thread.
export const THREAD_ARCHIVE_DIR = '.gamut-threads'
export const THREAD_ARCHIVE_PAGE = 100
export const THREAD_ARCHIVE_MAX_BYTES = 16 * 1024 * 1024

const sessionId = z.string().refine(isSessionIdWellFormed)
const thread = RuntimeOptionsPatchSchema.omit({ llmProviderId: true }).extend({
  sessionId,
  discussionId: z.uuid(),
  anchorMessageUuid: z.uuid(),
  childId: sessionId.nullable(),
  createdAt: z.iso.datetime(),
})

export const threadArchivePage = z.array(z.strictObject({
  thread: thread.optional(),
  id: z.uuid(),
  text: z.string().max(THREAD_REPLY_MAX),
  importedAuthor: z.string().min(1),
  createdAt: z.iso.datetime(),
  invocationStatus: z.enum(['delivered', 'cancelled', 'uncertain']).nullable(),
  deliveryUuid: z.uuid().nullable(),
})).min(1).max(THREAD_ARCHIVE_PAGE)
