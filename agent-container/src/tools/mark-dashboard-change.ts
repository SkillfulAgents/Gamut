import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { dashboardManager } from '../dashboard-manager'
import { notifyDashboardChangeMarked } from '../host-events'

/** As the host caps them (`dashboardChangeMarkedEventSchema`). */
const SELECTOR_MAX = 600
const NOTE_MAX = 200

/**
 * The whole page, however it is spelled. An outline around everything tells a
 * viewer nothing, and it is what a model reaches for after removing an element.
 */
const WHOLE_PAGE_SELECTOR = /^(?:html|body|:root|html\s*>?\s*body)$/i

/**
 * When a mark was last refused because the dashboard had not been restarted
 * since its files changed, by dashboard. A mark after a restart is taken even
 * if files changed again since: a dashboard may write files of its own, and
 * one refusal per restart cannot become a loop.
 */
const refusedUnrestartedAt = new Map<string, number>()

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
  `Mark the element of a dashboard that you changed, with one line saying what changed. People with the dashboard open see that element outlined while you work, and each person is shown it once, briefly, when you are done; your line shows when they open it.

Call it whenever you changed something on a dashboard's page that a person could point at, however the work was asked for (a comment on the dashboard, an approved request, or a plain message in chat), once the dashboard is serving the change: after you edit its files, restart it with start_dashboard first, or the page still shows the old version. Do not call it when you changed nothing, for example when you only answered a question. A later call in the same conversation replaces the earlier mark.

selector is a CSS selector that finds exactly one element in the dashboard's page: the one you changed.
- Prefer an id or a data-testid ("#weekly-bookings"). If the element has neither and you are editing it anyway, give it an id and use that. Avoid long positional chains (":nth-child" steps): they stop matching when the page changes.
- When the work came from a comment or a request made on the dashboard, its message gives the selector of the element the person pointed at: use it if that element is still the one you changed, otherwise give the selector of the new one.
- If you removed an element, mark the closest element that still exists and contained it (its card or section), not the whole page.
- If you changed several elements, mark the smallest element that contains them all, or the most important one, and name the others in the note.`,
  {
    dashboard: z.string().describe('The slug of the dashboard you changed'),
    selector: z.string().min(1).max(SELECTOR_MAX).describe('A CSS selector that finds the changed element in the dashboard page, e.g. "#weekly-bookings"'),
    note: z.string().min(1).max(NOTE_MAX).describe('One line saying what changed, e.g. "Each bar is now split by region."'),
  },
  async (args) => {
    const selector = args.selector.trim()
    if (WHOLE_PAGE_SELECTOR.test(selector)) {
      return text(`Not marked: "${selector}" is the whole page. Mark the smallest element that contains what you changed. If you removed an element, mark the card or section it was in.`, true)
    }
    // An outline on a page that does not show the change tells people something untrue, and a
    // running server is not told that its files changed. Refused once per restart, never twice.
    const { edited, startedAt } = dashboardManager.editedSinceStart(args.dashboard)
    const refusedAt = refusedUnrestartedAt.get(args.dashboard)
    if (edited && startedAt !== null && (refusedAt === undefined || startedAt <= refusedAt)) {
      refusedUnrestartedAt.set(args.dashboard, Date.now())
      return text(`Not marked yet: files of the "${args.dashboard}" dashboard changed after its server last started, so its page still shows the old version. Call start_dashboard with slug "${args.dashboard}" to restart it, check that the page shows your change, then mark again.`, true)
    }
    refusedUnrestartedAt.delete(args.dashboard)
    try {
      const sent = await notifyDashboardChangeMarked({
        dashboardSlug: args.dashboard,
        sessionId: getCallerSessionId(),
        selector,
        note: args.note.trim(),
      })
      // Only what was observed: the mark was handed over, or it could not be.
      return sent
        ? text(`Marked ${selector} on the "${args.dashboard}" dashboard.`)
        : text('The mark was not sent: this container has no connection to the app.', true)
    } catch (error) {
      return text(`The mark was not recorded: ${error instanceof Error ? error.message : String(error)}`, true)
    }
  },
)
