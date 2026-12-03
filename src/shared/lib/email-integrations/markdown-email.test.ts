import { describe, expect, it } from 'vitest'
import { renderMarkdownEmail } from './markdown-email'

describe('renderMarkdownEmail', () => {
  it('leaves a body without Markdown reading the same', () => {
    const body = 'Hi Sam,\n\nHere is the update you asked for.\nIt costs 5 & ships when a < b.\n\nBest,\nYour agent'
    const { text, html } = renderMarkdownEmail(body)
    expect(text).toBe(body)
    expect(html).toContain('Here is the update you asked for.<br>It costs 5 &amp; ships when a &lt; b.')
  })

  it('keeps every link address in the plain text', () => {
    const { text } = renderMarkdownEmail('Read [the docs](https://example.com/docs), <https://example.com/raw> or [mail](mailto:help@example.com) ![chart](https://example.com/c.png)')
    expect(text).toBe('Read the docs (https://example.com/docs), https://example.com/raw or mail (mailto:help@example.com) chart (https://example.com/c.png)')
  })

  it('writes lists, nested lists, tasks, tables and code without Markdown symbols', () => {
    const { text, html } = renderMarkdownEmail('## Plan\n\n1. One\n2. **Two**\n   - nested\n\n- [x] done\n- [ ] todo\n\n| Name | Count |\n| --- | --- |\n| Apples | 3 |\n\n```\nnpm test\n```')
    expect(text).toBe('Plan\n\n1. One\n2. Two\n   • nested\n\n• ☑ done\n• ☐ todo\n\nName    Count\nApples  3\n\nnpm test')
    expect(html).toContain('<ol>')
    expect(html).not.toContain('<input')
  })

  it('cannot add scripts, styles, event handlers or remote images', () => {
    const { html } = renderMarkdownEmail('<script>alert(1)</script>\n\nHi <style>p{}</style> <img src="https://evil.test/a.png"> <b onclick="x">b</b> ![pixel](https://evil.test/p.png) [bad](javascript:alert(1)) ![](data:image/png;base64,AA)')
    expect(html).not.toMatch(/<(?:script|style|img|b)\b/i)
    expect(html).not.toMatch(/javascript:|data:image/i)
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('<a href="https://evil.test/p.png" style="color:#0969da">pixel</a>')
  })

  it('gives the same output for the same input', () => {
    const body = '# Title\n\n- a\n- b'
    expect(renderMarkdownEmail(body)).toEqual(renderMarkdownEmail(body))
  })
})
