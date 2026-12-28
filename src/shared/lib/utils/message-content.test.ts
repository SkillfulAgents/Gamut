import { describe, expect, it } from 'vitest'
import type { JsonlMessageEntry } from '@shared/lib/types/agent'
import { messageTextContent, parseCommandMessage, splitSends } from './message-content'

function userEntry(texts: string[], mergedSendUuids?: string[]): JsonlMessageEntry {
  return {
    type: 'user', uuid: 'u', timestamp: '2026-01-24T10:00:00.000Z', sessionId: 's', mergedSendUuids,
    message: { role: 'user', content: texts.map((text) => ({ type: 'text' as const, text })) },
  } as JsonlMessageEntry
}

describe('messageTextContent and splitSends', () => {
  it('gives back each send the runtime merged into one turn', () => {
    const content = messageTextContent(userEntry(['First line\n\n', 'second'], ['other']))
    expect(content).toEqual({ text: 'First line\n\nsecond', sendOffsets: [12] })
    expect(splitSends(content)).toEqual(['First line\n', 'second'])
  })

  it('reads the blocks of an unmerged message as one text', () => {
    const content = messageTextContent(userEntry(['a', 'b']))
    expect(content).toEqual({ text: 'ab' })
    expect(splitSends(content)).toEqual(['ab'])
  })
})

