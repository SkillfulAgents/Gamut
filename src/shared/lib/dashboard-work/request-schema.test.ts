import { describe, expect, it } from 'vitest'
import { decideDashboardRequestBodySchema, raiseDashboardRequestBodySchema } from './request-schema'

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
