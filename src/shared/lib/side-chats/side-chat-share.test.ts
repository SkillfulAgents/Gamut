import { describe, expect, it } from 'vitest'
import { formatSideChatForMain } from './side-chat-share'

describe('formatSideChatForMain', () => {
  it('opens with who asked and the answer, then each turn with the agent as itself', () => {
    expect(formatSideChatForMain('Trial runs 14 days.', [
      { name: 'West', text: 'What if it were 21?' },
      { name: null, text: 'Conversion drops a little.' },
      { name: 'Maya', text: 'Let us keep 14.' },
    ])).toBe([
      'West and Maya asked about this in a side chat on your answer “Trial runs 14 days”. Here is the side chat:',
      '**West:**\nWhat if it were 21?',
      '**You, in the side chat:**\nConversion drops a little.',
      '**Maya:**\nLet us keep 14.',
    ].join('\n\n'))
  })

  it('shortens a long answer and leaves it out when unknown', () => {
    const long = 'word '.repeat(60)
    expect(formatSideChatForMain(long, [{ name: 'West', text: 'Hi' }])).toMatch(/your answer “(word ){23}word…”\./)
    expect(formatSideChatForMain(undefined, [{ name: 'West', text: 'Hi' }])).toMatch(/^West asked about this in a side chat\. Here/)
  })
})
