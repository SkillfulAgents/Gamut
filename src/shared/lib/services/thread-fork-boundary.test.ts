import { describe, expect, it } from 'vitest'
import { findThreadForkBoundary, type ThreadBoundaryEntry } from './thread-fork-boundary'

// Transcript uuids are real uuids: the container only forks through one.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

let clock = 0
const base = (uuid: string) => ({ uuid, parentUuid: null, sessionId: 'parent', timestamp: new Date(++clock * 1000).toISOString() })

const user = (n: number, text: string, extra: Partial<ThreadBoundaryEntry> = {}): ThreadBoundaryEntry =>
  ({ ...base(id(n)), type: 'user', message: { role: 'user', content: text }, ...extra }) as ThreadBoundaryEntry

/** One row of an assistant message; the CLI writes each block as a row carrying the message's stop reason. */
const assistant = (
  n: number,
  messageId: string,
  stop: 'end_turn' | 'tool_use',
  block: { text?: string; thinking?: string; toolUse?: string },
): ThreadBoundaryEntry => ({
  ...base(id(n)),
  type: 'assistant',
  message: {
    role: 'assistant',
    id: messageId,
    stop_reason: stop,
    content: [
      block.toolUse
        ? { type: 'tool_use', id: block.toolUse, name: 'Read', input: {} }
        : block.thinking
          ? { type: 'thinking', thinking: block.thinking }
          : { type: 'text', text: block.text ?? '' },
    ],
  },
}) as ThreadBoundaryEntry

const toolResult = (n: number, toolUseId: string): ThreadBoundaryEntry =>
  ({ ...base(id(n)), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] } }) as ThreadBoundaryEntry

