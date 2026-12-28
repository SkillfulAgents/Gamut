import { describe, expect, it } from 'vitest'
import type { WebhookEnvelope } from 'webhook-ingest'
import { DeliveryLog } from './delivery-log'

const envelope = (body = ''): WebhookEnvelope => ({
  kind: 'event', verified: false, method: 'POST', url: '', query: {}, headers: {}, content_type: null,
  body, body_encoding: 'utf8', received_at: '2026-01-01T00:00:00.000Z',
})

describe('DeliveryLog', () => {
  it('lists an endpoint\'s deliveries newest first and keeps only the most recent per endpoint', () => {
    const log = new DeliveryLog({ perEndpoint: 3 })
    for (let n = 1; n <= 5; n++) log.add({ id: `e${n}`, endpointId: 'a', createdAt: String(n), status: 'pending', envelope: envelope() })
    log.add({ id: 'b1', endpointId: 'b', createdAt: '1', status: 'filtered', envelope: envelope() })
    expect(log.recent('a', 50).map((entry) => entry.id)).toEqual(['e5', 'e4', 'e3'])
    expect(log.recent('a', 2).map((entry) => entry.id)).toEqual(['e5', 'e4'])
    expect(log.recent('b', 50).map((entry) => entry.status)).toEqual(['filtered'])
    expect(log.size).toBe(4)
  })

  it('updates a delivery\'s status in place', () => {
    const log = new DeliveryLog()
    log.add({ id: 'e1', endpointId: 'a', createdAt: '1', status: 'pending', envelope: envelope() })
    log.setStatus('e1', 'consumed')
    log.setStatus('gone', 'consumed')
    expect(log.recent('a', 1)[0].status).toBe('consumed')
  })

  it('evicts the oldest deliveries of any endpoint once the byte budget is spent, never the one just added', () => {
    // Each entry counts two bytes per character plus 512 bytes, so two of these fit and a third doesn't.
    const log = new DeliveryLog({ maxBytes: 10_000 })
    log.add({ id: 'a1', endpointId: 'a', createdAt: '1', status: 'pending', envelope: envelope('x'.repeat(2_000)) })
    log.add({ id: 'b1', endpointId: 'b', createdAt: '2', status: 'pending', envelope: envelope('x'.repeat(2_000)) })
    log.add({ id: 'c1', endpointId: 'c', createdAt: '3', status: 'pending', envelope: envelope('x'.repeat(2_000)) })
    expect(log.recent('a', 50)).toEqual([])
    expect(log.recent('b', 50)).toHaveLength(1)
    log.add({ id: 'huge', endpointId: 'd', createdAt: '4', status: 'pending', envelope: envelope('x'.repeat(10_000)) })
    expect(log.recent('d', 50).map((entry) => entry.id)).toEqual(['huge'])
    expect(log.size).toBe(1)
  })
})
