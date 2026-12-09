import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { notifyDashboardChangeMarked } from '../host-events'

/** As the host caps them (`dashboardChangeMarkedEventSchema`). */
const SELECTOR_MAX = 600
const NOTE_MAX = 200

function text(value: string, isError = false) {
  return { content: [{ type: 'text' as const, text: value }], ...(isError ? { isError: true } : {}) }
}

/**
 * How the agent says which element of a dashboard it changed. Nothing maps a
 * file edit to a place on the page, so the dashboard can only outline what
 * the agent names here. The mark is kept by the host on the calling session's
 * work, which is why the tool is bound to a session.
 *
 * @param getCallerSessionId - the session's current id at call time (it changes on a query restart).
 */
export const makeMarkDashboardChangeTool = (getCallerSessionId: () => string) => tool(
  'mark_dashboard_change',
  `Mark the element of a dashboard that you changed, with one line saying what changed. People looking at the dashboard see that element outlined for 24 hours, with your line.

Call it after the change is live (after start_dashboard), when your work changed something on the page a person could point at. A later call in the same conversation replaces the earlier mark.

selector is a CSS selector that finds the changed element in the dashboard's page. When the work came from a comment or a request made on the dashboard, its message gives the selector of the element the person pointed at: use it if that element is still the one you changed, otherwise give the selector of the new one.`,
  {
    dashboard: z.string().describe('The slug of the dashboard you changed'),
    selector: z.string().min(1).max(SELECTOR_MAX).describe('A CSS selector that finds the changed element in the dashboard page, e.g. "#weekly-bookings"'),
    note: z.string().min(1).max(NOTE_MAX).describe('One line saying what changed, e.g. "Each bar is now split by region."'),
  },
  async (args) => {
    try {
      const sent = await notifyDashboardChangeMarked({
        dashboardSlug: args.dashboard,
        sessionId: getCallerSessionId(),
        selector: args.selector.trim(),
        note: args.note.trim(),
      })
      // Only what was observed: the mark was handed over, or it could not be.
      return sent
        ? text(`Marked ${args.selector.trim()} on the "${args.dashboard}" dashboard.`)
        : text('The mark was not sent: this container has no connection to the app.', true)
    } catch (error) {
      return text(`The mark was not recorded: ${error instanceof Error ? error.message : String(error)}`, true)
    }
  },
)
