import { describe, it, expect } from 'vitest'
import type { PendingSend } from '@shared/lib/agent-actor'
import type { PeerUserMessage } from '@renderer/hooks/use-message-stream'
import { createUserMessage, createAssistantMessage } from '@renderer/test/factories'
import { reconcilePendingMessages, type PendingMessage } from './pending-message'

const text = 'Do it again'
const mine = { id: 'a', name: 'Alice' }
const other = { id: 'b', name: 'Bob' }
const local: PendingMessage = { localId: 'local', text, sentAt: 0, queued: true }
const ack = { ...local, uuid: 'u1', acknowledged: 5 }
const send: PendingSend = { uuid: 'u1', sender: mine, content: text, queued: true, wroteAt: new Date(0).toISOString() }
const peer: PeerUserMessage = { uuid: 'u2', sender: other, content: text, queued: true, receivedAt: 0, receivedOrder: 4 }
const remote: PendingSend = { ...send, uuid: peer.uuid, sender: other }
const persisted = createUserMessage({ id: 'u1', content: { text } })
const merged = createUserMessage({ id: 'u3', mergedSendUuids: ['u1', 'u2'] })

function view(inputs: Partial<Parameters<typeof reconcilePendingMessages>[0]> = {}) {
  return reconcilePendingMessages({ local: [ack], peers: [], userId: mine.id, discarded: [], ...inputs })
}

