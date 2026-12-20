import { describe, expect, it } from 'vitest'
import { markChangeInstruction } from './mark-instruction'

describe('markChangeInstruction', () => {
  it('names the element when there is one, and never a backtick from the page', () => {
    expect(markChangeInstruction('revenue', '#a`b')).toContain("(`#a'b` if it is still that element)")
    expect(markChangeInstruction('revenue', undefined)).not.toContain('if it is still')
  })

  it('does not offer the whole page, which the tool refuses', () => {
    expect(markChangeInstruction('revenue', 'body')).not.toContain('if it is still')
    expect(markChangeInstruction('revenue', 'body > main:nth-child(2)')).toContain('if it is still')
  })
})
