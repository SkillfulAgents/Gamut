import { Children, memo, type ReactNode } from 'react'
import { Markdown, type MarkdownProps } from '../ui/markdown'

function Heading({ children }: { children?: ReactNode }) {
  return <strong className="font-medium text-foreground">{children}</strong>
}

// Markdown separates blocks with newlines. Discard the extra ones just inside
// containers so a list or quote doesn't spend the line budget on blank lines.
function Group({ children }: { children?: ReactNode }) {
  const parts = Children.toArray(children)
  return <>{parts.slice(parts[0] === '\n' ? 1 : 0, parts.at(-1) === '\n' ? -1 : undefined)}</>
}

// The entire preview is a button. Keep its contents inline and inert, including
// file links, task lists and images that would otherwise fetch their source.
const components: MarkdownProps['components'] = {
  p: 'span',
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt || 'Image'}</>,
  input: ({ checked }) => <>{checked ? '✓ ' : '☐ '}</>,
  h1: Heading, h2: Heading, h3: Heading, h4: Heading, h5: Heading, h6: Heading,
  strong: Heading,
  pre: 'span',
  code: ({ children }) => <code className="rounded bg-muted px-1 text-[0.95em]">{children}</code>,
  blockquote: Group,
  ul: Group,
  ol: Group,
  li: ({ children }) => <>• <Group>{children}</Group></>,
  table: Group,
  thead: Group,
  tbody: Group,
  tr: ({ children }) => <span className="whitespace-normal">{children}</span>,
  th: Heading,
  td: 'span',
  hr: () => null,
  br: () => null,
}

export const ThreadPreview = memo(function ThreadPreview({ text }: { text: string }) {
  // The clamp only affects layout. Bound parsing too, and skip it entirely
  // for simple one-line replies in the thread list.
  const excerpt = text.slice(0, 4096)
  const plain = /^[\p{L}\p{N} ,.!?:;'’"()–—]+$/u.test(excerpt)
  return (
    <span dir="auto" className="whitespace-pre-line [overflow-wrap:anywhere]">
      {plain ? excerpt : <Markdown components={components}>{excerpt}</Markdown>}
    </span>
  )
})
