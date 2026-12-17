import type { AgentOperations, DeliverRequest } from '@shared/lib/agent-actor'
import { DeliveryError, deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import { db } from '@shared/lib/db'
import { messageAuthor } from '@shared/lib/db/schema'
import { connectionNeedsAttachment } from '@shared/lib/llm-provider/connection-runtime'
import { deleteMessageAuthorBestEffort } from './message-author'

type HumanMessage = Required<Pick<DeliverRequest, 'sessionId' | 'uuid' | 'content' | 'options' | 'context'>> & (
  | { kind: 'opening'; userId?: string; markDispatching(): Promise<void> }
  | { kind: 'main' | 'follow-up'; author?: { userId: string; deviceId: string | null }; echo?: DeliverRequest['echo'] }
)

/** The author must be visible to the first echo, tool call or completion.
 * A lost acknowledgment may still mean the turn ran. Keep its attribution. */
export async function deliverHumanMessage(actor: AgentOperations, message: HumanMessage) {
  const { sessionId, uuid, content, options } = message
  const userId = message.kind === 'opening' ? message.userId : message.author?.userId
  const request: DeliverRequest = { sessionId, uuid, content, options, context: message.context }
  if (message.kind !== 'opening') {
    // An append keeps the existing provider. A new child already checked
    // the connection when resolving its launch settings.
    request.requireStoredProvider = options.shouldQuery !== false && await connectionNeedsAttachment(options.llmProviderId)
    request.cancelAwaiting = true
    request.coalesce = true
    // A deviceless sender clears the previous phone's alert claim.
    request.metadataUpdates = message.author ? { alertDeviceId: message.author.deviceId } : {}
    // Only main promotes hidden automations and echoes into the transcript.
    // Thread clients already receive the human reply from the thread store.
    if (message.kind === 'main') request.promote = true
  }
  if (userId) {
    const createdAt = new Date()
    try {
      await db.insert(messageAuthor).values({ id: uuid, sessionId, agentSlug: actor.slug, userId, createdAt })
    } catch (cause) {
      throw new DeliveryError('unavailable', 'Could not record message author', { cause })
    }
    if (message.kind === 'main' && message.echo) request.echo = { ...message.echo, wroteAt: createdAt.toISOString() }
  }
  let dispatched = false
  try {
    // Preserve proof that a crash during author persistence was pre-dispatch.
    if (message.kind === 'opening') await message.markDispatching()
    dispatched = true
    return await actor.messages.deliver(request)
  } catch (error) {
    const failure = deliveryFailure(error)
    if (userId && (!dispatched || failure?.accepted === false)) {
      await deleteMessageAuthorBestEffort(actor.slug, sessionId, uuid)
    }
    if (!dispatched) throw new DeliveryError('unavailable', 'Could not prepare thread delivery', { cause: error })
    if (!failure && message.kind !== 'main') throw new DeliveryError('unknown', 'Could not confirm thread delivery', { cause: error })
    throw error
  }
}
