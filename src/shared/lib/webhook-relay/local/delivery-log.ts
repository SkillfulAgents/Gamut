/**
 * The local relay's record of recent deliveries, newest first per endpoint,
 * filtered ones included: what `inspect_webhook_events` lists and what a
 * filter is dry-run against. The platform keeps these rows in its database;
 * this relay keeps them in memory, bounded per endpoint and in total bytes,
 * so a restart starts the record over.
 */

import type { WebhookEnvelope } from '@shared/lib/services/webhook-endpoint-schema'

/**
 * As the platform names a delivery's state:
 * - pending: waiting for a consumer to own its endpoint, or for room in its queue
 * - claimed: handed to its consumer, not settled yet
 * - consumed: its consumer settled it
 * - filtered: withheld by the endpoint's filter, never delivered
 */
export type DeliveryStatus = 'pending' | 'claimed' | 'consumed' | 'filtered'

export interface LoggedDelivery {
  readonly id: string
  readonly endpointId: string
  readonly createdAt: string
  status: DeliveryStatus
  readonly envelope: WebhookEnvelope
  readonly bytes: number
}

export interface DeliveryLogOptions {
  /** Kept per endpoint; the inspection routes list at most 50. */
  perEndpoint?: number
  /** Kept in all, counted by body and header size; the oldest go first. */
  maxBytes?: number
}

const ENTRY_OVERHEAD_BYTES = 512

export function deliveryBytes(envelope: WebhookEnvelope): number {
  let units = (envelope.body?.length ?? 0) + (envelope.url?.length ?? 0) + (envelope.content_type?.length ?? 0)
  for (const fields of [envelope.headers, envelope.query]) {
    for (const [key, value] of Object.entries(fields ?? {})) units += key.length + value.length
  }
  return ENTRY_OVERHEAD_BYTES + 2 * units
}

export class DeliveryLog {
  private readonly perEndpoint: number
  private readonly maxBytes: number
  /** Every entry, oldest first: the order they are evicted in. */
  private readonly entries = new Map<string, LoggedDelivery>()
  private readonly byEndpoint = new Map<string, LoggedDelivery[]>()
  private bytes = 0

  constructor(options: DeliveryLogOptions = {}) {
    this.perEndpoint = options.perEndpoint ?? 50
    this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024
  }

  add(entry: Omit<LoggedDelivery, 'bytes'>): void {
    const logged: LoggedDelivery = { ...entry, bytes: deliveryBytes(entry.envelope) }
    this.entries.set(logged.id, logged)
    const list = this.byEndpoint.get(logged.endpointId) ?? []
    list.push(logged)
    this.byEndpoint.set(logged.endpointId, list)
    this.bytes += logged.bytes
    while (list.length > this.perEndpoint) this.evict(list[0])
    for (const oldest of this.entries.values()) {
      if (this.bytes <= this.maxBytes || oldest === logged) break
      this.evict(oldest)
    }
  }

  setStatus(id: string, status: DeliveryStatus): void {
    const entry = this.entries.get(id)
    if (entry) entry.status = status
  }

  /** Newest first. */
  recent(endpointId: string, limit: number): LoggedDelivery[] {
    return [...(this.byEndpoint.get(endpointId) ?? [])].reverse().slice(0, limit)
  }

  get size(): number {
    return this.entries.size
  }

  private evict(entry: LoggedDelivery): void {
    if (!this.entries.delete(entry.id)) return
    this.bytes -= entry.bytes
    const list = this.byEndpoint.get(entry.endpointId)
    if (!list) return
    const index = list.indexOf(entry)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) this.byEndpoint.delete(entry.endpointId)
  }
}
