import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import {
  Editor, defaultValueCtx, documentSerializerCtx, editorViewCtx, editorViewOptionsCtx,
  markdownSourceKey, prosePluginsCtx, rootCtx,
} from '@milkdown/core'
import { commonmark } from '@milkdown/preset-commonmark'
import { gfm } from '@milkdown/preset-gfm'
import { history } from '@milkdown/plugin-history'
import { listener, listenerCtx } from '@milkdown/plugin-listener'
import { Plugin, PluginKey } from '@milkdown/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view'
import type { Node as ProseNode } from '@milkdown/prose/model'
import type { Nodes } from 'mdast'
import type { Properties } from 'hast'
import { useFilePreview, useMarkdownDraft, type FileTab } from '@renderer/context/file-preview-context'
import { useRequiredTray } from '@renderer/context/session-tray-context'
import { getWorkspaceFileKey } from '@renderer/lib/preview-tab-key'
import { CODE_BLOCK_CLASS } from '@renderer/components/messages/agent-markdown'
import { CodeCopyButton } from '@renderer/components/messages/code-copy-button'
import { MarkdownLink } from '@renderer/components/ui/markdown'
import { Button } from '@renderer/components/ui/button'
import { resolveAgentFilePath } from '@renderer/lib/workspace-file-url'
import { safeHref } from '@renderer/lib/markdown-url-transform'
import { isFolderPath } from '@shared/lib/utils/workspace-path'
import { frontmatterBlock, splitFrontmatter } from '@renderer/lib/markdown-frontmatter'
import { markdownParser, spliceChangedBlocks } from '@renderer/lib/markdown-splice'
import { visibleBefore } from '../file-edits'
import { diffEditedLines, markEditedBlocks } from './markdown-edit-highlight'
import { MarkdownRenderer, type MarkdownRendererProps } from './markdown-renderer'

function needsReader(node: Nodes): boolean {
  if (node.type === 'image' || node.type === 'imageReference') return true
  if (node.type === 'code' && /^(mermaid|math)$/i.test(node.lang ?? '')) return true
  return 'children' in node && node.children.some(needsReader)
}

function codeBlock() {
  const dom = document.createElement('pre')
  dom.className = CODE_BLOCK_CLASS
  const host = dom.appendChild(document.createElement('span'))
  host.contentEditable = 'false'
  const contentDOM = dom.appendChild(document.createElement('code'))
  const root = createRoot(host)
  root.render(<CodeCopyButton getText={() => contentDOM.textContent ?? ''} />)
  return { dom, contentDOM, destroy: () => queueMicrotask(() => root.unmount()) }
}

const EDITOR_CLASSES = [
  'whitespace-pre-wrap [&_table]:block [&_table]:overflow-x-auto [&_table]:text-sm [&_table]:border-collapse',
  '[&_td]:border-b [&_th]:border-b-2 [&_:is(td,th)]:px-3 [&_:is(td,th)]:py-1.5 [&_:is(td,th)]:align-top [&_:is(td,th)>p]:m-0 [&_:is(td,th)>p]:max-w-[32rem]',
  '[&_li[data-checked]]:list-none [&_li[data-checked]]:after:absolute [&_li[data-checked]]:after:top-0 [&_li[data-checked]]:after:-left-6',
  "[&_li[data-checked=true]]:after:content-['☑'] [&_li[data-checked=false]]:after:content-['☐']",
  '[&_:not(pre)>code]:rounded [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:text-sm [&_:not(pre)>code]:font-medium [&_:not(pre)>code]:bg-black/[0.05] dark:[&_:not(pre)>code]:bg-white/[0.08]',
].join(' ')

const marksKey = new PluginKey<DecorationSet>('markdown-lines')
const marked = new Set(['heading', 'paragraph', 'listItem', 'tableCell', 'tableRow', 'code'])

