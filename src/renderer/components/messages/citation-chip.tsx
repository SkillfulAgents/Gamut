import { useRef, useState } from 'react'
import { cn } from '@shared/lib/utils'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { ArrowUpRight, Check, Copy, Quote } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { formatChipMarker, type Chip } from '@renderer/lib/chip-marker'
import type { Citation } from '@shared/lib/utils/citations'
import { quoteText } from '@shared/lib/user-message/citation'
import { citationChipFor, readCitation } from './citation'
import type { ComposerChipKind } from './composer-chips'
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
  span.textContent = quoteText(quote.text)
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
            void navigate({
              to: '/agents/$slug/sessions/$sessionId',
              params: { slug: quote.agentSlug, sessionId: quote.sessionId },
              search: { message: quote.messageId },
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

export const citationChip: ComposerChipKind = {
  render: chip => ['span', { 'data-chip-content': '', class: 'select-none' }, chip.label],
  Content: CitationChip,
  Sent: ({ chip }) => <CitationChip chip={chip} sent />,
  activate: element => element.querySelector<HTMLButtonElement>('[data-citation]')?.click(),
}

function CitationChip({ chip, sent }: { chip: Chip; sent?: boolean }) {
  const quote = readCitation(chip)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const returnToEditor = useRef(false)
  if (!quote) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button ref={trigger} type="button" tabIndex={sent ? 0 : -1} data-citation="" data-chip={sent ? formatChipMarker(chip) : undefined}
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
        onEscapeKeyDown={() => { returnToEditor.current = !sent }}
        onCloseAutoFocus={event => {
          // A draft chip is an editor atom. Escape resumes the current selection.
          // An outside click keeps the focus wherever the user moved it.
          if (sent) return
          event.preventDefault()
          if (returnToEditor.current) trigger.current?.closest<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true })
          returnToEditor.current = false
        }}>
        <Preview quote={quote} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}
