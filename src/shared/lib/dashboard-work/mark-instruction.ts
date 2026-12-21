/** The tool with which the agent says what it changed (`agent-container/src/tools/mark-dashboard-change.ts`). */
const MARK_DASHBOARD_CHANGE_TOOL = 'mark_dashboard_change'

/** Page text inside backticks, which it cannot close. */
export function code(value: string): string {
  return `\`${value.replace(/`/g, "'")}\``
}

/**
 * How the agent is asked to mark its change, in the message a comment or an
 * approved request sends it. Conditional on purpose: an agent image older than
 * the tool is told nothing it cannot do.
 */
export function markChangeInstruction(dashboardSlug: string, selector: string | undefined): string {
  // A pin on the page's background is named "body" by the inspector, and the
  // tool refuses the whole page: offering it would ask for a call that fails.
  const which = selector && selector !== 'body'
    ? `the CSS selector of the element you changed (${code(selector)} if it is still that element)`
    : 'the CSS selector of the element you changed'
  // The restart comes first and is not conditional: without it the page the person is looking at
  // never shows the change (seen on staging: the files were edited, the mark made, the page unchanged).
  return `- When the change is made, restart the dashboard with start_dashboard so its page shows it. Then, if you have the ${MARK_DASHBOARD_CHANGE_TOOL} tool, call it with dashboard "${dashboardSlug}", ${which}, and one line saying what changed: it shows the people looking at the dashboard what you did`
}