describe('outstanding messages in a refreshed transcript', () => {
  it.each([
    ['before the first GET', undefined, undefined],
    ['an old host without a snapshot', undefined, 10],
    ['a cached empty queue', [], 1],
    ['a GET started before acknowledgment that finishes after it', [], 4],
    ['order is unknown', [], undefined],
    ['the same read as the acknowledgment', [], 5],
  ] as const)('keeps an acknowledged send on %s', (_, pending, pendingRead) => {
    const result = view({ pendingMessages: pending && [...pending], pendingRead })
    expect(result.rows).toEqual([ack])
    expect(result.resolved).toEqual([])
  })

  it.each([undefined, 1, 4, 5, 6, Number.MAX_SAFE_INTEGER])('never reconciles away a send before the POST resolves (read %s)', (pendingRead) => {
    const result = view({
      local: [local], pendingRead, pendingMessages: [remote],
      messages: [createUserMessage({ id: 'old', content: { text }, createdAt: new Date(local.sentAt) })],
    })
    expect(result.rows.map((r) => r.localId)).toEqual(['u2', 'local'])
    expect(result.resolved).toEqual([])
    expect(result.rescued).toEqual([])
  })

  it('retires a send on a later authoritative empty snapshot, even when no visible row has its ID', () => {
    const result = view({ messages: [createAssistantMessage()], pendingMessages: [], pendingRead: 6 })
    expect(result.rows).toEqual([])
    expect(result.resolved).toEqual([ack])
    expect(result.rescued).toEqual([])
  })

  it('does not let a single GET clear a newer acknowledgment', () => {
    const second = { ...ack, localId: 'new', uuid: 'u2', acknowledged: 7 }
    const result = view({ local: [ack, second], pendingMessages: [], pendingRead: 6 })
    expect(result.rows).toEqual([second])
    expect(result.resolved).toEqual([ack])
  })

  it('uses actor order, preserves the local key and accepts the authoritative turn decision', () => {
    const result = view({ pendingMessages: [remote, { ...send, queued: false }], pendingRead: 6 })
    expect(result.rows.map((r) => r.localId)).toEqual(['u2', 'local'])
    expect(result.rows[0]).toMatchObject({ peer: true, sender: other, queued: true })
    expect(result.rows[1]).toMatchObject({ uuid: 'u1', queued: false })
    expect(result.resolved).toEqual([])
  })

  it('shows a send from another window of the same user and supports a single-user host without an author', () => {
    expect(view({ local: [], pendingMessages: [send] }).rows[0]).toMatchObject({ peer: false, uuid: 'u1' })
    const solo = view({ local: [], userId: undefined, pendingMessages: [{ ...send, sender: undefined }] })
    expect(solo.rows[0]).toMatchObject({ peer: false, uuid: 'u1' })
  })

  it('keeps a senderless host notice visible through echo, refresh and write without offering Cancel', () => {
    const notice = { ...peer, sender: undefined }
    const snapshot = { ...remote, sender: undefined, readOnly: true as const }
    const inputs = { local: [], peers: [notice], userId: undefined }
    expect(view(inputs).rows).toMatchObject([{ uuid: notice.uuid, peer: true }])
    expect(view({ ...inputs, pendingMessages: [snapshot] }).rows).toMatchObject([{ uuid: notice.uuid, peer: true }])
    expect(view({ ...inputs, pendingMessages: [snapshot], messages: [createUserMessage({ id: notice.uuid })] }).rows).toEqual([])
  })

  it('a newer echo survives an older empty GET, then a new GET replaces its stale queued flag', () => {
    const before = view({ local: [], pendingMessages: [], pendingRead: 3, peers: [peer] })
    expect(before.rows).toHaveLength(1)
    expect(before.removePeers).toEqual([])
    const after = view({ local: [], pendingMessages: [{ ...remote, pickedUp: true }], pendingRead: 5, peers: [peer] })
    expect(after.rows).toHaveLength(1)
    expect(after.rows[0]).toMatchObject({ uuid: 'u2', pickedUp: true })
    expect(after.removePeers).toEqual(['u2'])
    expect(view({ local: [], pendingMessages: [], pendingRead: 6, peers: [peer] }).rows).toEqual([])
  })

  it('matches a local send, a peer and their duplicate echoes against one merged transcript row', () => {
    const result = view({
      messages: [merged], pendingMessages: [send, remote, remote], pendingRead: 6,
      peers: [peer, { ...peer, uuid: send.uuid, sender: mine }],
    })
    expect(result.resolved).toEqual([ack])
    expect(result.rows).toEqual([])
    expect(result.removePeers).toEqual(['u2', 'u1'])
  })

  it('resolves only the exact ID across simultaneous identical sends, preserving the others', () => {
    const second = { ...ack, localId: 'next', uuid: 'u3' }
    const result = view({
      local: [ack, second], messages: [persisted], pendingRead: 7,
      pendingMessages: [send, remote, { ...send, uuid: 'u3' }], peers: [peer],
    })
    expect(result.rows.map((r) => r.uuid)).toEqual(['u2', 'u3'])
    expect(result.resolved).toEqual([ack])
  })

  it('an explicit discard wins over a stale queue, but a persisted copy is never restored to the draft', () => {
    const discarded = ['u1', 'u1', 'u2']
    const inputs = { pendingMessages: [send, remote], peers: [peer], discarded }
    expect(view(inputs)).toMatchObject({ rows: [], resolved: [ack], rescued: [ack] })
    expect(view({ ...inputs, messages: [persisted] })).toMatchObject({ rows: [], resolved: [ack], rescued: [] })
    expect(view({ ...inputs, local: [local] })).toMatchObject({ rows: [local], resolved: [], rescued: [] })
  })

  it('keeps all distinct IDs across a burst larger than the old pickup history and a full page', () => {
    const many = Array.from({ length: 800 }, (_, i) => ({ ...send, uuid: String(i) }))
    const pendingMessages = many.slice(-420)
    const messages = many.slice(80, 380).map(({ uuid }) => createUserMessage({ id: uuid }))
    const result = view({
      pendingMessages, pendingRead: 6, messages,
      local: many.map(({ uuid }) => ({ ...ack, localId: 'l' + uuid, uuid })),
    })
    expect(result.rows.map((r) => r.uuid)).toEqual(pendingMessages.map((p) => p.uuid))
    expect(result.resolved).toHaveLength(380)
  })
})