const compactBoundary = (n: number): ThreadBoundaryEntry =>
  ({ uuid: id(n), type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', isMeta: false, timestamp: new Date(++clock * 1000).toISOString() })

const idle = { sessionIsRunning: false }
const running = { sessionIsRunning: true }

/** Two finished turns: a plain answer, then one that used a tool. */
const twoTurns = (): ThreadBoundaryEntry[] => [
  user(1, 'What is the plan?'),
  assistant(2, 'msg_a', 'end_turn', { thinking: 'hmm' }),
  assistant(3, 'msg_a', 'end_turn', { text: 'The plan is to ship on Friday.' }),
  user(4, 'Check the file'),
  assistant(5, 'msg_b', 'tool_use', { text: 'Reading it.' }),
  assistant(6, 'msg_b', 'tool_use', { toolUse: 'tool-1' }),
  toolResult(7, 'tool-1'),
  assistant(8, 'msg_c', 'end_turn', { text: 'The file looks right.' }),
]

describe('findThreadForkBoundary', () => {
  it('forks through the last row of an answer that finished its turn', async () => {
    // The message list shows the answer under its first row, here a thinking block.
    expect(await findThreadForkBoundary(twoTurns(), id(2), idle)).toEqual({
      kind: 'found', upToMessageId: id(3), anchorText: 'The plan is to ship on Friday.',
    })
  })

  it('forks through the end of the turn a mid-turn assistant message belongs to', async () => {
    expect(await findThreadForkBoundary(twoTurns(), id(5), idle)).toMatchObject({ kind: 'found', upToMessageId: id(8), anchorText: 'Reading it.' })
  })

  it('forks through the answer to a user message', async () => {
    expect(await findThreadForkBoundary(twoTurns(), id(1), idle)).toEqual({
      kind: 'found', upToMessageId: id(3), anchorText: 'What is the plan?',
    })
    expect(await findThreadForkBoundary(twoTurns(), id(4), idle)).toMatchObject({ kind: 'found', upToMessageId: id(8) })
  })

  it('does not read past the boundary it found', async () => {
    let read = 0
    function* rows() {
      for (const row of twoTurns()) {
        read++
        yield row
      }
    }
    await findThreadForkBoundary(rows(), id(1), idle)
    // Through the user row that follows the answer, which proves the answer is complete.
    expect(read).toBe(4)
  })

  it('refuses while the turn that holds the anchor answer is still running', async () => {
    const rows = [...twoTurns(), user(9, 'And now?'), assistant(10, 'msg_d', 'tool_use', { text: 'Working on it.' }), assistant(11, 'msg_d', 'tool_use', { toolUse: 'tool-2' })]
    expect(await findThreadForkBoundary(rows, id(10), running)).toEqual({ kind: 'not-ready' })
  })

  it('falls back to the last finished answer when the turn after the anchor never finished', async () => {
    // Stopped or failed: nothing is running, and no answer closes the turn.
    const rows = [...twoTurns(), user(9, 'And now?'), assistant(10, 'msg_d', 'tool_use', { toolUse: 'tool-2' })]
    expect(await findThreadForkBoundary(rows, id(10), idle)).toMatchObject({ kind: 'found', upToMessageId: id(8) })
    // A user message can be discussed while its answer is being written: the copy ends before it.
    expect(await findThreadForkBoundary(rows, id(9), running)).toMatchObject({ kind: 'found', upToMessageId: id(8), anchorText: 'And now?' })
  })

  it('uses a later turn that finished after an interrupted anchor turn', async () => {
    const rows = [
      user(1, 'Start'),
      assistant(2, 'msg_a', 'tool_use', { text: 'On it.' }),
      assistant(3, 'msg_a', 'tool_use', { toolUse: 'tool-1' }),
      // Interrupted: the call was answered, the turn never ended.
      toolResult(4, 'tool-1'),
      user(5, 'Never mind, summarize'),
      assistant(6, 'msg_b', 'end_turn', { text: 'Summary.' }),
    ]
    expect(await findThreadForkBoundary(rows, id(2), idle)).toMatchObject({ kind: 'found', upToMessageId: id(6) })
  })

  it('never forks at an answer written while a tool call was unanswered', async () => {
    const rows = [
      user(1, 'Start'),
      assistant(2, 'msg_a', 'tool_use', { toolUse: 'tool-1' }),
      // A background call still open when the model ended its turn.
      assistant(3, 'msg_b', 'end_turn', { text: 'Started it.' }),
      toolResult(4, 'tool-1'),
      assistant(5, 'msg_c', 'end_turn', { text: 'It finished.' }),
    ]
    expect(await findThreadForkBoundary(rows, id(1), idle)).toMatchObject({ kind: 'found', upToMessageId: id(5) })
  })

  it('counts tool calls left open before a compaction as closed by it', async () => {
    const rows = [
      user(1, 'Long task'),
      assistant(2, 'msg_a', 'tool_use', { toolUse: 'tool-1' }),
      // Compacted mid-turn: tool-1's result is not part of what follows.
      compactBoundary(3),
      user(4, 'Summary of the conversation so far', { isCompactSummary: true }),
      assistant(5, 'msg_b', 'end_turn', { text: 'Done with the long task.' }),
    ]
    expect(await findThreadForkBoundary(rows, id(1), idle)).toMatchObject({ kind: 'found', upToMessageId: id(5) })
  })

  it('keeps a boundary from before a later compaction', async () => {
    const rows = [...twoTurns(), compactBoundary(9), user(10, 'Summary', { isCompactSummary: true }), user(11, 'Next'), assistant(12, 'msg_d', 'end_turn', { text: 'Next answer.' })]
    expect(await findThreadForkBoundary(rows, id(2), idle)).toMatchObject({ kind: 'found', upToMessageId: id(3) })
  })

  it('ignores sidechain, meta, error and synthetic rows as boundaries', async () => {
    const skipped = (n: number, extra: object): ThreadBoundaryEntry =>
      ({ ...assistant(n, `msg_${n}`, 'end_turn', { text: 'not an answer' }), ...extra }) as ThreadBoundaryEntry
    const rows = [
      user(1, 'Start'),
      skipped(2, { isSidechain: true }),
      skipped(3, { isMeta: true }),
      skipped(4, { isApiErrorMessage: true }),
      skipped(5, { error: 'rate_limit' }),
      skipped(6, { message: { role: 'assistant', id: 'msg_6', model: '<synthetic>', stop_reason: 'end_turn', content: [{ type: 'text', text: 'not an answer' }] } }),
      assistant(7, 'msg_real', 'end_turn', { text: 'The answer.' }),
    ]
    expect(await findThreadForkBoundary(rows, id(1), idle)).toMatchObject({ kind: 'found', upToMessageId: id(7) })
  })

  it('finds a message sent with others in one user turn', async () => {
    const rows = [user(1, 'Second of two', { mergedSendUuids: [id(90)] }), assistant(2, 'msg_a', 'end_turn', { text: 'Both noted.' })]
    expect(await findThreadForkBoundary(rows, id(90), idle)).toMatchObject({ kind: 'found', upToMessageId: id(2) })
  })

  it('says so when the message is not in the session', async () => {
    expect(await findThreadForkBoundary(twoTurns(), id(99), idle)).toEqual({ kind: 'anchor-missing' })
    // A sidechain row is not a message of the conversation.
    const rows = [{ ...user(1, 'Inside a subagent'), isSidechain: true } as ThreadBoundaryEntry, ...twoTurns().slice(1)]
    expect(await findThreadForkBoundary(rows, id(1), idle)).toEqual({ kind: 'anchor-missing' })
  })

  it('refuses when no answer has finished at all', async () => {
    expect(await findThreadForkBoundary([user(1, 'Hello')], id(1), running)).toEqual({ kind: 'not-ready' })
    expect(await findThreadForkBoundary([user(1, 'Hello')], id(1), idle)).toEqual({ kind: 'not-ready' })
  })

  it('names the thread in plain text, without the answer\'s markdown', async () => {
    const rows = [user(1, 'Suggest a name'), assistant(2, 'msg_a', 'end_turn', { text: '## Name\n\n**Project Clearview**: easier to `see` and answer.' })]
    expect(await findThreadForkBoundary(rows, id(2), idle)).toMatchObject({ anchorText: 'Name Project Clearview: easier to see and answer.' })
  })

  it('shortens a long anchor message for the thread name', async () => {
    const long = `${'word '.repeat(40)}end`
    const result = await findThreadForkBoundary([user(1, `  ${long}\n\nmore`), assistant(2, 'msg_a', 'end_turn', { text: 'ok' })], id(1), idle)
    expect(result.kind === 'found' && result.anchorText.length).toBeLessThanOrEqual(80)
    expect(result.kind === 'found' && result.anchorText.startsWith('word word')).toBe(true)
  })
})
