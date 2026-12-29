import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import {
  Editor, defaultValueCtx, documentSerializerCtx, editorViewCtx, editorViewOptionsCtx,
  markdownSourceKey, prosePluginsCtx, remarkStringifyOptionsCtx, rootCtx,
} from '@milkdown/core'
import { commonmark, remarkPreserveEmptyLinePlugin } from '@milkdown/preset-commonmark'
import { extendListItemSchemaForTask, gfm, taskCheckboxPlugin } from '@milkdown/preset-gfm'
import { history } from '@milkdown/plugin-history'
import { listener, listenerCtx } from '@milkdown/plugin-listener'
import { Plugin, PluginKey } from '@milkdown/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view'
import type { Node as ProseNode } from '@milkdown/prose/model'
import type { Nodes } from 'mdast'
import type { Properties } from 'hast'
import { useFilePreview, useMarkdownDraft, type FileTab } from '@renderer/context/file-preview-context'
import { CODE_BLOCK_CLASS } from '@renderer/components/messages/agent-markdown'
import { CodeCopyButton } from '@renderer/components/messages/code-copy-button'
import { Markdown } from '@renderer/components/ui/markdown'
import { Button } from '@renderer/components/ui/button'
import { frontmatterBlock, splitFrontmatter } from '@renderer/lib/markdown-frontmatter'
import { markdownParser, spliceChangedBlocks, unescapeLinks } from '@renderer/lib/markdown-splice'
import { visibleBefore } from '../file-edits'
import { diffEditedLines, markEditedBlocks } from './markdown-edit-highlight'
import { MarkdownRenderer, type MarkdownRendererProps } from './markdown-renderer'

function needsReader(node: Nodes): boolean {
  if (node.type === 'image' || node.type === 'imageReference') return true
  if (node.type === 'code' && /^(mermaid|math)$/i.test(node.lang ?? '')) return true
  return 'children' in node && node.children.some(needsReader)
}

// That plugin writes an empty line into the file as `<br />`.
const basics = commonmark.filter(plugin => !remarkPreserveEmptyLinePlugin.includes(plugin))

// A new item defaults to a loose one, which puts a blank line in the file above its nested list.
const tightListItem = extendListItemSchemaForTask.extendSchema(schema => ctx => {
  const base = schema(ctx)
  return {
    ...base,
    attrs: { ...base.attrs, spread: { default: false, validate: 'boolean' } },
    toMarkdown: {
      ...base.toMarkdown,
      // Markdown has no task without text: its checkbox would break the items nested under it.
      runner: (state, node) => base.toMarkdown.runner(state, node.firstChild?.childCount ? node : node.type.create({ ...node.attrs, checked: null }, node.content)),
    },
  }
})

function codeBlock() {
  const dom = document.createElement('pre')
  dom.className = CODE_BLOCK_CLASS
  const host = dom.appendChild(document.createElement('span'))
  host.contentEditable = 'false'
  const contentDOM = dom.appendChild(document.createElement('code'))
  const root = createRoot(host)
  root.render(<CodeCopyButton getText={() => contentDOM.textContent ?? ''} />)
  return {
    dom,
    contentDOM,
    ignoreMutation: (mutation: { target: Node }) => !contentDOM.contains(mutation.target),
    destroy: () => queueMicrotask(() => root.unmount()),
  }
}

