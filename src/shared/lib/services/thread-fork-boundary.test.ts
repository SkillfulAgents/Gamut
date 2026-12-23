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

/** A third turn that never finished: still running, stopped, or killed with its tool call open. */
const unfinishedTurn = (): ThreadBoundaryEntry[] => [
  ...twoTurns(),
  user(9, 'And now?'),
  assistant(10, 'msg_d', 'tool_use', { text: 'Working on it.' }),
  assistant(11, 'msg_d', 'tool_use', { toolUse: 'tool-2' }),
]

describe('findThreadForkBoundary', () => {
  describe('a message whose turn finished', () => {
    it('forks through the last row of the answer that ended the turn', async () => {
      // The message list shows the answer under its first row, here a thinking block.
      expect(await findThreadForkBoundary(twoTurns(), id(2))).toEqual({
        kind: 'found', upToMessageId: id(3), anchorText: 'The plan is to ship on Friday.', endsAtUnansweredRequest: false,
      })
    })

    it('forks through the end of the turn a mid-turn assistant message belongs to', async () => {
      expect(await findThreadForkBoundary(twoTurns(), id(5))).toMatchObject({ kind: 'found', upToMessageId: id(8), anchorText: 'Reading it.' })
    })

    it('forks through the answer to a user message', async () => {
      expect(await findThreadForkBoundary(twoTurns(), id(1))).toEqual({
        kind: 'found', upToMessageId: id(3), anchorText: 'What is the plan?', endsAtUnansweredRequest: false,
      })
      expect(await findThreadForkBoundary(twoTurns(), id(4))).toMatchObject({ kind: 'found', upToMessageId: id(8), endsAtUnansweredRequest: false })
    })

    it('does not read past the turn', async () => {
      let read = 0
      function* rows() {
        for (const row of twoTurns()) {
          read++
          yield row
        }
      }
      await findThreadForkBoundary(rows(), id(1))
      // Through the prompt that follows the answer, which proves the turn is over.
      expect(read).toBe(4)
    })

    it('is not held back by an earlier turn that was cut off in the middle of a tool call', async () => {
      const rows = [
        user(1, 'Start'),
        // Killed mid-tool: tool-1 never gets a result.
        assistant(2, 'msg_a', 'tool_use', { toolUse: 'tool-1' }),
        user(3, 'Are you there?'),
        assistant(4, 'msg_b', 'end_turn', { text: 'Yes.' }),
        user(5, 'Good. Summarize'),
        assistant(6, 'msg_c', 'end_turn', { text: 'Summary.' }),
      ]
      expect(await findThreadForkBoundary(rows, id(3))).toMatchObject({ kind: 'found', upToMessageId: id(4) })
      expect(await findThreadForkBoundary(rows, id(6))).toMatchObject({ kind: 'found', upToMessageId: id(6) })
    })

    it('reads a turn through what sits inside it: tool results, the CLI\'s notes, a compaction, queued and people-only messages', async () => {
      const rows = [
        user(1, 'Long task'),
        assistant(2, 'msg_a', 'tool_use', { toolUse: 'tool-1' }),
        toolResult(3, 'tool-1'),
        user(4, 'Base directory for this skill', { isMeta: true }),
        user(5, 'Also check the tests', { isQueuedCommand: true }),
        user(6, 'Maya, can you cover Tuesday?', { queueTranscriptOnly: true }),
        compactBoundary(7),
        user(8, 'Summary of the conversation so far', { isCompactSummary: true }),
        assistant(9, 'msg_b', 'end_turn', { thinking: 'hmm' }),
        // Queued while the answer was written: it sits between the answer's rows.
        user(10, 'Thanks', { isQueuedCommand: true }),
        assistant(11, 'msg_b', 'end_turn', { text: 'Done with the long task.' }),
      ]
      for (const anchor of [1, 2, 5, 6, 9]) {
        expect(await findThreadForkBoundary(rows, id(anchor))).toMatchObject({ kind: 'found', upToMessageId: id(11) })
      }
    })

    it('ignores sidechain, meta, error and synthetic rows as the end of a turn', async () => {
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
      expect(await findThreadForkBoundary(rows, id(1))).toMatchObject({ kind: 'found', upToMessageId: id(7) })
    })

    it('finds a message sent with others in one user turn', async () => {
      const rows = [user(1, 'Second of two', { mergedSendUuids: [id(90)] }), assistant(2, 'msg_a', 'end_turn', { text: 'Both noted.' })]
      expect(await findThreadForkBoundary(rows, id(90))).toMatchObject({ kind: 'found', upToMessageId: id(2) })
    })
  })

  describe('a message someone sent, whose turn has not finished', () => {
    it('forks through the prompt while its turn is running', async () => {
      expect(await findThreadForkBoundary(unfinishedTurn(), id(9))).toEqual({ kind: 'found', upToMessageId: id(9), anchorText: 'And now?', endsAtUnansweredRequest: true })
      // Nothing answered yet.
      expect(await findThreadForkBoundary([user(1, 'Hello')], id(1))).toEqual({ kind: 'found', upToMessageId: id(1), anchorText: 'Hello', endsAtUnansweredRequest: true })
    })

    it('forks through the prompt of a stopped turn, even when later turns finished', async () => {
      const rows = [...unfinishedTurn(), user(12, 'Never mind, summarize'), assistant(13, 'msg_e', 'end_turn', { text: 'Summary.' })]
      expect(await findThreadForkBoundary(rows, id(9))).toMatchObject({ kind: 'found', upToMessageId: id(9), endsAtUnansweredRequest: true })
    })

    it('forks through the row that holds a message sent with others, under the row\'s own id', async () => {
      const rows = [...twoTurns(), user(9, 'Second of two', { mergedSendUuids: [id(90)] })]
      expect(await findThreadForkBoundary(rows, id(90))).toMatchObject({ kind: 'found', upToMessageId: id(9), endsAtUnansweredRequest: true })
    })

    it('forks through a message written for people only, which no answer follows', async () => {
      const rows = [
        ...twoTurns(),
        user(9, 'Maya, can you cover Tuesday?', { queueTranscriptOnly: true }),
        user(10, 'Tuesday works', { queueTranscriptOnly: true }),
        user(11, 'Next'),
        assistant(12, 'msg_d', 'end_turn', { text: 'Next answer.' }),
      ]
      // Every request before it was answered: the copy ends with nothing left to carry out.
      expect(await findThreadForkBoundary(rows, id(9))).toMatchObject({ kind: 'found', upToMessageId: id(9), endsAtUnansweredRequest: false })
    })

    it('says a request is unanswered for a message written for people only inside a turn that has not finished', async () => {
      const rows = [...unfinishedTurn(), user(12, 'Maya, can you cover Tuesday?', { queueTranscriptOnly: true })]
      expect(await findThreadForkBoundary(rows, id(12))).toMatchObject({ kind: 'found', upToMessageId: id(12), endsAtUnansweredRequest: true })
    })

    it('refuses one the container could not fork through: a row the host wrote under another id', async () => {
      const rows = [...twoTurns(), { ...user(9, 'And now?'), uuid: 'host-row-1' } as ThreadBoundaryEntry]
      expect(await findThreadForkBoundary(rows, 'host-row-1')).toEqual({ kind: 'not-ready' })
    })
  })

  describe('any other message of a turn that has not finished', () => {
    it('refuses an answer that is still being written', async () => {
      expect(await findThreadForkBoundary(unfinishedTurn(), id(10))).toEqual({ kind: 'not-ready' })
    })

    it('refuses an answer of a stopped turn, even when later turns finished', async () => {
      const rows = [...unfinishedTurn(), user(12, 'Never mind, summarize'), assistant(13, 'msg_e', 'end_turn', { text: 'Summary.' })]
      expect(await findThreadForkBoundary(rows, id(10))).toEqual({ kind: 'not-ready' })
    })

    it('refuses a message queued into it', async () => {
      const rows = [...unfinishedTurn(), user(12, 'Also check the tests', { isQueuedCommand: true })]
      expect(await findThreadForkBoundary(rows, id(12))).toEqual({ kind: 'not-ready' })
    })
  })

  it('says so when the message is not in the session', async () => {
    expect(await findThreadForkBoundary(twoTurns(), id(99))).toEqual({ kind: 'anchor-missing' })
    // A sidechain row is not a message of the conversation.
    const rows = [{ ...user(1, 'Inside a subagent'), isSidechain: true } as ThreadBoundaryEntry, ...twoTurns().slice(1)]
    expect(await findThreadForkBoundary(rows, id(1))).toEqual({ kind: 'anchor-missing' })
  })

  it('names the thread in plain text, without the answer\'s markdown', async () => {
    const rows = [user(1, 'Suggest a name'), assistant(2, 'msg_a', 'end_turn', { text: '## Name\n\n**Project Clearview**: easier to `see` and answer.' })]
    expect(await findThreadForkBoundary(rows, id(2))).toMatchObject({ anchorText: 'Name Project Clearview: easier to see and answer.' })
  })

  it('shortens a long anchor message for the thread name', async () => {
    const long = `${'word '.repeat(40)}end`
    const result = await findThreadForkBoundary([user(1, `  ${long}\n\nmore`), assistant(2, 'msg_a', 'end_turn', { text: 'ok' })], id(1))
    expect(result.kind === 'found' && result.anchorText.length).toBeLessThanOrEqual(80)
    expect(result.kind === 'found' && result.anchorText.startsWith('word word')).toBe(true)
  })
})
