import type { Env, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { isSessionIdWellFormed } from '@shared/lib/agent-actor/session-store'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed, userFeedChannel } from '@shared/lib/notifications/global-feed'
import { userHasMinRoleOnAgent } from '@shared/lib/services/agent-acl-role'
import { ACCESS_RECHECK_MS } from '../lib/agent-access-gate'
import { waitForClientGone } from '../lib/wait-for-client-gone'
import { getResolvedAgent } from '../middleware/auth'

/** Install behind the same AgentRead, parent and meeting checks as the child transcript. */
export function installSideChatStreams<E extends Env>(app: Hono<E>) {
  app.get('/:id/sessions/:sessionId/side-chats/:childId/stream', async (c) => {
    const signal = c.req.raw.signal
    const actor = getResolvedAgent(c)
    const childId = c.req.param('childId')
    const chat = isSessionIdWellFormed(childId) && (await actor.sessions.metadata(childId))?.sideChat
    if (!chat || chat.pending || chat.parentSessionId !== c.req.param('sessionId')) {
      return c.json({ error: 'Session not found' }, 404)
    }

    return streamSSE(c, async (stream) => {
      if (signal.aborted || stream.aborted) return
      const watching = new AbortController()
      const gone = waitForClientGone(AbortSignal.any([signal, watching.signal]), stream)
      stream.onAbort(() => watching.abort())
      try {
        let viewer: { id: string; isAdmin: boolean } | undefined
        let expires = 0
        if (isAuthMode()) {
          const id = getCurrentUserId(c)
          // Removed members no longer follow the agent channel. Subscribe to
          // the reader's own channel before closing the race with AgentRead.
          await globalFeed.subscribe(
            [userFeedChannel(id)],
            (event) => {
              if (event.agentSlug === actor.slug && event.type === 'agent_access_revoked') stream.abort()
            },
            { signal: watching.signal },
          )
          const user = c.get('user' as never) as { role?: string }
          viewer = { id, isAdmin: user.role === 'admin' }
          if (!(await userHasMinRoleOnAgent(viewer, actor.slug, 'viewer'))) return
          expires = Date.now() + ACCESS_RECHECK_MS
        }
        if (stream.aborted) return
        const frames = (await actor.messages.follow(childId, { after: c.req.header('Last-Event-ID') })).getReader()
        background(
          gone.then(() => frames.cancel()),
          { name: 'side-chat.cancel-stream' },
        )
        try {
          while (!stream.aborted) {
            const next = await frames.read()
            if (next.done || stream.aborted) break
            // The user feed is best effort. Bound a missed revocation using
            // the existing wire's traffic, with no timer or per-token I/O.
            if (viewer && Date.now() >= expires) {
              if (!(await userHasMinRoleOnAgent(viewer, actor.slug, 'viewer')) || stream.aborted) break
              expires = Date.now() + ACCESS_RECHECK_MS
            }
            await stream.writeSSE({ event: 'message', id: next.value.id, data: next.value.data })
          }
        } finally {
          await frames.cancel()
        }
      } catch (error) {
        if (!stream.aborted) captureException(error, { tags: { service: 'side-chat', operation: 'stream' } })
      } finally {
        watching.abort()
      }
    })
  })
}