describe('parseCommandMessage', () => {
  // --------------------------------------------------------------------------
  // Slash command detection (various tag orderings)
  // --------------------------------------------------------------------------

  describe('slash command detection', () => {
    it('parses command-message first, then command-name, then command-args (skill format)', () => {
      const text = '<command-message>clickhouse-query</command-message>\n<command-name>/clickhouse-query</command-name>\n<command-args>how many inference logs today?</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/clickhouse-query how many inference logs today?',
      })
    })

    it('parses command-name first, then command-message, then empty command-args (local command format)', () => {
      const text = '<command-name>/context</command-name> <command-message>context</command-message> <command-args></command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/context',
      })
    })

    it('parses command-name only (minimal format)', () => {
      const text = '<command-name>/compact</command-name>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/compact',
      })
    })

    it('parses command-name without leading slash', () => {
      const text = '<command-name>context</command-name>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/context',
      })
    })

    it('parses command-name + command-args without command-message', () => {
      const text = '<command-name>/query</command-name>\n<command-args>SELECT * FROM users</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/query SELECT * FROM users',
      })
    })

    it('parses command-message + command-name without command-args', () => {
      const text = '<command-message>clear</command-message>\n<command-name>/clear</command-name>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/clear',
      })
    })

    it('handles tags separated by spaces', () => {
      const text = '<command-message>foo</command-message> <command-name>/foo</command-name> <command-args>bar</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/foo bar',
      })
    })

    it('handles tags separated by newlines', () => {
      const text = '<command-message>foo</command-message>\n<command-name>/foo</command-name>\n<command-args>bar baz</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/foo bar baz',
      })
    })

    it('handles tags separated by mixed whitespace', () => {
      const text = '<command-message>test</command-message>\n  \t<command-name>/test</command-name>  \n<command-args>arg</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/test arg',
      })
    })
  })

  // --------------------------------------------------------------------------
  // Command output detection
  // --------------------------------------------------------------------------

  describe('command output detection', () => {
    it('parses local-command-stdout with simple content', () => {
      const text = '<local-command-stdout>Hello world</local-command-stdout>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'command-output',
        text: 'Hello world',
      })
    })

    it('parses local-command-stdout with multiline content', () => {
      const text = '<local-command-stdout>Context items:\n- file1.ts\n- file2.ts\n- dir/file3.tsx</local-command-stdout>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'command-output',
        text: 'Context items:\n- file1.ts\n- file2.ts\n- dir/file3.tsx',
      })
    })

    it('parses local-command-stdout with empty content', () => {
      const text = '<local-command-stdout></local-command-stdout>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'command-output',
        text: '',
      })
    })

    it('parses local-command-stdout with special characters', () => {
      const text = '<local-command-stdout>Path: /home/user & "quotes" \'single\' <angle></local-command-stdout>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'command-output',
        text: 'Path: /home/user & "quotes" \'single\' <angle>',
      })
    })

    it('parses local-command-stdout with unicode', () => {
      const text = '<local-command-stdout>Status: OK 🎉 世界</local-command-stdout>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'command-output',
        text: 'Status: OK 🎉 世界',
      })
    })
  })

  // --------------------------------------------------------------------------
  // Args handling
  // --------------------------------------------------------------------------

  describe('args handling', () => {
    it('trims whitespace from args', () => {
      const text = '<command-name>/query</command-name>\n<command-args>  SELECT * FROM users  </command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/query SELECT * FROM users',
      })
    })

    it('treats whitespace-only args as no args', () => {
      const text = '<command-name>/context</command-name>\n<command-args>   </command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/context',
      })
    })

    it('preserves multiline args', () => {
      const text = '<command-name>/query</command-name>\n<command-args>SELECT *\nFROM users\nWHERE id = 1</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/query SELECT *\nFROM users\nWHERE id = 1',
      })
    })

    it('handles args with XML-like content', () => {
      const text = '<command-name>/run</command-name>\n<command-args>echo "<div>hello</div>"</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/run echo "<div>hello</div>"',
      })
    })

    it('handles args containing literal </command-args> text', () => {
      // Edge case: args content includes closing tag text
      const text = '<command-name>/echo</command-name>\n<command-args>test </command-args> more</command-args>'
      const result = parseCommandMessage({ text })
      // Non-greedy match should capture up to the FIRST </command-args>
      expect(result).toBeNull() // " more" remains after stripping, so it's rejected
    })
  })

  // --------------------------------------------------------------------------
  // Non-matching (should return null)
  // --------------------------------------------------------------------------

  describe('non-matching messages', () => {
    it('returns null for plain text', () => {
      expect(parseCommandMessage({ text: 'Hello world' })).toBeNull()
    })

    it('returns null for empty string', () => {
      expect(parseCommandMessage({ text: '' })).toBeNull()
    })

    it('returns null for whitespace-only string', () => {
      expect(parseCommandMessage({ text: '   \n\t  ' })).toBeNull()
    })

    it('returns null for partial XML tags', () => {
      expect(parseCommandMessage({ text: '<command-name>test' })).toBeNull()
    })

    it('returns null for unclosed command-name tag', () => {
      expect(parseCommandMessage({ text: '<command-name>test</command-name' })).toBeNull()
    })

    it('returns null for text with command-name embedded in other content', () => {
      expect(parseCommandMessage({ text: 'Please run <command-name>test</command-name> for me' })).toBeNull()
    })

    it('returns null for regular HTML/XML-like content', () => {
      expect(parseCommandMessage({ text: '<div>Hello</div>' })).toBeNull()
    })

    it('returns null for markdown with angle brackets', () => {
      expect(parseCommandMessage({ text: 'Use `<component>` in your code' })).toBeNull()
    })

    it('returns null for text mentioning command-name as literal text', () => {
      expect(parseCommandMessage({ text: 'The <command-name> tag is used for commands' })).toBeNull()
    })

    it('returns null for user message that looks similar but has extra text', () => {
      expect(parseCommandMessage({ text: '<command-name>/test</command-name> but also some extra text here' })).toBeNull()
    })

    it('returns null for message with only command-message (no command-name)', () => {
      expect(parseCommandMessage({ text: '<command-message>test</command-message>' })).toBeNull()
    })

    it('returns null for message with only command-args (no command-name)', () => {
      expect(parseCommandMessage({ text: '<command-args>some args</command-args>' })).toBeNull()
    })
  })

  // --------------------------------------------------------------------------
  // Whitespace / trimming
  // --------------------------------------------------------------------------

  describe('whitespace handling', () => {
    it('trims leading and trailing whitespace from input', () => {
      const text = '  \n<command-name>/test</command-name>\n  '
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/test',
      })
    })

    it('trims leading/trailing whitespace from local-command-stdout', () => {
      const text = '  <local-command-stdout>output</local-command-stdout>  '
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'command-output',
        text: 'output',
      })
    })
  })

  // --------------------------------------------------------------------------
  // Real-world JSONL content (exact strings from production)
  // --------------------------------------------------------------------------

  describe('real-world JSONL content', () => {
    it('parses actual /clickhouse-query JSONL content', () => {
      // Exact content from production JSONL
      const text = '<command-message>clickhouse-query</command-message>\n<command-name>/clickhouse-query</command-name>\n<command-args>how many inference logs today?</command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/clickhouse-query how many inference logs today?',
      })
    })

    it('parses actual /context JSONL content', () => {
      // Exact content from production JSONL
      const text = '<command-name>/context</command-name> <command-message>context</command-message> <command-args></command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/context',
      })
    })

    it('parses actual /context stdout JSONL content', () => {
      const text = '<local-command-stdout>Context items:\n\n /workspace/CLAUDE.md (user)\n\nNote: To manage context, use the /context command.\n\nAvailable flags:\n  /context --add <path>: Manually add a file or directory\n  /context --remove <path>: Remove a specific context item</local-command-stdout>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'command-output',
        text: 'Context items:\n\n /workspace/CLAUDE.md (user)\n\nNote: To manage context, use the /context command.\n\nAvailable flags:\n  /context --add <path>: Manually add a file or directory\n  /context --remove <path>: Remove a specific context item',
      })
    })

    it('parses /compact command format', () => {
      const text = '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'
      const result = parseCommandMessage({ text })
      expect(result).toEqual({
        type: 'slash-command',
        text: '/compact',
      })
    })
  })

 
})
