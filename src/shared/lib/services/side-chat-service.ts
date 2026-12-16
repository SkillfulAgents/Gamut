import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { isAuthMode } from '@shared/lib/auth/mode'
import { withSessionStatus } from '@shared/lib/session-status'
import { getSessionRosters } from './session-participants-service'
import { readCount, sideChatActivity } from './side-chat-activity'
import { background } from '@shared/lib/background'
import { generateSessionName } from './session-name'
import type { AgentOperations, StartSessionRequest } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import { captureException } from '@shared/lib/error-reporting'
import { startWithCreationSetup } from './session-creation-setup'
import { withSessionLifecycle } from './side-chat-lifecycle'
import { readSideChatTurns, sideChatPrompt } from './side-chat-context'

const requestSchema = z.object({
  requestId: z.string().uuid(),
  anchorMessageUuid: z.string().uuid(),
  parentSessionId: z.string().min(1),
  userId: z.string().min(1),
})

interface SideChatStart {
  parentSessionId: string
  anchorMessageUuid: string
  requestId: string
  userId: string
  agentName: string
  /** Original user text, before adding author and context notes. */
  question: string
  /** Built by the authorized host with the usual resolved runtime and attributed first message. */
  launch: StartSessionRequest
}

async function discardFork(actor: AgentOperations, id: string) {
  // The actor serializes release, transcript removal and container cleanup.
  await actor.sessions.delete(id).catch((cause) =>
    captureException(cause, {
      tags: { service: 'side-chat', operation: 'discard-fork' },
      extra: { agentSlug: actor.slug, sessionId: id },
    }),
  )
}

/** Internal first-turn operation. The main session is read only, even when it is busy. */
export async function startSideChat(actor: AgentOperations, input: SideChatStart) {
  const { parentSessionId, anchorMessageUuid, userId, requestId } = requestSchema.parse(input)
  const { launch } = input
  if (!launch.create.initialMessage.trim()) throw new Error('Missing side chat request')
  if (!(await actor.sessions.isKnown(parentSessionId))) throw new Error('Parent session unavailable')
  if ((await actor.sessions.metadata(parentSessionId))?.sideChat) throw new Error('No nested side chats')
  const sideChat = { parentSessionId, anchorMessageUuid }
  let question = input.question
  // A lost delivery acknowledgement must never cause a second tool run. Only
  // an actual child question with the recorded UUID proves acceptance.
  const reconcile = (id: string, uuid: string) =>
    withSessionLifecycle(actor, id, async () => {
      const current = await actor.sessions.metadata(id)
      if (!current?.sideChat?.pending || current.creationSetup?.initialMessageUuid !== uuid) return false
      // An interrupted copy never reached delivery. Only this phase can be
      // discarded without checking the transcript for an accepted question.
      if (current.sideChat.preparing) {
        await actor.sessions.delete(id)
        return 'retry' as const
      }
      const first = await actor.messages.findLastEntry(id, { kind: 'user', uuid })
      if (!first) return false
      const [turn] = await readSideChatTurns([first], uuid)
      if (!turn) return false
      question = turn.text
      await actor.sessions.updateMetadata(id, { sideChat: { ...current.sideChat, pending: false } })
      return true
    })
  const setup = { userId, requestId, sideChat: { ...sideChat, reconcile } }
  const result = await startWithCreationSetup(actor, setup, async (uuid, creationSetup) => {
    const context = await actor.messages.sideChatContext(parentSessionId, anchorMessageUuid)
    if (!context) throw new Error('Original answer unavailable')
    const { initialMessage, model, effort, speed, llmProviderId } = launch.create
    const metadata = {
      model,
      effort,
      speed,
      llmProviderId,
      creationSetup,
      sideChatActivity: sideChatActivity(1, uuid, new Date().toISOString(), question),
      createdByUserId: launch.metadata?.createdByUserId,
      createdByDeviceId: launch.metadata?.createdByDeviceId,
    }
    await actor.container.start()
    // Only admission competes with parent deletion. Preparing the context,
    // warming the container and copying a snapshot can all run concurrently.
    const admit = <T>(action: () => Promise<T>) =>
      withSessionLifecycle(actor, parentSessionId, async () => {
        if (!(await actor.sessions.isKnown(parentSessionId))) throw new Error('Parent session unavailable')
        return action()
      })

    const portable = () =>
      admit(() =>
        actor.sessions.start({
          name: launch.name,
          metadata: { ...metadata, sideChat: { ...sideChat, pending: false } },
          create: {
            ...launch.create,
            initialMessage: sideChatPrompt(context, parentSessionId, initialMessage, false),
            initialMessageUuid: uuid,
          },
        }),
      )
    const upToMessageId = context.boundary
    if (!upToMessageId) return portable()

    // Reserve the ID before any file exists. Discovery, including a host that
    // restarts during the SDK copy, can never mistake this for a main session.
    const id = randomUUID()
    const pending = { ...sideChat, sourceBoundaryUuid: upToMessageId, pending: true }
    await admit(() =>
      actor.sessions.register(id, launch.name, {
        ...metadata,
        sideChat: { ...pending, preparing: true },
      }),
    )
    const created = await withSessionLifecycle(actor, id, async () => {
      const current = await actor.sessions.metadata(id)
      if (current?.creationSetup?.initialMessageUuid !== uuid || !current.sideChat?.preparing) {
        throw new Error('Parent session unavailable')
      }
      try {
        const snapshot = await actor.sessions.fork(parentSessionId, { upToMessageId, targetId: id })
        if (!snapshot) {
          await actor.sessions.delete(id)
          return null
        }
        if (snapshot.id !== id) throw new Error('Unexpected side chat fork ID')
        await actor.sessions.updateMetadata(id, { sideChat: pending })
      } catch (error) {
        await discardFork(actor, id)
        throw error
      }
      try {
        await actor.messages.deliver({
          sessionId: id,
          uuid,
          content: sideChatPrompt(context, parentSessionId, initialMessage, true),
          options: { model, effort, speed, llmProviderId },
        })
      } catch (error) {
        // A lost acknowledgement can mean the agent is already working.
        // Keep the receipt so retries cannot repeat the turn's tool effects.
        if (deliveryFailure(error)?.accepted === false) await discardFork(actor, id)
        throw error
      }
      await actor.sessions.updateMetadata(id, { sideChat: { ...pending, pending: false } })
      return { id }
    })
    // Release the child lock before taking the parent lock for the fallback.
    return created ?? portable()
  })
  if (!result.replayed || result.recovered) {
    background(nameSideChat(actor, result.id, { ...input, question }), { name: 'side-chat.generate-session-name' })
  }
  return result
}

