import { diffArrays } from 'diff'
import type { Nodes } from 'mdast'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

export const markdownParser = unified().use(remarkParse).use(remarkGfm)

function blocks(text: string) {
  const tree = markdownParser.parse(text)
  let end = 0
  const parts = tree.children.map(({ position }) => {
    const start = position!.start.offset!
    const gap = text.slice(end, start)
    end = position!.end.offset!
    return { gap, text: text.slice(start, end) }
  })
  return { tree, parts, tail: text.slice(end) }
}

function withoutPositions(tree: ReturnType<typeof markdownParser.parse>) {
  return JSON.stringify(tree, (key, value) => key === 'position' ? undefined : value)
}

function visibleText(node: Nodes): string {
  if ('children' in node) return node.children.map(visibleText).join('')
  return node.type === 'text' ? node.value : ''
}

/** The serializer escapes a bare link or email. Drops the escapes of each one that still reads the same without them. */
export function unescapeLinks(escaped: string, before = '', after = ''): string {
  const text = escaped.replace(/(?<=[\w+.-])\\(?=@[\w.-])/g, '')
  return text.replace(/(?:https?\\:\/\/|www\\\.)[^\s<]+/gi, (run, start: number) => {
    const end = start + run.length
    // What touches the link from outside this text, such as bold or a line break, could become part of it.
    if ((start === 0 && /\S/.test(before)) || (end === text.length && /\S/.test(after))) return run
    const link = run.replace(/\\([^a-z\d|])/gi, '$1')
    const plain = text.slice(0, start) + link + text.slice(end)
    return visibleText(markdownParser.parse(plain)) === visibleText(markdownParser.parse(text)) ? link : run
  })
}

export function spliceChangedBlocks(original: string, opened: string, edited: string): string {
  const source = blocks(original)
  const before = blocks(opened)
  if (opened === edited) return withoutPositions(source.tree) === withoutPositions(before.tree) ? original : edited
  const after = blocks(edited)
  if (source.parts.length !== before.parts.length) return edited
  const result = after.parts.map(part => ({ ...part }))
  let i = 0
  let j = 0
  for (const part of diffArrays(before.parts, after.parts, { comparator: (a, b) => a.text === b.text })) {
    if (part.removed) i += part.count
    else if (part.added) j += part.count
    else {
      for (let n = 0; n < part.count; n++, i++, j++) {
        result[j].text = source.parts[i].text
        if (i > 0 && j > 0) result[j].gap = source.parts[i].gap
      }
    }
  }
  if (source.parts.length === result.length) {
    result.forEach((part, index) => { part.gap = source.parts[index].gap })
  } else if (result.length && source.parts.length) {
    result[0].gap = source.parts[0].gap
  }
  const candidate = result.map(part => part.gap + part.text).join('') + source.tail
  const tree = candidate === original ? source.tree : markdownParser.parse(candidate)
  return withoutPositions(tree) === withoutPositions(after.tree) ? candidate : edited
}
