import type { ReactNode, RefObject } from 'react'
import { Content as PopoverContentInPlace, type PopoverContentProps } from '@radix-ui/react-popover'
import { AppLink } from '@renderer/components/ui/app-link'
import { Popover } from '@renderer/components/ui/popover'
import type { ApiAgent } from '@shared/lib/types/api'
import { cn } from '@shared/lib/utils/cn'
import { useDashboardFramePointerDown } from '../comments/dashboard-frame'

/**
 * What the cards the pointing layer opens over a dashboard share: the popover
 * they open in, and the two small parts every card of the agent's work uses.
 */

export type PointingAgent = Pick<ApiAgent, 'slug' | 'avatar' | 'name'>

/** The word that marks everything the agent draws, so it is never taken for a person. */
export function AgentTag() {
  return <span className="dashboard-point-agent-tag">Agent</span>
}

export function SessionLink({ routeAgentSlug, sessionId }: { routeAgentSlug: string; sessionId: string }) {
  return (
    <AppLink
      to="/agents/$slug/sessions/$sessionId"
      params={{ slug: routeAgentSlug, sessionId }}
      className="dashboard-point-link"
      data-testid="dashboard-point-session-link"
    >
      Open the session
    </AppLink>
  )
}

/**
 * A popover over the dashboard. Radix closes it on Escape (the topmost open
 * popover takes the key, so one opened from a card closes before the card) and
 * on a press outside it in the app. A press inside the dashboard is the one
 * Radix cannot see, because the frame is another document: the page reports
 * it, and the popover closes on that too.
 */
export function DashboardPointPopover({ frameRef, open, onOpenChange, children }: {
  frameRef: RefObject<HTMLIFrameElement | null>
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}) {
  useDashboardFramePointerDown(frameRef, open, () => onOpenChange(false))
  return <Popover open={open} onOpenChange={onOpenChange}>{children}</Popover>
}

/** How near a card may come to the frame's edges. */
const CARD_EDGE_GAP_PX = 12

/**
 * The card of a `DashboardPointPopover`, placed by Radix beside what it belongs
 * to and kept inside the frame (`boundary` is the layer).
 *
 * It is rendered in the layer, not in a portal: it stays under the app's own
 * menus and dialogs, follows its trigger in the tab order, and is hidden with the
 * layer while the dashboard is captured for a comment.
 */
export function DashboardPointCard({ boundary, className, ...props }: PopoverContentProps & { boundary: HTMLElement | null }) {
  return (
    <PopoverContentInPlace
      collisionBoundary={boundary}
      collisionPadding={CARD_EDGE_GAP_PX}
      // Opening a card does not move the keyboard: a notification's "Open" must not land on Decline.
      onOpenAutoFocus={(event) => event.preventDefault()}
      // Coming back to the window gives the focus back to whatever had it. That is not letting go of the card.
      onFocusOutside={(event) => event.preventDefault()}
      className={cn('dashboard-point-card-popover', className)}
      {...props}
    />
  )
}
