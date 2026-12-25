/**
 * Run from the repository root with "npx tsx scripts/stress-message-reconciliation.ts".
 *
 * Enumerate two sends of the same text racing a transcript refresh. Either
 * both sends originate in this window (after leaving and coming back), or
 * a teammate makes the second send. The actor and network are simulated.
 * The send barrier, order stamps and reconciliation are the renderer's.
 * The smaller single-send matrix runs in Vitest with the real query function.
 */
import { setImmediate as nextTurn } from 'node:timers/promises'
import { reconcilePendingMessages, type PendingMessage } from '@renderer/components/messages/pending-message'
import type { PeerUserMessage } from '@renderer/hooks/use-message-stream'
import type { MessagesPage } from '@renderer/hooks/use-messages'
import { beginMessageSend, nextMessageOrder, waitForMessageIds } from '@renderer/lib/message-refresh'
import { createUserMessage } from '@renderer/test/factories'
import type { PendingSend } from '@shared/lib/agent-actor'

Object.assign(globalThis, { window: new EventTarget() })
const signal = new AbortController().signal
const text = 'Same message'
const me = { id: 'me', name: 'Alice' }
const teammate = { id: 'other', name: 'Bob' }
const session = 'shared'
const ids = ['first', 'second']
const written = ids.map((id) => createUserMessage({ id, content: { text } }))

// The server knows the ID before it replies. The agent can pick it up
// and even finish writing it before the sender receives that reply.
const sends = [
  ['submit', 'register', 'acknowledge', 'pick up', 'write'],
  ['submit', 'register', 'pick up', 'acknowledge', 'write'],
  ['submit', 'register', 'pick up', 'write', 'acknowledge'],
] as const
type SendStep = { event: typeof sends[number][number]; index: number }
const refresh = ['start GET', 'freeze queue', 'read transcript', 'return GET'] as const
type Step = SendStep | typeof refresh[number]

// The first submit precedes the second by definition. Otherwise order
// only the steps within each request. An acknowledgment can overtake one.
function* schedules(first: SendStep[], second: SendStep[]) {
  const order: Step[] = []
  function* visit(a: number, b: number, r: number): Generator<Step[]> {
    if (a === first.length && b === second.length && r === refresh.length) yield order
    if (a < first.length) {
      order.push(first[a])
      yield* visit(a + 1, b, r)
      order.pop()
    }
    if (a && b < second.length) {
      order.push(second[b])
      yield* visit(a, b + 1, r)
      order.pop()
    }
    if (r < refresh.length) {
      order.push(refresh[r])
      yield* visit(a, b, r + 1)
      order.pop()
    }
  }
  yield* visit(0, 0, 0)
}

let renders = 0
async function check(order: Step[], shared: boolean) {
  const expected = new Set<string>()
  const queue = new Map<string, PendingSend>()
  const transcript: MessagesPage['messages'] = []
  const outstanding = new Map<string, () => void>()
  let local: PendingMessage[] = []
  let peers: PeerUserMessage[] = []
  let page: MessagesPage = { messages: [], nextCursor: null }
  const response: MessagesPage = { messages: [], nextCursor: null }
  let publishing: Promise<void> | undefined

  const render = (at: Step | 'settled' | 'next refresh') => {
    const view = reconcilePendingMessages({ ...page, local, peers, discarded: [], userId: me.id })
    const copies = page.messages.map((m) => m.id)
    for (const row of view.rows) copies.push(row.uuid ?? row.localId.slice('local-'.length))
    if (copies.length !== expected.size || !Array.from(expected).every((id) => copies.includes(id))
      || view.rows.some((row) => !!row.peer !== (shared && row.uuid === ids[1]))) {
      throw new Error(JSON.stringify({ at, shared, order, expected: [...expected], copies, view, page }))
    }
    if (view.resolved.length) local = local.filter((row) => !view.resolved.includes(row))
    if (view.removePeers.length) peers = peers.filter((peer) => !view.removePeers.includes(peer.uuid))
    renders++
  }

  for (const step of order) {
    if (step === 'start GET') response.pendingRead = nextMessageOrder()
    else if (step === 'freeze queue') response.pendingMessages = [...queue.values()]
    else if (step === 'read transcript') {
      response.messages = [...transcript]
      response.pendingMessages = response.pendingMessages!.filter((p) => !transcript.some((m) => m.id === p.uuid))
    } else if (step === 'return GET') {
      publishing = waitForMessageIds(session, signal).then(() => { page = response })
    } else {
      const { index, event } = step
      const uuid = ids[index]
      const sender = shared && index === 1 ? teammate : me
      const localId = 'local-' + uuid
      if (event === 'submit' && sender === me) {
        outstanding.set(uuid, beginMessageSend(session))
        local.push({ localId, text, sentAt: 1, queued: index === 1 })
        expected.add(uuid)
      } else if (event === 'register') {
        const message = { uuid, content: text, queued: true, sender, wroteAt: '2000-01-01T00:00:00Z' }
        queue.set(uuid, message)
        peers.push({ ...message, receivedAt: 2, receivedOrder: nextMessageOrder() })
        expected.add(uuid)
      } else if (event === 'acknowledge' && sender === me) {
        const entry = local.find((row) => row.localId === localId)
        if (!entry) throw new Error('Client copy retired before acknowledgment')
        Object.assign(entry, { uuid, queued: true, acknowledged: nextMessageOrder() })
        outstanding.get(uuid)!()
        outstanding.delete(uuid)
      } else if (event === 'pick up') {
        queue.set(uuid, { ...queue.get(uuid)!, pickedUp: true })
      } else if (event === 'write') {
        queue.delete(uuid)
        transcript.push(written[index])
      }
    }
    // Allow the real promise chain to publish even if a newer send is
    // still in flight. No network, timers, or sleeps determine the order.
    if (publishing && page !== response) await nextTurn()
    render(step)
  }
  await publishing
  render('settled')
  page = { messages: transcript, pendingMessages: [], pendingRead: nextMessageOrder(), nextCursor: null }
  render('next refresh')
  if (local.length || peers.length) throw new Error('A stale copy survived the next refresh')
}

async function main() {
  let count = 0
  for (const shared of [false, true]) {
    for (const a of sends) {
      for (const b of sends) {
        for (const order of schedules(a.map((event) => ({ event, index: 0 })), b.map((event) => ({ event, index: 1 })))) {
          await check(order, shared)
          count++
        }
      }
    }
  }
  // Two author choices, three ACK positions per send, all interleavings
  // of 5 + 5 + 4 steps, with the first submit fixed before the second.
  if (count !== 2_270_268) throw new Error('Incomplete enumeration of ' + count + ' schedules')
  console.log('Passed', count, 'schedules and', renders, 'render checks')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
