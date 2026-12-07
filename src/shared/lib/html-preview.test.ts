import { describe, expect, it } from 'vitest'
import { htmlPreviewControlStyle } from './html-preview'

/** What follows a selector's leading :where(…), or null when it doesn't start with one. */
function afterWhere(selector: string): string | null {
  if (!selector.startsWith(':where(')) return null
  let depth = 0
  for (let i = ':where'.length; i < selector.length; i++) {
    if (selector[i] === '(') depth++
    else if (selector[i] === ')' && --depth === 0) return selector.slice(i + 1)
  }
  return null
}

describe('htmlPreviewControlStyle', () => {
  it('keeps every selector at zero specificity, so a rule the agent writes always wins', () => {
    const selectors = htmlPreviewControlStyle()
      .split('}')
      .map((rule) => rule.split('{')[0].trim())
      .filter(Boolean)
    expect(selectors.length).toBeGreaterThan(10)
    // Only a pseudo-element may follow the :where(): a pseudo-class there (:hover, :has) would add specificity.
    for (const selector of selectors) expect(afterWhere(selector), selector).toMatch(/^(::[a-z-]+)?$/)
  })
})
