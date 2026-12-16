import { readThreadChip } from '@renderer/lib/thread-reference'
import { useOptionalThread } from '@renderer/context/thread-selection'
import { removeComposerChip } from './composer-views'
import { useState } from 'react'
import { cn } from '@shared/lib/utils'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { ArrowUpRight, Check, Copy, Quote, X } from 'lucide-react'
import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import type { Element, ElementContent, Root } from 'hast'
import { SKIP, visit } from 'unist-util-visit'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { formatChipMarker, type Chip } from '@renderer/lib/chip-marker'
import { citationPattern, type Citation, type Citations } from '@shared/lib/utils/citations'
import { citationChipFor, readCitation } from './citation'
import { excerptContext } from './citation-selection'

declare module '@tanstack/history' {
  interface HistoryState {
    // Keep the quoted text out of URLs, logs and shared links.
    citation?: Citation
  }
}

async function copyCitation(quote: Citation) {
  const span = document.createElement('span')
  span.dataset.chip = formatChipMarker(citationChipFor(quote))
  span.textContent = `“${quote.text}”`
  try {
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([span.outerHTML], { type: 'text/html' }),
      'text/plain': new Blob([span.textContent], { type: 'text/plain' }),
    })])
    return true
  } catch (error) {
    console.error('Failed to copy quote', error)
    toast.error('Could not copy quote')
    return false
  }
}

function Preview({ quote, close }: { quote: Citation; close: () => void }) {
  const [copied, setCopied] = useState(false)
  const navigate = useNavigate()
  const threads = useOptionalThread()
  const context = excerptContext(quote)
  return (
    <>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Quote className="size-3.5" /><span className="truncate">{quote.agentName ?? quote.agentSlug}</span>
        <button type="button" className="ml-auto p-1 hover:text-foreground" aria-label={copied ? 'Quote copied' : 'Copy quote'}
          onClick={() => void copyCitation(quote).then(setCopied)}>
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
        <button type="button" className="inline-flex shrink-0 items-center gap-1 hover:text-foreground"
          onClick={() => {
            close()
            if (quote.threadId && threads?.sessionId === quote.sessionId && threads.agentSlug === quote.agentSlug) {
              const chat = threads.chats.find(item => item.id === quote.threadId)
              if (!chat) return toast('Thread unavailable')
              threads.open({ kind: 'chat', parent: chat.parent, id: chat.id, excerpt: quote })
              return
            }
            void navigate({
              to: '/agents/$slug/sessions/$sessionId',
              params: { slug: quote.agentSlug, sessionId: quote.sessionId },
              search: quote.threadId ? {sideChatId:quote.threadId} : { message: quote.messageId },
              state: { citation: quote },
            })
          }}>
          Open source <ArrowUpRight className="size-3.5" />
        </button>
      </div>
      <div className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words text-sm text-muted-foreground">
        {context?.before}<mark className="rounded bg-muted text-foreground">{quote.text}</mark>{context?.after}
      </div>
    </>
  )
}

export function SideChatCard({ chip, sent }: { chip: Chip; sent?: boolean }) {
  const threads = useOptionalThread()
  const ref = readThreadChip(chip)
  const teammate = ref?.kind === 'teammate'
  const chat = threads?.chats.find(item => item.id === ref?.childId && (item.parent.type === 'user') === teammate)
  const time = ref?.attachedAt && new Date(ref.attachedAt)
  const latest = chat?.summary.lastMessageUuid
  const status = !chat ? 'Unavailable' : latest && latest !== ref?.throughMessageUuid
    ? 'Newer replies excluded'
    : sent ? 'Shared thread' : 'Share through selected reply'
  function open() {
    if (!chat || !threads) return toast('Thread unavailable')
    if (teammate) threads.openThread(chat.parent)
    else threads.open({ kind: 'chat', parent: chat.parent, id: chat.id })
  }
  return <span data-citation="" data-thread-reference="" className="not-prose inline-flex w-[min(420px,100%)] max-w-full select-none items-center rounded-lg border bg-background align-middle text-xs">
    <button type="button" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-muted"
      onClick={open}>
      <MessagesCircleIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block text-[11px] text-muted-foreground">{status}{time && <time dateTime={ref?.attachedAt} title={time.toLocaleString()}> · Attached {time.toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})}</time>}</span>
        <span className="block truncate font-medium">{(teammate ? 'Teammates · ' : 'Thread · ') + chip.label}</span>
      </span>
      <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
    {!sent && <button type="button" className="rounded p-2 text-muted-foreground hover:text-foreground" aria-label="Remove thread reference"
      onClick={event => removeComposerChip(event.currentTarget)}><X className="size-3.5" /></button>}
  </span>
}

export function CitationChip({ chip, sent }: { chip: Chip; sent?: boolean }) {
  const [open, setOpen] = useState(false)
  const quote = readCitation(chip)
  if (!quote) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" tabIndex={sent ? 0 : -1} data-citation="" data-chip={sent ? formatChipMarker(chip) : undefined}
          className={cn(
            'not-prose mx-0.5 inline-flex h-[18px] max-w-[min(224px,100%_-_4px)] cursor-pointer select-none items-center gap-1 rounded-[6px] border border-foreground/10 bg-muted px-1.5 align-middle text-xs font-medium text-foreground hover:bg-accent data-[state=open]:border-foreground/40',
            '[[data-chip-selected]_&]:bg-foreground [[data-chip-selected]_&]:text-background',
            '[[data-chip-warning]_&]:outline [[data-chip-warning]_&]:outline-1 [[data-chip-warning]_&]:outline-dotted [[data-chip-warning]_&]:outline-amber-500/90',
          )}>
          <Quote className="size-3 shrink-0 fill-current" /><span className="truncate">{quote.text}</span>
          <ArrowUpRight className="size-3 shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" sideOffset={8} collisionPadding={12} className="w-[min(360px,90vw)] p-3"
        onOpenAutoFocus={event => { if (!sent) event.preventDefault() }}
        onCloseAutoFocus={event => event.preventDefault()}>
        <Preview quote={quote} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

export function SentCitation({ node }: { node?: Element }) {
  const chip = node?.data?.citationChip
  return chip ? <CitationChip chip={chip} sent /> : null
}

declare module 'hast' {
  interface ElementData { citationChip?: Chip }
}

// Only validated user-message metadata can produce these elements. Excerpt
// contents never become Markdown, links, file references or mentions.
export function rehypeCitations({ citations }: { citations: Citations }) {
  return (tree: Root) => {
    visit(tree, 'text', (node, index, parent) => {
      if (!parent || index === undefined) return
      const parts: ElementContent[] = []
      let end = 0
      for (const match of node.value.matchAll(citationPattern)) {
        const quote = citations.get(match[0])
        if (!quote) continue
        if (match.index > end) parts.push({ type: 'text', value: node.value.slice(end, match.index) })
        parts.push({
          type: 'element', tagName: 'sent-citation', properties: {},
          data: { citationChip: citationChipFor(quote) },
          children: [{ type: 'text', value: quote.text }],
        })
        end = match.index + match[0].length
      }
      if (!end) return
      if (end < node.value.length) parts.push({ type: 'text', value: node.value.slice(end) })
      parent.children.splice(index, 1, ...parts)
      return [SKIP, index + parts.length]
    })
  }
}
