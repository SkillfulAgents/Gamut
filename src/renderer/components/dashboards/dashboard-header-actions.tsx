import { Dock, ExternalLink, Eye, EyeOff, Loader2, MessageSquarePlus, RefreshCw } from 'lucide-react'
import { useDashboardHeader } from '@renderer/context/dashboard-header-context'
import { cn } from '@shared/lib/utils/cn'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@renderer/components/ui/tooltip'

export function DashboardHeaderActions({
  agentSlug,
  dashboardSlug,
}: {
  agentSlug: string
  dashboardSlug: string | null
}) {
  const dashboardHeader = useDashboardHeader(agentSlug, dashboardSlug)
  const actions = dashboardHeader?.actions
  if (!actions) return null

  const refreshLabel = actions.refreshState === 'refreshing'
    ? 'Refreshing dashboard'
    : actions.refreshState === 'loading'
      ? 'Loading dashboard'
      : 'Refresh dashboard'

  const comment = actions.comment
  const commenting = comment && comment.state !== 'idle'
  // One button, two meanings: a comment goes to the agent, a request waits for its owner.
  const commentWords = comment?.kind === 'request'
    ? { enter: 'Request a change', exit: 'Stop requesting a change', tip: 'Request a change: the agent’s owner approves it first', exitTip: 'Stop requesting a change (Esc)' }
    : { enter: 'Add comment', exit: 'Exit comment mode', tip: 'Comment on this dashboard: an agent makes the change', exitTip: 'Exit comment mode (Esc)' }
  const agentOnDashboard = actions.agentOnDashboard
  const teammateCursors = actions.teammateCursors
  // The eye is crossed out only when everything it offers is hidden.
  const allHidden = (agentOnDashboard?.hidden ?? true) && (teammateCursors?.hidden ?? true)

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex items-center gap-0" data-testid="dashboard-header-actions">
        {comment && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={comment.onToggle}
                disabled={comment.disabled || comment.state === 'opening' || comment.state === 'sending'}
                aria-pressed={!!commenting}
                aria-label={commenting ? commentWords.exit : commentWords.enter}
                data-testid={comment.kind === 'request' ? 'dashboard-request-button' : 'dashboard-comment-button'}
                className={cn(
                  commenting && 'bg-sky-500/15 text-sky-600 hover:bg-sky-500/20 hover:text-sky-600 dark:text-sky-300 dark:hover:text-sky-300',
                )}
              >
                {comment.state === 'opening' || comment.state === 'sending'
                  ? <Loader2 className="h-4 w-4 animate-spin" />
                  : <MessageSquarePlus className="h-4 w-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              <p>{commenting ? commentWords.exitTip : commentWords.tip}</p>
            </TooltipContent>
          </Tooltip>
        )}
        {(agentOnDashboard || teammateCursors) && (
          <Popover>
            <PopoverTrigger asChild>
              {/* A preference, kept per browser, so it is the control that gives way: in a narrow window the header
                  needs its room for the page's name (collaboration-big-team-dashboard.spec.ts). */}
              <Button
                variant="ghost"
                size="icon"
                aria-label="What to show on this dashboard"
                className={cn('hidden lg:inline-flex', allHidden && 'text-muted-foreground')}
                data-testid="dashboard-show-menu"
              >
                {allHidden ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 space-y-3 p-3" data-testid="dashboard-show-menu-content">
              {agentOnDashboard && (
                <div className="space-y-1">
                  <div className="flex items-center gap-3 text-sm">
                    <span className="flex-1">The agent on the dashboard</span>
                    <Switch
                      checked={!agentOnDashboard.hidden}
                      onCheckedChange={agentOnDashboard.onToggle}
                      aria-label="Show the agent on the dashboard"
                      data-testid="dashboard-show-agent-switch"
                    />
                  </div>
                  <p className="text-xs leading-snug text-muted-foreground">Where it is working and what it changed.</p>
                </div>
              )}
              {teammateCursors && (
                <div className="space-y-1">
                  <div className="flex items-center gap-3 text-sm">
                    <span className="flex-1">Teammates’ cursors</span>
                    <Switch
                      checked={!teammateCursors.hidden}
                      onCheckedChange={teammateCursors.onToggle}
                      aria-label="Show teammates’ cursors on the dashboard"
                      data-testid="dashboard-show-cursors-switch"
                    />
                  </div>
                  <p className="text-xs leading-snug text-muted-foreground">Where others are pointing. Yours is still shown to them.</p>
                </div>
              )}
              <p className="text-xs leading-snug text-muted-foreground">Only changes what you see, in this browser.</p>
            </PopoverContent>
          </Popover>
        )}
        {actions.onAddToDock && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={actions.onAddToDock}
                aria-label="Add dashboard to Dock"
              >
                <Dock className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent><p>Add to Dock</p></TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={actions.onOpenExternal}
              aria-label="Open dashboard in new window"
            >
              <ExternalLink className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent><p>Open in new window</p></TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={actions.onRefresh}
              disabled={actions.refreshState !== 'idle'}
              aria-label={refreshLabel}
            >
              {actions.refreshState !== 'idle'
                ? <Loader2 className="h-4 w-4 animate-spin" />
                : <RefreshCw className="h-4 w-4" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent><p>{refreshLabel}</p></TooltipContent>
        </Tooltip>
      </div>
    </TooltipProvider>
  )
}