const EDITOR_CLASSES = [
  'whitespace-pre-wrap [&_[data-spread=false]>li[data-spread=false]>p]:m-0',
  '[&_table]:block [&_table]:my-3 [&_table]:py-[1.625rem] [&_table]:overflow-x-auto [&_table]:text-sm [&_tbody]:table [&_tbody]:w-max [&_tbody]:min-w-full [&_tbody]:border-collapse',
  '[&_tr]:border-0 [&_td]:border-b [&_th]:border-b-2 [&_:is(td,th)]:border-border [&_:is(td,th)]:px-3 [&_:is(td,th)]:py-1.5 [&_:is(td,th)]:!text-left [&_:is(td,th)]:align-top [&_th]:font-medium [&_th]:text-foreground [&_:is(td,th)>p]:m-0 [&_:is(td,th)>p]:max-w-[32rem]',
  '[&_li[data-checked]]:list-none [&_li>input]:absolute [&_li>input]:-ms-6 [&_li>input]:mt-[calc(0.5lh-0.5rem)] [&_li>input]:size-4 [&_li>input]:appearance-none [&_li>input]:rounded-sm [&_li>input]:border [&_li>input]:border-primary',
  "[&_li>input:checked]:bg-primary [&_li>input:checked]:after:absolute [&_li>input:checked]:after:left-[0.3125rem] [&_li>input:checked]:after:top-0.5 [&_li>input:checked]:after:h-2 [&_li>input:checked]:after:w-1 [&_li>input:checked]:after:rotate-45 [&_li>input:checked]:after:border-b-[1.5px] [&_li>input:checked]:after:border-r-[1.5px] [&_li>input:checked]:after:border-primary-foreground [&_li>input:checked]:after:content-['']",
  '[&_:not(pre)>code]:rounded [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:text-sm [&_:not(pre)>code]:font-medium [&_:not(pre)>code]:bg-black/[0.05] dark:[&_:not(pre)>code]:bg-white/[0.08]',
].join(' ')

const marksKey = new PluginKey<DecorationSet>('markdown-lines')
const marked = new Set(['heading', 'paragraph', 'listItem', 'tableCell', 'tableRow', 'code'])

function blockMarks(doc: ProseNode, body: string, before: string | null) {
  const blocks: { from: number; to: number; position: Nodes['position']; properties: Properties; lines?: string; highlight: boolean }[] = []
  function walk(parent: ProseNode, source: Nodes, offset: number, top: boolean) {
    if (!('children' in source) || parent.isTextblock || source.type === 'tableCell') return
    let i = 0
    parent.forEach((node, pos) => {
      if (node.type.name === 'paragraph' && !node.childCount) return
      const child = source.children[i++]
      const position = child?.position
      if (!position) return
      const from = offset + pos
      const highlight = top && child.type !== 'list'
      const lines = marked.has(child.type) ? `${position.start.line}-${position.end.line}` : undefined
      if (lines || highlight) blocks.push({ from, to: from + node.nodeSize, position, properties: {}, lines, highlight })
      walk(node, child, from + 1, top && child.type === 'list')
    })
  }
  walk(doc, markdownParser.parse(body), 0, true)
  const diff = before === null ? null : diffEditedLines(splitFrontmatter(before).body, body)
  if (diff) markEditedBlocks(blocks.filter(block => block.highlight), diff)
  return DecorationSet.create(doc, blocks.map(({ from, to, lines, properties }) => Decoration.node(from, to, {
    ...(lines && { 'data-comment-lines': lines }),
    ...(properties.dataEdit && { 'data-edit': String(properties.dataEdit) }),
  }, { lines })))
}

function draw(view: EditorView, body: string, before: string | null) {
  const marks = blockMarks(view.state.doc, body, before)
  view.dispatch(view.state.tr.setMeta(marksKey, marks))
}

type Props = MarkdownRendererProps & { url: string; etag: string; existing?: FileTab['draft'] }

