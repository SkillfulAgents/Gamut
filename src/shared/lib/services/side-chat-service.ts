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
import { failInterruptedJoin } from '@shared/lib/session-threads/thread-service'
import { startWithCreationSetup } from './session-creation-setup'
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

type SideChatStart = z.infer<typeof requestSchema> & { agentName: string } & (
  | { launch: StartSessionRequest; question: string; suffix: (uuid: string) => Promise<string> }
  | { reconcileOnly: true }
)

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

/** Internal first-turn operation. The main session is read only, even when it is busy. */
export async function startSideChat(actor: AgentOperations, input: SideChatStart) {
  const { parentSessionId, anchorMessageUuid, userId, requestId, discussionId } = requestSchema.parse(input)
  const launch = 'launch' in input ? input.launch : null
  if (launch && !launch.create.initialMessage.trim()) throw new Error('Missing side chat request')
  if (!(await actor.sessions.isKnown(parentSessionId))) throw new Error('Parent session unavailable')
  if ((await actor.sessions.metadata(parentSessionId))?.sideChat) throw new Error('No nested side chats')
  const sideChat = { parentSessionId, anchorMessageUuid, discussionId }
  let question = 'question' in input ? input.question : ''
  let initialName = launch?.name
  // A lost delivery acknowledgement must never cause a second tool run. Only
  // an actual child question with the recorded UUID proves acceptance.
  const reconcile = (id: string, uuid: string) =>
    withSessionLifecycle(actor, id, async () => {
      const current = await actor.sessions.metadata(id)
      if (!current?.sideChat?.pending || current.creationSetup?.initialMessageUuid !== uuid) return false
      // An interrupted copy never reached delivery. Only this phase can be
      // discarded without checking the transcript for an accepted question.
      if (current.sideChat.preparing) {
        if (!launch) {
          // A check cannot launch. Leave the proof intact if the receipt
          // write fails, so a later check can still establish non-delivery.
          await failInterruptedJoin({ agentSlug: actor.slug, sessionId: parentSessionId, discussionId }, requestId)
          await discardFork(actor, id)
          throw new InterruptedThreadPreparation('Thread preparation stopped before delivery')
        }
        await actor.sessions.delete(id)
        return 'retry' as const
      }
      const first = await actor.messages.findLastEntry(id, { kind: 'user', uuid, includeMerged: true })
      if (!first) return false
      const turn = threadDeliveryReceipt(await readSideChatTurns([first], uuid, uuid), uuid, requestId)
      if (!turn) return false
      question = turn.text
      initialName = current.name
      await actor.sessions.updateMetadata(id, { sideChat: { ...current.sideChat, pending: false } })
      return true
    })
  const setup = { userId, requestId, sideChat: { ...sideChat, reconcile } }
  const result = await startWithCreationSetup(actor, setup, async (uuid, creationSetup) => {
    // A reconnect may only reconcile the receipt. It must never submit input.
    if (!launch) throw new Error('No side chat receipt')
    const context = await actor.messages.sideChatContext(parentSessionId, anchorMessageUuid)
    if (!context) throw new Error('Original answer unavailable')
    const { initialMessage, model, effort, speed, llmProviderId } = launch.create
    const suffix = 'suffix' in input ? await input.suffix(uuid) : ''
    const metadata = {
      model,
      effort,
      speed,
      llmProviderId,
      creationSetup,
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
      if (!(await actor.sessions.isKnown(parentSessionId))) throw new Error('Parent session unavailable')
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
          userId: launch.metadata?.createdByUserId,
          markDispatching: async () => { await actor.sessions.updateMetadata(id, { sideChat: pending }) },
          sessionId: id,
          uuid,
          content: sideChatPrompt(context, parentSessionId, initialMessage + suffix, !!context.boundary),
          options: { model, effort, speed, llmProviderId },
        })
        await actor.sessions.updateMetadata(id, { sideChat: { ...pending, pending: false } })
      } catch (error) {
        // A failed index write after acceptance is as ambiguous as a lost
        // response. Only an explicit rejection permits another delivery.
        const failure = deliveryFailure(error)
        if (failure?.accepted === false) await discardFork(actor, id)
        if (failure) throw error
        throw new DeliveryError('unknown', 'Could not confirm thread delivery', { cause: error })
      }
      return { id }
    })
  })
  if (!result.replayed || result.recovered) {
    background(nameSideChat(actor, result.id, input.agentName, question, initialName), { name: 'side-chat.generate-session-name' })
  }
  return result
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
