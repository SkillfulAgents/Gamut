import type { Env, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed, userFeedChannel } from '@shared/lib/notifications/global-feed'
import { userHasMinRoleOnAgent } from '@shared/lib/services/agent-acl-role'
import { ACCESS_RECHECK_MS } from '../lib/agent-access-gate'
import { waitForClientGone } from '../lib/wait-for-client-gone'
import { AgentRead, getMeetingParticipant, getResolvedAgent } from '../middleware/auth'

export function installSessionStream<E extends Env>(app: Hono<E>) {
  app.get('/:id/sessions/:sessionId/stream', AgentRead(), async (c) => {
    const signal = c.req.raw.signal
    const actor = getResolvedAgent(c)
    const sessionId = c.req.param('sessionId')
    if (!await actor.sessions.isKnown(sessionId, { excludeSideChats: false })) {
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
        if (isAuthMode() && !getMeetingParticipant(c)) {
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
        const frames = (await actor.messages.follow(sessionId, { after: c.req.header('Last-Event-ID') })).getReader()
        background(
          gone.then(() => frames.cancel()),
          { name: 'session.cancel-stream' },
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
        if (!stream.aborted) captureException(error, { tags: { service: 'session', operation: 'stream' } })
      } finally {
        watching.abort()
      }
    })
  })
}
