import { diffArrays } from 'diff'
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

/** The serializer escapes a bare link or email. Drops the escapes where the text still reads the same with `after` behind it. */
export function unescapeLinks(text: string, after = ''): string {
  text = text.replace(/(?<=[\w+.-])\\(?=@[\w.-])/g, '')
  return text
    .replace(/(?:https?\\:\/\/|www\\\.)[^\s<]+/gi, (escaped, start: number) => {
      const link = escaped.replace(/\\([^a-z\d|])/gi, '$1')
      const next = start + escaped.length === text.length && after ? after + 'x' : ''
      const block = markdownParser.parse(link + next).children[0]
      const parts = block.type === 'paragraph' ? block.children : []
      const read = parts.map(part => part.type === 'text' ? part.value : part.type === 'link' ? part.children.map(child => 'value' in child ? child.value : '').join('') : '')
      return parts[0]?.type === 'link' && read[0].length <= link.length && read.join('') === (link + next).trimEnd() ? link : escaped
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
