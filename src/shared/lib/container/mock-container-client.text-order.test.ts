import { expect, it, vi } from 'vitest'
import { MockContainerClient, SimpleTextResponseScenario } from './mock-container-client'

function stallEventLoop(ms: number): void {
  const end = Date.now() + ms
  while (Date.now() < end) { /* block */ }
}

it('streams the words in order when the event loop stalls next to another 50 ms timer', async () => {
  const client = new MockContainerClient({ agentId: 'test-agent' })
  const events: Array<{ type: string; event?: { type: string; delta?: { text: string } } }> = []
  vi.spyOn(client, 'emitStreamMessage').mockImplementation((_sessionId, message) => {
    events.push(message.content as (typeof events)[number])
  })
  vi.spyOn(client, 'writeJsonlEntry').mockImplementation(() => {})
  const text = 'This is a mock response from the E2E test container.'

  // Same duration as the word "response", and started earlier, like a vi.waitFor poll.
  setTimeout(() => {}, 50)
  await new Promise(resolve => setTimeout(resolve, 8))
  new SimpleTextResponseScenario(text).execute('session-1', client, 'Hello')
  setTimeout(() => stallEventLoop(60), 25)

  await vi.waitFor(() => expect(events.at(-1)?.type).toBe('result'))
  expect(events.map(event => event.event?.delta?.text ?? '').join('')).toBe(text)
  expect(events.filter(event => !event.event?.delta).map(event => event.event?.type ?? event.type)).toEqual([
    'message_start', 'content_block_start', 'content_block_stop', 'message_stop', 'result',
  ])
})
