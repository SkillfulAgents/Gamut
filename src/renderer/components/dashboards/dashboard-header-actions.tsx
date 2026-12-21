import { useState } from 'react'
import { Dock, ExternalLink, Eye, EyeOff, Loader2, MessageSquarePlus, MoreVertical, RefreshCw } from 'lucide-react'
import { useDashboardHeader, type DashboardHeaderRegistration } from '@renderer/context/dashboard-header-context'
import { cn } from '@shared/lib/utils/cn'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Separator } from '@renderer/components/ui/separator'
import { Switch } from '@renderer/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@renderer/components/ui/tooltip'

type DashboardActions = NonNullable<DashboardHeaderRegistration['actions']>

/**
 * A narrow header keeps its room for the page's name: below this width the
 * buttons that are not the comment collapse into one menu, as the agent's own
 * controls do (`AgentHeaderMobileMenu`). They move, they do not go away, so a
 * switch that hides something can always be reached to show it again.
 */
const INLINE_WHEN_WIDE = 'hidden lg:inline-flex'
const MENU_ROW = 'flex w-full items-center gap-2 rounded-item px-2 py-1.5 text-sm hover:bg-muted transition-colors disabled:pointer-events-none disabled:opacity-50'

/** The switches for what is drawn over the dashboard: one list, under the eye in a wide header and in the menu in a narrow one. */
function ShownOnDashboard({ agentOnDashboard, teammateCursors }: Pick<DashboardActions, 'agentOnDashboard' | 'teammateCursors'>) {
  return (
    <>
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
    </>
  )
}

function DashboardMoreMenu({ actions, refreshLabel }: { actions: DashboardActions; refreshLabel: string }) {
  const [open, setOpen] = useState(false)
  const run = (action: () => void) => () => {
    setOpen(false)
    action()
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="lg:hidden" aria-label="More dashboard actions" data-testid="dashboard-more-menu">
          {/* The refresh button is in the menu here, so its progress shows on the menu's own button. */}
          {actions.refreshState !== 'idle' ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreVertical className="h-4 w-4" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-1 lg:hidden" data-testid="dashboard-more-menu-content">
        {actions.onAddToDock && (
          <button type="button" className={MENU_ROW} onClick={run(actions.onAddToDock)}>
            <Dock className="h-4 w-4" />
            Add to Dock
          </button>
        )}
        <button type="button" className={MENU_ROW} onClick={run(actions.onOpenExternal)}>
          <ExternalLink className="h-4 w-4" />
          Open in new window
        </button>
        <button type="button" className={MENU_ROW} onClick={run(actions.onRefresh)} disabled={actions.refreshState !== 'idle'}>
          <RefreshCw className="h-4 w-4" />
          {refreshLabel}
        </button>
        {(actions.agentOnDashboard || actions.teammateCursors) && (
          <>
            <Separator className="my-1" />
            <div className="space-y-3 px-2 py-1.5">
              <ShownOnDashboard agentOnDashboard={actions.agentOnDashboard} teammateCursors={actions.teammateCursors} />
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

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
              <Button
                variant="ghost"
                size="icon"
                aria-label="What to show on this dashboard"
                className={cn(INLINE_WHEN_WIDE, allHidden && 'text-muted-foreground')}
                data-testid="dashboard-show-menu"
              >
                {allHidden ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
            </PopoverTrigger>
            {/* Open while the window narrows, its button is gone: it goes with it. */}
            <PopoverContent align="end" className="w-72 space-y-3 p-3 max-lg:hidden" data-testid="dashboard-show-menu-content">
              <ShownOnDashboard agentOnDashboard={agentOnDashboard} teammateCursors={teammateCursors} />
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
                className={INLINE_WHEN_WIDE}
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
              className={INLINE_WHEN_WIDE}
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
              className={INLINE_WHEN_WIDE}
            >
              {actions.refreshState !== 'idle'
                ? <Loader2 className="h-4 w-4 animate-spin" />
                : <RefreshCw className="h-4 w-4" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent><p>{refreshLabel}</p></TooltipContent>
        </Tooltip>
        <DashboardMoreMenu actions={actions} refreshLabel={refreshLabel} />
      </div>
    </TooltipProvider>
  )
}
