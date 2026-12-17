import { threadTitle } from '@shared/lib/session-threads/thread-title'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sideChatActivity } from './side-chat-activity'
import { background } from '@shared/lib/background'
import { generateSessionName } from './session-name'
import { parseUserMessageParts, readableUserSends } from '@shared/lib/utils/user-message-parts'
import type { AgentOperations, StartSessionRequest } from '@shared/lib/agent-actor'
import { DeliveryError, deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import { captureException } from '@shared/lib/error-reporting'
import { failInterruptedJoin, failUnreservedJoin, markThreadReserved } from '@shared/lib/session-threads/thread-service'
import { withSessionLifecycle } from './side-chat-lifecycle'
import { deliverHumanMessage } from './human-message-delivery'
import { readSideChatTurns, sideChatPrompt, type SideChatTurn } from './side-chat-context'

const requestSchema = z.object({
  discussionId: z.string().uuid(),
  requestId: z.string().uuid(),
  anchorMessageUuid: z.string().uuid(),
  parentSessionId: z.string().min(1),
  userId: z.string().min(1),
})

type Opening = z.infer<typeof requestSchema> & { agentName: string }
type NewOpening = Opening & { mode: 'dispatch'; launch: StartSessionRequest; question: string; suffix: (uuid: string) => Promise<string> }
type SideChatStart = NewOpening | (Opening & { mode: 'check' })

async function discardFork(actor: AgentOperations, id: string) {
  // The actor serializes release, transcript removal and container cleanup.
  await actor.sessions.delete(id).catch((cause) =>
    captureException(cause, {
      tags: { service: 'side-chat', operation: 'discard-fork' },
      extra: { agentSlug: actor.slug, sessionId: id },
    }),
  )
}

export class InterruptedThreadPreparation extends Error {}

// The transcript reader is bounded by this delivery UUID. An inherited
// prompt or another send in a merged row cannot prove this reply ran.
export function threadDeliveryReceipt(turns: SideChatTurn[], uuid: string, replyId: string) {
  const turn = turns.at(-1)
  return turn?.uuid === uuid && turn.threadReplyId === replyId ? turn : undefined
}

/** A receipt check is read-only with respect to execution. Never prepare a
 * model request or start a container merely to find out if a turn ran. */
export async function startSideChat(actor: AgentOperations, input: SideChatStart) {
  const { parentSessionId, anchorMessageUuid, userId, requestId, discussionId } = requestSchema.parse(input)
  if (!(await actor.sessions.isKnown(parentSessionId, { excludeSideChats: true }))) throw new Error('Parent session unavailable')

  // Different people can race to invite the agent to the same discussion.
  // Siblings on the same source must still be able to open independently.
  const key = 'creation:side:' + JSON.stringify([parentSessionId, discussionId])
  const lock = await actor.locks.acquire(key)
  try {
    const children = await actor.sessions.readMetadata(parentSessionId)
    for (const [id, { sideChat, creationSetup }] of Object.entries(children)) {
      if (sideChat?.parentSessionId !== parentSessionId) continue
      const sameRequest = creationSetup?.requestId === requestId && creationSetup.userId === userId
      if (sideChat.discussionId !== discussionId) {
        if (sameRequest) throw new Error('Request already used on another discussion')
        continue
      }
      if (!sameRequest || sideChat.anchorMessageUuid !== anchorMessageUuid) throw new Error('Discussion already reserved')
      const uuid = creationSetup.initialMessageUuid
      if (!sideChat.pending) return { id, initialMessageUuid: uuid }
      const recovered = await recoverOpening(actor, input, id, uuid)
      if (recovered) return recovered
    }
    if (input.mode === 'check') {
      if (await failUnreservedJoin({ agentSlug: actor.slug, sessionId: parentSessionId, discussionId }, requestId))
        throw new InterruptedThreadPreparation('Thread stopped before reservation')
      throw new DeliveryError('unknown', 'No thread receipt')
    }
    return await openThread(actor, input)
  } finally {
    await actor.locks.release(key, lock)
  }
}

async function persistedOpening(actor: AgentOperations, id: string, uuid: string, replyId: string) {
  const first = await actor.messages.findLastEntry(id, { kind: 'user', uuid, includeMerged: true })
  return first && threadDeliveryReceipt(await readSideChatTurns([first], uuid, uuid), uuid, replyId)
}

async function recoverOpening(actor: AgentOperations, input: SideChatStart, id: string, uuid: string) {
  return withSessionLifecycle(actor, id, async () => {
    const current = await actor.sessions.metadata(id)
    if (!current?.sideChat?.pending || current.creationSetup?.initialMessageUuid !== uuid)
      throw new DeliveryError('unknown', 'Thread reservation changed')
    if (current.sideChat.preparing) {
      // No dispatch was possible. A check must persist that fact before
      // removing its proof. Only a separately authorized send can restart.
      if (input.mode === 'dispatch') {
        await actor.sessions.delete(id)
        return null
      }
      const key = { agentSlug: actor.slug, sessionId: input.parentSessionId, discussionId: input.discussionId }
      await failInterruptedJoin(key, input.requestId)
      await discardFork(actor, id)
      throw new InterruptedThreadPreparation('Thread preparation stopped before delivery')
    }
    const turn = await persistedOpening(actor, id, uuid, input.requestId)
    if (!turn) throw new DeliveryError('unknown', 'Thread acceptance pending')
    return acceptOpening(actor, id, uuid, input, turn.text, current.name)
  })
}

async function openThread(actor: AgentOperations, input: NewOpening) {
  const { parentSessionId, anchorMessageUuid, userId, requestId, discussionId, launch, question } = input
  if (!launch.create.initialMessage.trim()) throw new Error('Missing side chat request')
  const sideChat = { parentSessionId, anchorMessageUuid, discussionId }
  const uuid = randomUUID()
  const context = await actor.messages.sideChatContext(parentSessionId, anchorMessageUuid)
  if (!context) throw new Error('Original answer unavailable')
  const { initialMessage, model, effort, speed, llmProviderId } = launch.create
  const suffix = await input.suffix(uuid)
  const metadata = {
    model,
    effort,
    speed,
    llmProviderId,
    creationSetup: { userId, requestId, initialMessageUuid: uuid },
    sideChatActivity: sideChatActivity(0, uuid, new Date().toISOString(), question),
    createdByUserId: launch.metadata?.createdByUserId,
    createdByDeviceId: launch.metadata?.createdByDeviceId,
  }
  await actor.container.start()
  // Reserve the ID before any file exists. Discovery, including a host that
  // restarts during the SDK copy, can never mistake this for a main session.
  const id = randomUUID()
  const pending = { ...sideChat, pending: true }
  await withSessionLifecycle(actor, parentSessionId, async () => {
    if (!(await actor.sessions.isKnown(parentSessionId, { excludeSideChats: true }))) throw new Error('Parent session unavailable')
    await actor.sessions.register(id, launch.name, {
      ...metadata,
      sideChat: { ...pending, preparing: true },
    })
  })
  return withSessionLifecycle(actor, id, async () => {
    const current = await actor.sessions.metadata(id)
    if (current?.creationSetup?.initialMessageUuid !== uuid || !current.sideChat?.preparing) {
      throw new Error('Parent session unavailable')
    }
    try {
      // Hand recovery off to the durable preparing flag before any fork.
      await markThreadReserved({ agentSlug: actor.slug, sessionId: parentSessionId, discussionId }, requestId)
      // A null boundary reserves a fresh session under the same ID. Never
      // use sessions.start here: it can run tools before the host knows the ID.
      const { maxTurns, maxOutputTokens, maxThinkingTokens, maxBudgetUsd, availableEnvVars, customEnvVars } = launch.create
      const snapshot = await actor.sessions.fork(parentSessionId, {
        upToMessageId: context.boundary ?? null,
        targetId: id,
        defaults: { maxTurns, maxOutputTokens, maxThinkingTokens, maxBudgetUsd, availableEnvVars, customEnvVars },
      })
      if (!snapshot) throw new Error('Restart the agent to enable threads')
      if (snapshot.id !== id) throw new Error('Unexpected side chat fork ID')
    } catch (error) {
      await discardFork(actor, id)
      throw error
    }
    try {
      await deliverHumanMessage(actor, {
        kind: 'opening',
        context: launch.context,
        userId: launch.metadata?.createdByUserId,
        markDispatching: async () => { await actor.sessions.updateMetadata(id, { sideChat: pending }) },
        sessionId: id,
        uuid,
        content: sideChatPrompt(context, parentSessionId, initialMessage + suffix, !!context.boundary),
        options: { model, effort, speed, llmProviderId },
      })
    } catch (error) {
      if (deliveryFailure(error)?.accepted === false) {
        await discardFork(actor, id)
        throw error
      }
      // We still hold the child lock and know its exact ID. A lost response
      // can be resolved here without scanning siblings or attempting a resend.
      const receipt = await persistedOpening(actor, id, uuid, requestId).catch(cause => {
        captureException(cause, { tags: { service: 'side-chat', operation: 'check-opening' } })
        return null
      })
      if (!receipt) throw error
    }
    return acceptOpening(actor, id, uuid, input, question, launch.name)
  })
}

// Both a live acknowledgement and a verified transcript commit the same receipt.
async function acceptOpening(actor: AgentOperations, id: string, uuid: string, input: Opening, question: string, initialName?: string) {
  const { parentSessionId, anchorMessageUuid, discussionId, agentName } = input
  try {
    await actor.sessions.updateMetadata(id, { sideChat: { parentSessionId, anchorMessageUuid, discussionId, pending: false } })
  } catch (cause) {
    throw new DeliveryError('unknown', 'Could not record accepted thread delivery', { cause })
  }
  background(nameSideChat(actor, id, agentName, question, initialName), { name: 'side-chat.generate-session-name' })
  return { id, initialMessageUuid: uuid }
}

async function nameSideChat(actor: AgentOperations, id: string, agentName: string, question: string, initialName?: string) {
  const prompt = readableUserSends([parseUserMessageParts(question, { liftSender: false })])
  const name = prompt.trim() ? threadTitle(await generateSessionName(prompt, agentName)) : 'Attachment'
  if (!name || name === initialName) return
  // A slow summarizer must yield to someone who renamed or removed the chat.
  await withSessionLifecycle(actor, id, async () => {
    const metadata = await actor.sessions.metadata(id)
    if (metadata?.sideChat && metadata.name === initialName) {
      await actor.sessions.rename(id, name)
      await actor.sessions.notifySideChat(metadata.sideChat.parentSessionId, id)
    }
  })
}