function blockMarks(doc: ProseNode, body: string, before: string | null) {
  const blocks: { from: number; to: number; position: Nodes['position']; properties: Properties; lines?: string; highlight: boolean }[] = []
  function walk(parent: ProseNode, source: Nodes, offset: number, top: boolean) {
    if (!('children' in source) || parent.isTextblock || source.type === 'tableCell') return
    parent.forEach((node, pos, i) => {
      const child = source.children[i]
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
  const { openFile, openFolder, editsFor } = useFilePreview()
  const tray = useRequiredTray()
  const draft = useMarkdownDraft(filePath, agentSlug, url, data.text, etag, existing)
  const [source] = useState(() => draft.resume())
  const root = useRef<HTMLDivElement>(null)
  const link = useRef<HTMLSpanElement>(null)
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
    const editor = Editor.make().use(commonmark).use(gfm).use(history).use(listener).config(ctx => {
      ctx.set(rootCtx, host)
      ctx.set(defaultValueCtx, original)
      ctx.set(editorViewOptionsCtx, {
        attributes: { class: 'outline-none', 'aria-label': 'Markdown editor', role: 'textbox' },
        nodeViews: { code_block: codeBlock },
        markViews: {
          link: mark => {
            const dom = document.createElement('span')
            dom.onclick = event => {
              if (!event.metaKey && !event.ctrlKey) return
              const target = mark.attrs.href
              const path = resolveAgentFilePath(target, filePath.slice(0, filePath.lastIndexOf('/')))
              if (path) return (isFolderPath(path) ? openFolder : openFile)(path, agentSlug)
              flushSync(() => setHref(safeHref(target)))
              link.current?.querySelector('a')?.click()
            }
            dom.className = 'text-blue-500 underline'
            return { dom, contentDOM: dom }
          },
        },
      })
      ctx.update(prosePluginsCtx, plugins => [...plugins, new Plugin<DecorationSet>({
        key: marksKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, set) => tr.getMeta(marksKey) ?? set.map(tr.mapping, tr.doc),
        },
        props: { decorations: state => marksKey.getState(state) },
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
      opened = editor.ctx.get(documentSerializerCtx)(state.doc, markdownSourceKey.getState(state))
      if (spliceChangedBlocks(original, opened, opened) !== original) {
        void editor.destroy()
        return
      }
      draw(current, body, null)
      root.current?.append(host)
      setView(current)
    }).catch(() => void editor.destroy())
    return () => {
      disposed = true
      host.remove()
      void creation.then(() => editor.destroy())
    }
  }, [draft, source, agentSlug, filePath, openFile, openFolder])

  useEffect(() => {
    if (!view) return
    const body = splitFrontmatter(draft.dirty ? draft.resume() : data.text).body
    const old = marksKey.getState(view.state)?.find() ?? []
    draw(view, body, before)
    if (!old.length || !tray.snapshot().comments.size) return
    const key = getWorkspaceFileKey(agentSlug, filePath)
    const fresh = marksKey.getState(view.state)?.find() ?? []
    const byPosition = new Map(fresh.map(mark => [mark.from, mark.spec.lines]))
    const moved = new Map<number, number>()
    for (const mark of old) {
      const dest = byPosition.get(mark.from)
      if (!mark.spec.lines || !dest) continue
      const [start, end] = mark.spec.lines.split('-').map(Number)
      const [first, last] = dest.split('-').map(Number)
      moved.set(start, first)
      moved.set(end, last)
    }
    tray.setComments(comments => {
      const current = comments.get(key)
      if (!current) return comments
      const next = current.map(comment => {
        const { anchor } = comment
        if (anchor.kind !== 'text' || !anchor.lines) return comment
        const { start, end } = anchor.lines
        const first = moved.get(start)
        const last = moved.get(end)
        if (!first || !last || (first === start && last === end)) return comment
        return { ...comment, anchor: { ...anchor, lines: { start: first, end: last } } }
      })
      if (next.every((comment, i) => comment === current[i])) return comments
      return new Map(comments).set(key, next)
    })
  }, [view, draft, data.text, before, tray, filePath, agentSlug])

  const editor = (
    <>
      {draft.conflict ? (
        <div role="alert" className="not-prose space-y-2 text-sm">
          <p>This file changed since you opened it. Your draft has been kept.</p>
          <Button variant="outline" size="sm" onClick={() => draft.discard()}>Load latest</Button>
          {draft.conflict !== 'missing' && <Button size="sm" onClick={() => draft.keepMine()}>Keep mine</Button>}
        </div>
      ) : draft.error && <p role="alert" className="text-sm text-destructive">{draft.error.message}</p>}
      <span hidden ref={link}><MarkdownLink href={href} /></span>
      <div ref={root} hidden={!view} className={EDITOR_CLASSES} />
    </>
  )
  return <MarkdownRenderer {...props} editor={editor} ready={!!view} />
}
