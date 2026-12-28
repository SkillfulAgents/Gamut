import type { PendingSend } from '@shared/lib/agent-actor'
import { integrationMessageDisplaySchema, type IntegrationMessageDisplay } from '@shared/lib/agent-integrations/message-display-schema'
import type { ApiMessageOrBoundary } from '@shared/lib/types/api'
import type { PeerUserMessage } from '@renderer/hooks/use-message-stream'

/** The client owns the copy until the POST assigns the server's UUID.
 * The local ID is only a render key. It never keys author attribution. */
export interface PendingMessage {
  localId: string
  uuid?: string
  /** Order in this window when the POST assigned the UUID. */
  acknowledged?: number
  text: string
  sentAt: number
  /** Placement hint while sending, then the actor's decision. */
  queued?: boolean
  sender?: { id: string; name: string; email: string; image?: string | null; avatarColor?: string | null }
  /** A later mount of this session should not anchor this send again. */
  sendHandled?: boolean
}

export interface PendingRow extends PendingMessage {
  peer?: boolean
  pickedUp?: boolean
  discarded?: boolean
  integration?: IntegrationMessageDisplay
}

interface PendingView {
  local?: PendingMessage[]
  peers: PeerUserMessage[]
  messages?: ApiMessageOrBoundary[]
  pendingMessages?: PendingSend[]
  pendingRead?: number
  discarded: string[]
  userId?: string
}

/**
 * Decide what to draw in the same render as the transcript. Effects only
 * clean up the source stores. Identity always comes from the server, even
 * for two people sending exactly the same text at the same time.
 */
export function reconcilePendingMessages(view: PendingView) {
  const rows: PendingRow[] = []
  const resolved: PendingMessage[] = []
  const removePeers: string[] = []
  const rescued: PendingMessage[] = []
  const { local = [], peers, pendingMessages, pendingRead, userId } = view
  if (!local.length && !peers.length && !pendingMessages?.length) return { rows, resolved, removePeers, rescued }

  const persisted = new Set<string>()
  for (const row of view.messages ?? []) {
    if (row.type !== 'user') continue
    persisted.add(row.id)
    for (const uuid of row.mergedSendUuids ?? []) persisted.add(uuid)
  }
  const discarded = new Set(view.discarded)
  const known = new Set<string>()
  const byUuid = new Map(local.filter((p) => p.uuid).map((p) => [p.uuid, p]))
  // Actor order is everyone's order, including sends we missed on the stream.
  for (const message of pendingMessages ?? []) {
    const { uuid, sender, queued, pickedUp } = message
    if (known.has(uuid) || persisted.has(uuid) || discarded.has(uuid)) continue
    known.add(uuid)
    const own = byUuid.get(uuid)
    rows.push(own ? { ...own, queued, pickedUp, discarded: message.discarded } : {
      localId: uuid,
      uuid,
      text: message.content,
      sentAt: Date.parse(message.wroteAt),
      queued,
      pickedUp,
      discarded: message.discarded,
      sender: sender && { ...sender, email: '' },
      peer: !!message.readOnly || sender?.id !== userId,
      integration: integrationMessageDisplaySchema.safeParse(message.integration).data,
    })
  }
  const supersedes = (order?: number) =>
    pendingMessages !== undefined && pendingRead !== undefined && order !== undefined && pendingRead > order
  for (const message of local) {
    const { uuid } = message
    if (!uuid) {
      rows.push(message)
      continue
    }
    if (known.has(uuid)) continue
    known.add(uuid)
    if (persisted.has(uuid) || discarded.has(uuid) || supersedes(message.acknowledged)) {
      resolved.push(message)
      if (discarded.has(uuid) && !persisted.has(uuid)) rescued.push(message)
    } else {
      rows.push(message)
    }
  }
  for (const peer of peers) {
    const { uuid, sender } = peer
    if (known.has(uuid) || persisted.has(uuid) || discarded.has(uuid) || supersedes(peer.receivedOrder) ||
        (sender && sender.id === userId)) {
      removePeers.push(uuid)
      continue
    }
    known.add(uuid)
    rows.push({
      localId: uuid,
      uuid,
      text: peer.content,
      sentAt: peer.receivedAt,
      queued: peer.queued,
      sender: sender?.name ? { ...sender, name: sender.name, email: sender.email ?? '' } : undefined,
      peer: true,
      integration: peer.integration,
    })
  }
  return { rows, resolved, removePeers, rescued }
}

/** True for user messages that start a new turn — queued (mid-turn) messages don't end the turn they appear in. */
export function isTurnStartingUserMessage(m: { type: string; queued?: boolean }): boolean {
  return m.type === 'user' && !m.queued
}
