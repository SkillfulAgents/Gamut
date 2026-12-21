import { describe, expect, it } from 'vitest'
import { markChangeInstruction } from './mark-instruction'

describe('markChangeInstruction', () => {
  it('names the element when there is one, and never a backtick from the page', () => {
    expect(markChangeInstruction('revenue', '#a`b')).toContain("(`#a'b` if it is still that element)")
    expect(markChangeInstruction('revenue', undefined)).not.toContain('if it is still')
  })

  // Without the restart the page never shows the change, whatever is marked.
  it('asks for the dashboard to be restarted before the mark, whether or not the tool exists', () => {
    const line = markChangeInstruction('revenue', '#chart')
    expect(line.indexOf('start_dashboard')).toBeGreaterThan(-1)
    expect(line.indexOf('start_dashboard')).toBeLessThan(line.indexOf('if you have the mark_dashboard_change tool'))
  })

  it('does not offer the whole page, which the tool refuses', () => {
    expect(markChangeInstruction('revenue', 'body')).not.toContain('if it is still')
    expect(markChangeInstruction('revenue', 'body > main:nth-child(2)')).toContain('if it is still')
  })
})
