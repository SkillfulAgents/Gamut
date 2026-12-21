import { describe, expect, it } from 'vitest'
import type { DashboardSnapshot } from '@shared/lib/dashboard-inspect-schema'
import { anchorAt, anchorLabel } from './anchor'

function snapshot(element: Partial<NonNullable<DashboardSnapshot['element']>> | null): DashboardSnapshot {
  return {
    url: 'http://localhost/api/agents/a/artifacts/revenue/q3?tab=2',
    basePath: '/api/agents/a/artifacts/revenue/',
    title: 'Q3',
    viewport: { width: 800, height: 600 },
    scroll: { x: 0, y: 0, width: 800, height: 600 },
    devicePixelRatio: 1,
    selection: '',
    element: element && { tag: 'div#chart', path: 'main > div#chart', text: 'Weekly bookings', rect: { x: 100, y: 200, width: 400, height: 100 }, selector: '#chart', ...element },
    logs: [],
    droppedLogs: 0,
  }
}

describe('anchorAt', () => {
  it('is the element under the point and where in its box the point is, on the dashboard\'s own route', () => {
    expect(anchorAt(snapshot({}), { x: 200, y: 250 })).toEqual({
      selector: '#chart', fx: 0.25, fy: 0.5, route: '/q3?tab=2', text: 'Weekly bookings',
    })
  })

  it('keeps the point inside the box when the rounded box does not quite contain it', () => {
    expect(anchorAt(snapshot({}), { x: 99, y: 301 })).toMatchObject({ fx: 0, fy: 1 })
    expect(anchorAt(snapshot({ rect: { x: 5, y: 5, width: 0, height: 0 } }), { x: 5, y: 5 })).toMatchObject({ fx: 0.5, fy: 0.5 })
  })

  it('puts a label written on several lines on one, and has no anchor for a name the server would refuse', () => {
    expect(anchorAt(snapshot({ text: '', label: 'Bookings\n  by week' }), { x: 200, y: 250 })).toMatchObject({ text: 'Bookings by week' })
    expect(anchorAt(snapshot({ selector: 'body > my-élément:nth-child(1)' }), { x: 200, y: 250 })).toBeNull()
  })

  it('knows an element with no words of its own by its label, else by the text around it', () => {
    expect(anchorAt(snapshot({ text: '', label: 'Bookings by week' }), { x: 200, y: 250 })).toMatchObject({ text: 'Bookings by week' })
    expect(anchorAt(snapshot({ text: '', context: 'Weekly bookings' }), { x: 200, y: 250 })).toMatchObject({ text: 'Weekly bookings' })
    expect(anchorAt(snapshot({ text: '' }), { x: 200, y: 250 })).toMatchObject({ text: '' })
    // Cut to what a card shows, once, where the anchor is made.
    expect(anchorAt(snapshot({ text: '', context: 'c'.repeat(600) }), { x: 200, y: 250 })?.text).toBe(`${'c'.repeat(40)}…`)
  })

  it('never carries a viewer\'s pass for the frame in its route', () => {
    const underPass = { ...snapshot({}), url: 'http://localhost/api/d/PASSTOKEN123/api/agents/a/artifacts/revenue/q3?tab=2' }
    // Whatever the page says its mount is: the right one without the pass, none, or a prefix short enough to leave the pass in.
    expect(anchorAt(underPass, { x: 200, y: 250 })?.route).toBe('/q3?tab=2')
    expect(anchorAt({ ...underPass, basePath: undefined }, { x: 200, y: 250 })?.route).toBe('/q3?tab=2')
    expect(anchorAt({ ...underPass, basePath: '/api/' }, { x: 200, y: 250 })?.route).toBe('/q3?tab=2')
  })

  it('is nothing when the page did not answer, nothing is there, or the element has no name', () => {
    expect(anchorAt(null, { x: 1, y: 1 })).toBeNull()
    expect(anchorAt(snapshot(null), { x: 1, y: 1 })).toBeNull()
    expect(anchorAt(snapshot({ selector: undefined }), { x: 1, y: 1 })).toBeNull()
  })
})

describe('anchorLabel', () => {
  it('is the words the element is known by, and nothing when it has none', () => {
    expect(anchorLabel({ text: '  Weekly bookings ' })).toBe('Weekly bookings')
    expect(anchorLabel({ text: '' })).toBeNull()
  })
})
