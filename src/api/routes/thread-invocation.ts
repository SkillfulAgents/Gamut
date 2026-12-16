import type { Context } from 'hono'
import type { StartSessionRequest } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import type { RuntimeOptions } from '@shared/lib/container/runtime-options'
import { captureException } from '@shared/lib/error-reporting'
import { connectionNeedsAttachment } from '@shared/lib/llm-provider/connection-runtime'
import { insertMessageAuthorBestEffort } from '@shared/lib/services/message-author'
import { tagSideChatSend } from '@shared/lib/services/side-chat-context'
import { withSessionLifecycle } from '@shared/lib/services/side-chat-lifecycle'
import { mentionContext } from '@shared/lib/services/side-chat-reference'
import { startSideChat } from '@shared/lib/services/side-chat-service'
import { bindThreadChild, getThread, getThreadReply, type ThreadKey } from '@shared/lib/session-threads/thread-service'
import type { ThreadInvocationStatus } from '@shared/lib/session-threads/thread-schema'
import { getRequestDeviceId, getResolvedAgent } from '../middleware/auth'

interface ThreadHandlers {
  prepare(c: Context, message: string, options: RuntimeOptions): Promise<StartSessionRequest>
  attribute(c: Context, slug: string, message: string): Promise<string>
}

// The route owns the discussion lock through delivery and receipt persistence.
export function threadInvocation(handlers: ThreadHandlers) {
  return async (
    c: Context,
    key: ThreadKey,
    replyId: string,
    mode: 'dispatch' | 'check',
  ): Promise<ThreadInvocationStatus | { queuedUuid: string }> => {
    const actor = getResolvedAgent(c)
    const userId = getCurrentUserId(c)
    const { sessionId: parentSessionId, parentMessageUuid: discussionId } = key
    let dispatched = false
    try {
      const [thread, reply] = await Promise.all([getThread(key), getThreadReply(key, replyId)])
      if (!thread || !reply?.invokeAgent || reply.userId !== userId) return 'failed'
      if (reply.invocationStatus !== 'pending' && !(mode === 'check' && reply.invocationStatus === 'uncertain'))
        return reply.invocationStatus ?? 'failed'
      const { anchorMessageUuid, runtime } = thread
      const suffix = (uuid: string) => mentionContext(actor, parentSessionId, discussionId, replyId, uuid)
      let id = thread.childId
      let uuid: string
      let queued = false
      if (!id) {
        if (reply.deliveryUuid) return mode === 'dispatch' ? 'failed' : 'uncertain'
        const request = {
          userId,
          agentName: actor.name,
          anchorMessageUuid,
          parentSessionId,
          discussionId,
          requestId: replyId,
        }
        const start = async () => {
          if (mode === 'check') return startSideChat(actor, { ...request, reconcileOnly: true })
          const launch = await handlers.prepare(c, reply.text, runtime)
          if (isAuthMode()) {
            const device = getRequestDeviceId(c)
            launch.metadata = { createdByUserId: userId, ...(device && { createdByDeviceId: device }) }
          }
          try {
            return await startSideChat(actor, { ...request, launch, question: reply.text, suffix })
          } catch (error) {
            if (deliveryFailure(error)?.accepted !== 'unknown') throw error
            dispatched = true
            // A lost response may still have a persisted turn. Never resubmit it.
            return startSideChat(actor, { ...request, reconcileOnly: true })
          }
        }
        const created = await start()
        dispatched = true
        id = created.id
        uuid = created.initialMessageUuid
        await withSessionLifecycle(actor, created.id, async () => {
          const child = await actor.sessions.metadata(created.id)
          if (
            child?.sideChat?.discussionId !== discussionId ||
            child.sideChat.pending ||
            !(await bindThreadChild(key, created.id))
          )
            throw new Error('Thread binding unavailable')
        })
      } else {
        const childId = id
        if (mode === 'check') {
          // An ambiguous follow-up must never submit another request. A matching
          // host-stamped turn is positive evidence. Absence proves nothing.
          const messageId = reply.deliveryUuid ?? (await actor.sessions.metadata(childId))?.creationSetup?.initialMessageUuid
          if (!messageId) return 'uncertain'
          const turns = await actor.messages.sideChatTurns(childId, parentSessionId, undefined, messageId)
          const receipt = turns.at(-1)
          return receipt?.uuid === messageId && receipt.threadReplyId === replyId ? 'delivered' : 'uncertain'
        }
        const messageId = reply.deliveryUuid
        if (!messageId) return 'uncertain'
        uuid = messageId
        await withSessionLifecycle(actor, childId, async () => {
          const lineage = (await actor.sessions.metadata(childId))?.sideChat
          if (
            !lineage ||
            lineage.pending ||
            lineage.parentSessionId !== parentSessionId ||
            lineage.anchorMessageUuid !== anchorMessageUuid ||
            lineage.discussionId !== discussionId
          )
            throw new Error('Thread unavailable')
          const text = await handlers.attribute(c, actor.slug, reply.text)
          const content = tagSideChatSend(messageId, text + (await suffix(messageId)))
          const requireStoredProvider = await connectionNeedsAttachment(runtime.llmProviderId)
          dispatched = true
          const delivery = await actor.messages.deliver({
            sessionId: childId,
            content,
            uuid: messageId,
            options: runtime,
            requireStoredProvider,
            cancelAwaiting: true,
            coalesce: true,
            ...(isAuthMode() && { metadataUpdates: { alertDeviceId: getRequestDeviceId(c) } }),
          })
          queued = delivery.status === 'coalesced' || delivery.queued
        })
      }
      if (isAuthMode()) await insertMessageAuthorBestEffort({ id: uuid, sessionId: id, agentSlug: actor.slug, userId })
      await actor.sessions.notifySideChat(parentSessionId, id).catch((error) => {
        captureException(error, { tags: { service: 'thread-invocation', operation: 'notify' } })
      })
      return queued ? { queuedUuid: uuid } : 'delivered'
    } catch (error) {
      captureException(error, {
        tags: { service: 'thread-invocation', agentSlug: actor.slug, sessionId: parentSessionId },
      })
      if (mode === 'check') return 'uncertain'
      const failure = deliveryFailure(error)
      if (failure?.accepted === false) return 'failed'
      if (dispatched || failure || (error instanceof Error && error.message === 'Side chat acceptance pending'))
        return 'uncertain'
      return 'failed'
    }
  }
}