async function nameSideChat(actor: AgentOperations, id: string, input: SideChatStart) {
  const name = await generateSessionName(input.question, input.agentName)
  if (!name || name === input.launch.name) return
  // A slow summarizer must yield to someone who renamed or removed the chat.
  await withSessionLifecycle(actor, id, async () => {
    const metadata = await actor.sessions.metadata(id)
    if (metadata?.sideChat && metadata.name === input.launch.name) {
      await actor.sessions.rename(id, name)
      await actor.sessions.notifySideChat(metadata.sideChat.parentSessionId, id)
    }
  })
}

interface SideChatListOptions {
  anchorMessageUuid?: string
  search?: string
  cursor?: string
  limit?: number
}

/** A page uses one index snapshot, one live snapshot and one batched roster read.
 * Live people already come from the agent's shared presence feed. */
export async function listSideChats(
  actor: AgentOperations,
  parentSessionId: string,
  userId: string,
  { anchorMessageUuid, search, cursor, limit = 50 }: SideChatListOptions = {},
) {
  if (!(await actor.sessions.isKnown(parentSessionId))) return { chats: [], anchors: [], nextCursor: null }
  const rows = await actor.sessions.readMetadata(parentSessionId)
  const needle = search?.trim().toLowerCase()
  const matches = Object.entries(rows)
    .flatMap(([id, meta]) => {
      const { sideChat, name, createdAt, sideChatActivity: activity } = meta
      if (!sideChat || sideChat.parentSessionId !== parentSessionId || sideChat.pending) return []
      if (anchorMessageUuid && sideChat.anchorMessageUuid !== anchorMessageUuid) return []
      if (needle && !name?.toLowerCase().includes(needle) && !activity?.preview.toLowerCase().includes(needle))
        return []
      const replyCount = activity?.replyCount ?? 0
      return [
        {
          id,
          name,
          createdAt,
          anchorMessageUuid: sideChat.anchorMessageUuid,
          replyCount,
          lastActivity: activity?.lastActivity ?? createdAt,
          lastMessageUuid: activity?.lastMessageUuid,
          preview: activity?.preview ?? '',
          unreadCount: Math.max(0, replyCount - readCount(meta, userId)),
        },
      ]
    })
    .sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '') || a.id.localeCompare(b.id))
  const start = cursor ? matches.findIndex((chat) => chat.id === cursor) + 1 : 0
  if (cursor && !start) return { chats: [], anchors: [], nextCursor: null }
  const page = matches.slice(start, start + limit)
  if (!page.length) return { chats: [], anchors: [], nextCursor: null }
  const [live, rosters] = await Promise.all([
    actor.live(),
    isAuthMode()
      ? getSessionRosters(
          actor.slug,
          page.map((chat) => chat.id),
        ).catch((error) => {
          captureException(error, { tags: { service: 'side-chat', operation: 'session-rosters' }, level: 'warning' })
          return undefined
        })
      : undefined,
  ])
  // Counts on main answers must include siblings beyond the current drawer page.
  // Only the page needs sender lookups. No chip has its own presence subscription.
  const statuses = withSessionStatus(matches, live)
  const byAnswer = new Map<
    string,
    { anchorMessageUuid: string; count: number; unreadCount: number; isActive: boolean; isAwaitingInput: boolean }
  >()
  for (const chat of statuses) {
    const anchor = byAnswer.get(chat.anchorMessageUuid) ?? {
      anchorMessageUuid: chat.anchorMessageUuid,
      count: 0,
      unreadCount: 0,
      isActive: false,
      isAwaitingInput: false,
    }
    anchor.count++
    anchor.unreadCount += chat.unreadCount
    anchor.isActive ||= chat.isActive
    anchor.isAwaitingInput ||= chat.isAwaitingInput
    byAnswer.set(chat.anchorMessageUuid, anchor)
  }
  const chats = statuses.slice(start, start + page.length).map((chat) => {
    const roster = rosters?.get(chat.id)
    return { ...chat, participants: roster?.people ?? [], agentParticipants: roster?.agents ?? [] }
  })
  return {
    chats,
    anchors: [...byAnswer.values()],
    nextCursor: start + chats.length < matches.length ? chats[chats.length - 1].id : null,
  }
}

export function markSideChatRead(
  actor: AgentOperations,
  parentSessionId: string,
  childId: string,
  userId: string,
  throughMessageUuid: string,
) {
  return actor.sessions.markSideChatRead(childId, parentSessionId, userId, throughMessageUuid)
}
