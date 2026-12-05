// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { REACTIONS, itemText, reactionLine, reactionTarget } from './reactions'

const textAt = (target: Element) => reactionTarget(target)?.text ?? null

function reply(html: string): HTMLElement {
  document.body.innerHTML = `<div data-reactions>${html}<button data-reaction-item="1">☺</button></div><p id="outside">Elsewhere</p>`
  return document.body
}

const dig = REACTIONS[2]

describe('reactionTarget text', () => {
  it('reads the paragraph or item under the event, its own words only', () => {
    reply('<p>First <b>point</b>.</p><ul><li>Parent<ul><li>Child</li></ul></li></ul>')
    expect(textAt((document.querySelector('b')!))).toBe('First point.')
    expect(textAt((document.querySelector('li')!))).toBe('Parent')
  })

  it('takes the hint\'s item, not the point under it', () => {
    reply('<p>One</p><p>Two</p>')
    expect(textAt(document.querySelector('button')!)).toBe('Two')
  })

  it('is null off an item, outside the reply, on an item with no words, and on code or an image inside an item', () => {
    reply('<h2>Heading</h2><p><img alt="" src="x.png"></p><pre>code</pre><ul><li>Run it<pre>npm test</pre></li><li><h3>Step</h3>Then ship</li></ul><p>See <img alt="" src="y.png"></p>')
    expect(textAt(document.querySelectorAll('li')[1])).toBe('Then ship')
    for (const el of [...document.querySelectorAll('h2, h3, img, pre'), document.querySelectorAll('p')[0], document.getElementById('outside')!]) {
      expect(textAt((el))).toBeNull()
    }
  })
})

describe('itemText', () => {
  it('drops nested code and tables and collapses whitespace', () => {
    const li = document.createElement('li')
    li.innerHTML = 'Run\n  this<pre>npm test</pre><table><tr><td>x</td></tr></table>'
    expect(itemText(li)).toBe('Run this')
  })
})

describe('reactionLine', () => {
  it('escapes the agent\'s words so they cannot spell a chip or formatting', () => {
    const line = reactionLine(dig, 'Ask [[user:u1|Ann]] about *this*')
    expect(line).not.toContain('[[')
    expect(line).not.toMatch(/(^|[^\\])\*/)
  })

  it('keeps a quote of exactly 80 characters whole', () => {
    expect(reactionLine(dig, 'a'.repeat(80))).toBe(`🤔 Expand on this: "${'a'.repeat(80)}"`)
  })

  it('cuts the quote at 80 characters without splitting an emoji', () => {
    const line = reactionLine(dig, `${'a'.repeat(78)}🚀 and more`)
    expect(line).toBe(`🤔 Expand on this: "${'a'.repeat(78)}🚀…"`)
  })
})

