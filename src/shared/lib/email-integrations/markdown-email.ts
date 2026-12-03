import { Marked, type Token, type Tokens } from 'marked'
import { escape, FONT } from './request-email'

const SAFE_HREF = /^(?:https?:|mailto:)/i
const htmlMarked = new Marked({ async: false, gfm: true, breaks: true })
const textMarked = new Marked({ async: false, gfm: true })

// Raw HTML is shown as text and images become links, so a body can't add scripts, styles or remote images.
htmlMarked.use({
  renderer: {
    html({ text }) { return escape(text) },
    checkbox({ checked }) { return checked ? '☑ ' : '☐ ' },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens)
      return SAFE_HREF.test(href) ? `<a href="${escape(href)}" style="color:#0969da">${label}</a>` : label
    },
    image({ href, text }) {
      return SAFE_HREF.test(href) ? `<a href="${escape(href)}" style="color:#0969da">${escape(text || href)}</a>` : escape(text)
    },
    heading({ tokens, depth }) {
      const size = [22, 19, 17, 15, 14, 14][depth - 1]
      return `<h${depth} style="font-size:${size}px;line-height:1.3;margin:20px 0 8px">${this.parser.parseInline(tokens)}</h${depth}>\n`
    },
  },
})

const CELL = 'border:1px solid #d0d7de;padding:6px 10px;text-align:left;vertical-align:top'
const styleTags = (html: string) => html
  .replace(/<table>/g, '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:12px 0">')
  .replace(/<th(?=[ >])/g, `<th style="${CELL};background:#f6f8fa"`)
  .replace(/<td(?=[ >])/g, `<td style="${CELL}"`)
  .replace(/<pre>/g, '<pre style="background:#f6f8fa;border-radius:6px;padding:10px 12px;overflow:auto;font-size:13px">')
  .replace(/<code>/g, '<code style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px">')
  .replace(/<blockquote>/g, '<blockquote style="margin:12px 0;padding:0 12px;border-left:3px solid #d0d7de;color:#57606a">')

function inlineText(tokens: Token[]): string {
  return tokens.map(token => {
    switch (token.type) {
      case 'text': return token.tokens ? inlineText(token.tokens) : token.text
      case 'strong': case 'em': case 'del': return inlineText(token.tokens ?? [])
      case 'escape': case 'codespan': case 'html': return token.text
      case 'br': return '\n'
      case 'checkbox': return ''
      case 'link': {
        const label = inlineText(token.tokens ?? [])
        return label === token.href || `mailto:${label}` === token.href ? label : `${label} (${token.href})`
      }
      case 'image': return token.text ? `${token.text} (${token.href})` : token.href
      default: return token.raw
    }
  }).join('')
}

const indent = (text: string, prefix: string) => text.split('\n').map((line, i) => i === 0 || !line ? line : prefix + line).join('\n')

function tableText(token: Tokens.Table): string {
  const rows = [token.header, ...token.rows].map(row => row.map(cell => inlineText(cell.tokens).replace(/\s+/g, ' ')))
  const widths = token.header.map((_, col) => Math.max(...rows.map(row => (row[col] ?? '').length)))
  return rows.map(row => row.map((cell, col) => cell.padEnd(widths[col])).join('  ').trimEnd()).join('\n')
}

function blockText(tokens: Token[], separator = '\n\n'): string {
  return tokens.flatMap(token => {
    switch (token.type) {
      case 'space': case 'def': case 'checkbox': return []
      case 'heading': case 'paragraph': return [inlineText(token.tokens ?? [])]
      case 'text': return [token.tokens ? inlineText(token.tokens) : token.text]
      case 'code': case 'html': return [token.text.replace(/\n+$/, '')]
      case 'hr': return ['────────']
      case 'blockquote': return [`  ${indent(blockText(token.tokens ?? []), '  ')}`]
      case 'table': return [tableText(token as Tokens.Table)]
      case 'list': {
        const list = token as Tokens.List
        const start = typeof list.start === 'number' ? list.start : 1
        return [list.items.map((item, i) => {
          const marker = (list.ordered ? `${start + i}. ` : '• ') + (item.task ? (item.checked ? '☑ ' : '☐ ') : '')
          return marker + indent(blockText(item.tokens, list.loose ? '\n\n' : '\n'), ' '.repeat(marker.length))
        }).join(list.loose ? '\n\n' : '\n')]
      }
      default: return [token.raw.trim()]
    }
  }).join(separator)
}

/** An agent's Markdown email body as sanitized HTML plus a plain-text alternative without Markdown symbols. */
export function renderMarkdownEmail(markdown: string): { text: string; html: string } {
  const body = styleTags(htmlMarked.parse(markdown) as string)
  return {
    text: blockText(textMarked.lexer(markdown)).trim(),
    html: `<div style="${FONT};font-size:14px;line-height:1.5;color:#1f2328">\n${body}</div>`,
  }
}