export default function MarkdownEditor(props: Props) {
  const { filePath, agentSlug, data, url, etag, existing } = props
  const { editsFor } = useFilePreview()
  const draft = useMarkdownDraft(filePath, agentSlug, url, data.text, etag, existing)
  const [source] = useState(() => draft.resume())
  const root = useRef<HTMLDivElement>(null)
  const link = useRef<HTMLDivElement>(null)
  const folder = filePath.slice(0, filePath.lastIndexOf('/'))
  const [href, setHref] = useState('')
  const [view, setView] = useState<EditorView>()
  const edits = editsFor(filePath, agentSlug)
  const before = edits?.show ? visibleBefore(edits) : null

  useEffect(() => {
    const { frontmatter, body } = splitFrontmatter(source)
    if (needsReader(markdownParser.parse(body))) return
    const prefix = frontmatter === null ? '' : frontmatterBlock(source)![0]
    const original = source.slice(prefix.length)
    const host = document.createElement('div')
    let disposed = false
    let opened: string | undefined
    const editor = Editor.make().use(basics).use(gfm).use(tightListItem).use(taskCheckboxPlugin).use(history).use(listener).config(ctx => {
      ctx.set(rootCtx, host)
      ctx.set(defaultValueCtx, original)
      ctx.set(editorViewOptionsCtx, {
        attributes: { class: 'min-h-[60vh] outline-none', 'aria-label': 'Markdown editor', role: 'textbox' },
        nodeViews: { code_block: codeBlock },
        handleDOMEvents: {
          keydown: (_view, event) => {
            // The sidebar toggles on the same keys.
            if (event.key === 'b' && (event.metaKey || event.ctrlKey)) event.stopPropagation()
          },
        },
        markViews: {
          link: mark => {
            const dom = document.createElement('span')
            dom.onclick = event => {
              if (!event.metaKey && !event.ctrlKey) return
              flushSync(() => setHref(mark.attrs.href))
              link.current?.querySelector<HTMLElement>('a, [role="button"]')?.click()
            }
            dom.className = 'text-blue-500 underline'
            return { dom, contentDOM: dom }
          },
        },
      })
      ctx.update(remarkStringifyOptionsCtx, options => ({
        ...options,
        handlers: { ...options.handlers, text: (...args) => unescapeLinks(options.handlers!.text!(...args), args[3].before, args[3].after) },
        // An empty item right under a line of text turns that line into a heading.
        join: [(left, right) => {
          const first = right.type === 'list' && right.children[0].children[0]
          if (left.type === 'paragraph' && left.children?.length && first && first.type === 'paragraph' && !first.children?.length) return 1
        }],
      }))
      ctx.update(prosePluginsCtx, plugins => [...plugins, new Plugin<DecorationSet>({
        key: marksKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, set) => tr.getMeta(marksKey) ?? set.map(tr.mapping, tr.doc),
        },
        props: { decorations: state => marksKey.getState(state) },
        appendTransaction: (_transactions, _old, state) => {
          // Without a line below it, nothing can be typed after one of these.
          if (!['table', 'code_block', 'hr'].includes(state.doc.lastChild!.type.name)) return
          return state.tr.insert(state.doc.content.size, state.schema.nodes.paragraph.create())
        },
      })])
      ctx.get(listenerCtx).stateUpdated((ctx, state, previous) => {
        if (opened === undefined || disposed || previous.doc === state.doc) return
        const baseline = opened
        const serialize = ctx.get(documentSerializerCtx)
        draft.change(() => {
          const output = serialize(state.doc, markdownSourceKey.getState(state))
          const text = spliceChangedBlocks(original, baseline, output)
          return prefix && !prefix.endsWith('\n') && text ? prefix + '\n' + text : prefix + text
        })
      })
    })
    const creation = editor.create().then(() => {
      if (disposed) return
      const current = editor.ctx.get(editorViewCtx)
      const state = current.state
      const baseline = editor.ctx.get(documentSerializerCtx)(state.doc, markdownSourceKey.getState(state))
      if (spliceChangedBlocks(original, baseline, baseline) !== original) {
        void editor.destroy()
        return
      }
      draw(current, body, null)
      opened = baseline
      root.current?.append(host)
      setView(current)
    }).catch(() => void editor.destroy())
    return () => {
      disposed = true
      host.remove()
      void creation.then(() => editor.destroy())
    }
  }, [draft, source])

  useEffect(() => {
    if (!view) return
    const body = splitFrontmatter(draft.dirty ? draft.resume() : data.text).body
    draw(view, body, before)
  }, [view, draft, data.text, before])

  const editor = (
    <>
      {draft.conflict ? (
        <div role="alert" className="not-prose sticky top-0 z-40 mb-4 space-y-2 border-b bg-background py-3 text-sm">
          <p>This file changed since you opened it. Your draft has been kept.</p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => draft.discard()}>Load latest</Button>
            {draft.conflict !== 'missing' && <Button size="sm" onClick={() => draft.keepMine()}>Keep mine</Button>}
          </div>
        </div>
      ) : draft.error && <p role="alert" className="not-prose sticky top-0 z-40 border-b bg-background py-3 text-sm text-destructive">{draft.error.message}</p>}
      <div hidden ref={link}>
        {href && <Markdown agentSlug={agentSlug} folder={folder}>{`[](<${href.replace(/[\\<>&]/g, '\\$&')}>)`}</Markdown>}
      </div>
      <div ref={root} hidden={!view} className={EDITOR_CLASSES} />
    </>
  )
  return <MarkdownRenderer {...props} editor={editor} ready={!!view} />
}
