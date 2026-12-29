import { ChevronRight, SquareTerminal } from 'lucide-react'
import { useSessionTray } from '@renderer/context/session-tray-context'
import { parseScriptNotice, SCRIPT_TITLE, type ParsedScriptNotice } from '@shared/lib/tools/request-script-run/script-job-message'
import { cn } from '@shared/lib/utils/cn'
import type { UserMessageKindSpec, UserMessageRenderProps } from './types'

const statusLabels: Record<ParsedScriptNotice['status'], string> = {
  finished: 'finished',
  failed: 'failed',
  stopped: 'was stopped',
  lost: '· Result unavailable',
}

/** A script the agent left running on the user's machine is over. Opens it in the drawer. */
function ScriptFinishedNotice({ text, message }: UserMessageRenderProps) {
  const tray = useSessionTray()
  const notice = parseScriptNotice(text)
  if (!notice) return null
  const name = notice.label ? `Script: ${notice.label}` : SCRIPT_TITLE
  const label = statusLabels[notice.status]
  const open = tray ? () => tray.openUtility('background', notice.jobId) : undefined
  const Row = open ? 'button' : 'div'

  return (
    <Row
      type={open ? 'button' : undefined}
      onClick={open}
      aria-label={open ? `${name} ${label}. View output` : undefined}
      className={cn(
        'flex w-full max-w-[80%] items-center gap-2 rounded-md border border-border/70 px-2 py-1.5 text-left text-sm',
        open && 'hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
      )}
      data-testid="script-finished-notice"
      data-turn-anchor-id={message.id}
    >
      <SquareTerminal aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate text-foreground/65" title={name}>{name}</span>{' '}
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      {open && <ChevronRight aria-hidden className="ml-auto size-3.5 shrink-0 text-muted-foreground" />}
    </Row>
  )
}

export const scriptFinishedNotice: UserMessageKindSpec = {
  kind: 'script-finished',
  match: (text) => parseScriptNotice(text) !== null,
  hidden: false,
  Render: ScriptFinishedNotice,
  chrome: 'row',
}
