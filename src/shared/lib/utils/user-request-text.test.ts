import { describe, expect, it } from 'vitest'
import type { JsonlMessageEntry } from '@shared/lib/types/agent'
import { appendDictationNote } from './dictation-note'
import { appendMentions } from './mentions'
import { buildSignInMethodRequestMessage } from './sign-in-method-request'
import { userRequestText } from './user-request-text'

function userEntry(content: string | string[], extra: Record<string, unknown> = {}): JsonlMessageEntry {
  return {
    type: 'user', uuid: 'u', timestamp: '2026-01-24T10:00:00.000Z', sessionId: 's',
    message: { role: 'user', content: typeof content === 'string' ? content : content.map((text) => ({ type: 'text' as const, text })) },
    ...extra,
  } as JsonlMessageEntry
}
const merged = (...sends: string[]) => userEntry(sends, { mergedSendUuids: sends.slice(1).map((_, i) => `m${i}`) })

describe('userRequestText', () => {
  it('reads the request without what the app wrote for the agent', () => {
    const sent = appendDictationNote(appendMentions('Ask @Mike', [{ kind: 'user', id: 'mike-id', name: 'Mike' }]))
    expect(userRequestText(userEntry(sent))).toBe('Ask @Mike')
    expect(userRequestText(userEntry('<command-name>/deploy</command-name><command-args>prod</command-args>'))).toBe('/deploy prod')
  })

  it.each([
    ['a system notice', userEntry('[SYSTEM] The user left voice mode.')],
    ['the stop marker', userEntry(['[Request interrupted by user]'])],
    ['the stop marker for a tool', userEntry('[Request interrupted by user for tool use]')],
    ['text the runtime injected', userEntry('Base directory for this skill', { isMeta: true })],
    ['a compaction summary', userEntry('Summary', { isCompactSummary: true })],
    ['a command output', userEntry('<local-command-stdout>ok</local-command-stdout>')],
    ['nothing', userEntry('  ')],
  ])('skips %s', (_, entry) => {
    expect(userRequestText(entry)).toBeNull()
  })

  it('keeps the request the sign-in form sends, since the person asked for it', () => {
    const request = buildSignInMethodRequestMessage({ from: 'logins', username: 'dana', site: 'github.com' })
    expect(userRequestText(userEntry(request))).toContain('add a passkey to my account dana')
  })

  it('drops the notices the runtime merged in with a message, wherever they stand', () => {
    expect(userRequestText(merged('[SYSTEM] The user left voice mode.\n', 'Ship it'))).toBe('Ship it')
    expect(userRequestText(merged('Ship it\n', '[SYSTEM] The user left voice mode.'))).toBe('Ship it')
    expect(userRequestText(merged('Ship it\n', 'and tell me'))).toBe('Ship it\nand tell me')
    expect(userRequestText(merged('[SYSTEM] One\n', '[SYSTEM] Two'))).toBeNull()
  })
})
