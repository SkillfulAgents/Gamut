import type { Context } from 'hono'
import type { StartSessionRequest } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import type { RuntimeOptions } from '@shared/lib/container/runtime-options'
import { captureException } from '@shared/lib/error-reporting'
import { deliverHumanMessage } from '@shared/lib/services/human-message-delivery'
import { tagSessionSend } from '@shared/lib/services/session-send-identity'
import { withSessionLifecycle } from '@shared/lib/services/side-chat-lifecycle'
import { mentionContext } from '@shared/lib/services/side-chat-reference'
import { InterruptedThreadPreparation, startSideChat, threadDeliveryReceipt } from '@shared/lib/services/side-chat-service'
import { bindThreadChild, getThread, getThreadReply, type ThreadKey } from '@shared/lib/session-threads/thread-service'
import { belongsToThread, type ThreadInvocationStatus } from '@shared/lib/session-threads/thread-schema'
import { getRequestDeviceId, getResolvedAgent } from '../middleware/auth'

interface ThreadHandlers {
  origin(c: Context): StartSessionRequest['context']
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
    const { sessionId: parentSessionId, discussionId } = key
    let dispatched = false
    try {
      const [thread, reply] = await Promise.all([getThread(key), getThreadReply(key, replyId)])
      if (!thread || !reply?.invokeAgent || reply.userId !== userId) return 'failed'
      if (reply.invocationStatus !== 'pending' && !(mode === 'check' && reply.invocationStatus === 'uncertain'))
        return reply.invocationStatus ?? 'failed'
      const { anchorMessageUuid, runtime } = thread
      const suffix = (uuid: string) => mentionContext(actor, parentSessionId, discussionId, replyId, uuid)
      let id = thread.childId
      let queuedUuid: string | undefined
      const messageId = reply.deliveryUuid
      if (!messageId) {
        // A bound child already recorded acceptance. A crash before updating
        // the reply row does not require a transcript scan or another send.
        if (id) {
          const child = await actor.sessions.metadata(id)
          const receipt = child?.creationSetup
          return receipt?.requestId === replyId && receipt.userId === userId &&
            belongsToThread(child?.sideChat, key, anchorMessageUuid)
            ? 'delivered' : 'uncertain'
        }
        const request = { userId, agentName: actor.name, anchorMessageUuid, parentSessionId, discussionId, requestId: replyId }
        if (mode === 'check') {
          id = (await startSideChat(actor, { ...request, mode })).id
        } else {
          const launch = await handlers.prepare(c, reply.text, runtime)
          if (isAuthMode()) {
            const device = getRequestDeviceId(c)
            launch.metadata = { createdByUserId: userId, ...(device && { createdByDeviceId: device }) }
          }
          id = (await startSideChat(actor, { ...request, mode, launch, question: reply.text, suffix })).id
        }
        dispatched = true
        const childId = id
        await withSessionLifecycle(actor, childId, async () => {
          const child = await actor.sessions.metadata(childId)
          if (!belongsToThread(child?.sideChat, key, anchorMessageUuid) ||
              !(await bindThreadChild(key, childId))) throw new Error('Thread binding unavailable')
        })
      } else {
        if (!id) return mode === 'dispatch' ? 'failed' : 'uncertain'
        const childId = id
        if (mode === 'check') {
          const turns = await actor.messages.sideChatTurns(childId, parentSessionId, messageId)
          return threadDeliveryReceipt(turns, messageId, replyId) ? 'delivered' : 'uncertain'
        }
        await withSessionLifecycle(actor, childId, async () => {
          const lineage = (await actor.sessions.metadata(childId))?.sideChat
          if (!belongsToThread(lineage, key, anchorMessageUuid))
            throw new Error('Thread unavailable')
          const text = await handlers.attribute(c, actor.slug, reply.text)
          const content = tagSessionSend(messageId, text + (await suffix(messageId)))
          const delivery = await deliverHumanMessage(actor, {
            kind: 'follow-up',
            context: handlers.origin(c),
            sessionId: childId,
            content,
            uuid: messageId,
            options: runtime,
            ...(isAuthMode() && { author: { userId, deviceId: getRequestDeviceId(c) } }),
          })
          dispatched = true
          if (delivery.status !== 'sent' || delivery.queued) queuedUuid = messageId
        })
      }
      await actor.sessions.notifySideChat(parentSessionId, id).catch((error) => {
        captureException(error, { tags: { service: 'thread-invocation', operation: 'notify' } })
      })
      return queuedUuid ? { queuedUuid } : 'delivered'
    } catch (error) {
      if (error instanceof InterruptedThreadPreparation) return 'failed'
      captureException(error, {
        tags: { service: 'thread-invocation', agentSlug: actor.slug, sessionId: parentSessionId },
      })
      if (mode === 'check') return 'uncertain'
      const failure = deliveryFailure(error)
      if (failure?.accepted === false) return 'failed'
      return dispatched || failure ? 'uncertain' : 'failed'
    }
  }
}
