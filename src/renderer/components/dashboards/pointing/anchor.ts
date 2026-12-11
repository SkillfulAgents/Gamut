import { dashboardRoute, type DashboardSnapshot } from '@shared/lib/dashboard-inspect-schema'
import { DASHBOARD_ANCHOR_LABEL_MAX, dashboardRequestAnchorSchema, type DashboardRequestAnchor } from '@shared/lib/dashboard-requests/schema'

function fraction(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/**
 * The anchor of a point of the frame (CSS pixels), from what the page said is
 * under it. Null when the page did not answer, nothing is there, the element
 * is too deep to name, or what names it is not something the server will
 * store (the same schema refuses it there): then there is no place to come
 * back to, and the person is told so before they write anything.
 */
export function anchorAt(snapshot: DashboardSnapshot | null, point: { x: number; y: number }): DashboardRequestAnchor | null {
  const element = snapshot?.element
  if (!snapshot || !element?.selector) return null
  const { rect } = element
  const anchor = dashboardRequestAnchorSchema.safeParse({
    selector: element.selector,
    fx: rect.width > 0 ? fraction((point.x - rect.x) / rect.width) : 0.5,
    fy: rect.height > 0 ? fraction((point.y - rect.y) / rect.height) : 0.5,
    route: dashboardRoute(snapshot.url, snapshot.basePath),
    tag: element.tag,
    // The words a person would know the element by: its own, else its label,
    // else the text around it (a chart's bars have none of their own).
    // One line: a label (aria-label, title) can hold line breaks, which an anchor may not.
    text: (element.text || element.label || element.context || '').replace(/\s+/g, ' ').trim().slice(0, ANCHOR_TEXT_MAX),
  })
  return anchor.success ? anchor.data : null
}

/** As the stored anchor caps it (`dashboardRequestAnchorSchema`). */
const ANCHOR_TEXT_MAX = 400

/** What a card calls the element: the words it is known by, cut short. Null when it has none: a tag name means nothing to the reader. */
export function anchorLabel(anchor: Pick<DashboardRequestAnchor, 'text'>): string | null {
  const text = anchor.text.trim()
  if (!text) return null
  return text.length > DASHBOARD_ANCHOR_LABEL_MAX ? `${text.slice(0, DASHBOARD_ANCHOR_LABEL_MAX).trimEnd()}…` : text
}
