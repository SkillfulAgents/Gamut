import { describe, expect, it } from 'vitest'
import { DASHBOARD_REQUEST_ROUTE_MAX, decideDashboardRequestBodySchema, raiseDashboardRequestBodySchema } from './request-schema'
import { dashboardAnchorSchema } from './schema'

const ANCHOR = { selector: '#chart > div:nth-child(2)', fx: 0.25, fy: 1, route: '/q3?tab=2', text: 'Week 12' }

describe('raiseDashboardRequestBodySchema', () => {
  it('has words, trimmed and capped, and an anchor the dashboard wrote', () => {
    expect(raiseDashboardRequestBodySchema.parse({ anchor: ANCHOR, body: '  Split by region  ' }).body).toBe('Split by region')
    expect(raiseDashboardRequestBodySchema.safeParse({ anchor: ANCHOR, body: '   ' }).success).toBe(false)
    expect(raiseDashboardRequestBodySchema.safeParse({ anchor: ANCHOR, body: 'x'.repeat(2001) }).success).toBe(false)
    // A request may run over several lines: it is quoted line by line.
    expect(raiseDashboardRequestBodySchema.safeParse({ anchor: ANCHOR, body: 'one\ntwo' }).success).toBe(true)
    expect(raiseDashboardRequestBodySchema.safeParse({ anchor: { ...ANCHOR, selector: 'div.card' }, body: 'x' }).success).toBe(false)
  })

  // The route reaches the agent on approval, and the Owner's card has one line for it.
  it('holds a request\'s route to what the Owner\'s card can show, and leaves every other anchor its own limit', () => {
    const route = (length: number) => `/${'reports-emea.'.repeat(200)}`.slice(0, length)
    const withRoute = (length: number) => ({ anchor: { ...ANCHOR, route: route(length) }, body: 'x' })
    expect(DASHBOARD_REQUEST_ROUTE_MAX).toBe(200)
    expect(raiseDashboardRequestBodySchema.safeParse(withRoute(DASHBOARD_REQUEST_ROUTE_MAX)).success).toBe(true)
    expect(raiseDashboardRequestBodySchema.safeParse(withRoute(DASHBOARD_REQUEST_ROUTE_MAX + 1)).success).toBe(false)
    // Still a route: the shorter limit is on top of the anchor's rules, not in place of them.
    expect(raiseDashboardRequestBodySchema.safeParse({ anchor: { ...ANCHOR, route: 'reports' }, body: 'x' }).success).toBe(false)
    expect(raiseDashboardRequestBodySchema.safeParse({ anchor: { ...ANCHOR, route: '/api/d/pass/q3' }, body: 'x' }).success).toBe(false)
    // A comment's anchor, from someone who can instruct the agent anyway, is not shortened.
    expect(dashboardAnchorSchema.safeParse({ ...ANCHOR, route: route(1500) }).success).toBe(true)
  })
})

describe('decideDashboardRequestBodySchema', () => {
  it('is approve, or decline with an optional reason', () => {
    expect(decideDashboardRequestBodySchema.parse({ decision: 'approve' })).toEqual({ decision: 'approve' })
    expect(decideDashboardRequestBodySchema.parse({ decision: 'decline' })).toEqual({ decision: 'decline' })
    expect(decideDashboardRequestBodySchema.parse({ decision: 'decline', reason: ' Not now ' })).toEqual({ decision: 'decline', reason: 'Not now' })
    expect(decideDashboardRequestBodySchema.safeParse({ decision: 'decline', reason: 'x'.repeat(501) }).success).toBe(false)
    expect(decideDashboardRequestBodySchema.safeParse({ decision: 'done' }).success).toBe(false)
    expect(decideDashboardRequestBodySchema.safeParse({}).success).toBe(false)
  })
})
