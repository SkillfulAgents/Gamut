import { dashboardRoute, type DashboardSnapshot } from '@shared/lib/dashboard-inspect-schema'
import { DASHBOARD_ANCHOR_LABEL_MAX, dashboardAnchorSchema, type DashboardAnchor } from '@shared/lib/dashboard-work/schema'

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
export function anchorAt(snapshot: DashboardSnapshot | null, point: { x: number; y: number }): DashboardAnchor | null {
  const element = snapshot?.element
  if (!snapshot || !element?.selector) return null
  const { rect } = element
  const anchor = dashboardAnchorSchema.safeParse({
    selector: element.selector,
    fx: rect.width > 0 ? fraction((point.x - rect.x) / rect.width) : 0.5,
    fy: rect.height > 0 ? fraction((point.y - rect.y) / rect.height) : 0.5,
    route: dashboardRoute(snapshot.url, snapshot.basePath),
    // The words a person would know the element by: its own, else its label,
    // else the text around it (a chart's bars have none of their own).
    text: cutShort(element.text || element.label || element.context || ''),
  })
  return anchor.success ? anchor.data : null
}

/**
 * One line (a label can hold line breaks, which an anchor may not), cut to
 * what a card shows. Cut here, once: the card and the agent are both given
 * the anchor's text as it is stored, so they cannot differ.
 */
function cutShort(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim()
  return text.length > DASHBOARD_ANCHOR_LABEL_MAX ? `${text.slice(0, DASHBOARD_ANCHOR_LABEL_MAX).trimEnd()}…` : text
}

/** What a card calls the element: the words it is known by. Null when it has none: a tag name means nothing to the reader. */
export function anchorLabel(anchor: Pick<DashboardAnchor, 'text'>): string | null {
  return anchor.text.trim() || null
}
