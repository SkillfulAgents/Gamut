import { formatDistanceToNow } from 'date-fns'
import { TimerOff } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { useBrowserRestore } from '@renderer/hooks/use-browser-restore'
import { useUser } from '@renderer/context/user-context'
import type { BrowserLost } from '@shared/lib/browser-lost'

interface BrowserLostPanelProps {
  agentSlug: string
  sessionId: string
  lost: BrowserLost
}

/** When the browser went away, said relatively ("5 minutes ago"); empty for a time that does not parse. */
function lostWhen(lostAt: string): string {
  const date = new Date(lostAt)
  return Number.isNaN(date.getTime()) ? '' : ` ${formatDistanceToNow(date, { addSuffix: true })}`
}

/**
 * In place of the page, once the session's browser went away by itself (a
 * cloud provider ends its session after a while): what happened, and Restore,
 * which reopens its tabs where they were. The agent restores it on its own the
 * next time it uses the browser, so this is for the person who wants it back
 * now, or wants it gone.
 */
export function BrowserLostPanel({ agentSlug, sessionId, lost }: BrowserLostPanelProps) {
  const { canUseAgent } = useUser()
  const { restore, dismiss, pending, error } = useBrowserRestore(agentSlug, sessionId)
  const when = lostWhen(lost.lostAt)
  // A browser that only stopped answering is not said to have closed: it may still run.
  const title = lost.cause === 'unreachable' ? 'Lost connection to the browser' : 'The browser closed'
  const what = lost.cause === 'ended'
    ? `The browser provider ended this browser's session${when}.`
    : lost.cause === 'exited'
      ? `The browser quit${when}.`
      : `It stopped responding${when}.`
  const its = lost.tabs === 1 ? 'Its tab' : `Its ${lost.tabs} tabs`
  const where = lost.tabs === 1 ? 'it was' : 'they were'
  // A browser that only stopped answering may still run: Restore then reaches it as it was.
  const tabs = lost.tabs === 0
    ? 'It had no pages open.'
    : lost.cause === 'unreachable'
      ? `If it is still running, Restore reaches it as it was; otherwise ${its.toLowerCase()} ${lost.tabs === 1 ? 'is' : 'are'} reopened where ${where}, without anything typed into ${lost.tabs === 1 ? 'it' : 'them'}.`
      : `${its} can be reopened where ${where}; anything typed into a page is not kept.`

  return (
    <div
      className="flex aspect-video w-full flex-col items-center justify-center gap-3 border-y border-border/40 bg-muted/30 px-6 py-8 text-center"
      data-testid="browser-lost-panel"
    >
      <TimerOff className="h-6 w-6 text-muted-foreground" aria-hidden />
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs text-muted-foreground">{what} {tabs}</p>
        {canUseAgent(agentSlug) && (
          <p className="text-xs text-muted-foreground">The agent reopens it by itself the next time it uses the browser.</p>
        )}
      </div>
      {canUseAgent(agentSlug) && (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            onClick={() => { void restore() }}
            loading={pending === 'restoring'}
            disabled={pending !== null}
            data-testid="browser-lost-restore"
          >
            Restore
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => { void dismiss() }}
            loading={pending === 'dismissing'}
            disabled={pending !== null}
            data-testid="browser-lost-close"
          >
            Close
          </Button>
        </div>
      )}
      {error && <p className="max-w-sm text-2xs text-destructive" role="alert">{error}</p>}
    </div>
  )
}
