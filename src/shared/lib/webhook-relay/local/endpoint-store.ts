/**
 * Where the local relay keeps its endpoints: one app record each, so every
 * process of the deployment reads the same registry, and an endpoint (with
 * its URL) survives restarts. Read fresh on every delivery: nothing is cached.
 */

import {
  compareAndSetRecord,
  insertRecordIfAbsent,
  listStoredRecords,
  parseRecordValue,
  readRecord,
  serializeRecordValue,
} from '@shared/lib/app-records/records'
import { LOCAL_WEBHOOK_ENDPOINT_KEY_PREFIX, localWebhookEndpointKey } from '@shared/lib/app-records/record-schemas'
import { captureException } from '@shared/lib/error-reporting'
import { localWebhookEndpointSchema, type LocalWebhookEndpoint } from './endpoint-schema'

export interface LocalEndpointStore {
  get(id: string): Promise<LocalWebhookEndpoint | null>
  /** Inserts a new endpoint; false if one with its id already exists. */
  create(endpoint: LocalWebhookEndpoint): Promise<boolean>
  /**
   * Applies `change` to the stored endpoint as a compare-and-set, again on the
   * newer value if another writer got in between, so `change` must be pure.
   * Null when there is no such endpoint.
   */
  update(id: string, change: (current: LocalWebhookEndpoint) => LocalWebhookEndpoint): Promise<LocalWebhookEndpoint | null>
  countActive(): Promise<number>
}

const MAX_UPDATE_ATTEMPTS = 16

export function appRecordEndpointStore(): LocalEndpointStore {
  return {
    async get(id) {
      return (await readRecord(localWebhookEndpointKey(id), localWebhookEndpointSchema))?.value ?? null
    },
    async create(endpoint) {
      const key = localWebhookEndpointKey(endpoint.id)
      return insertRecordIfAbsent(key, serializeRecordValue(key, endpoint, localWebhookEndpointSchema))
    },
    async update(id, change) {
      const key = localWebhookEndpointKey(id)
      for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
        const current = await readRecord(key, localWebhookEndpointSchema)
        if (!current) return null
        const next = change(current.value)
        if (await compareAndSetRecord(key, current.revision, serializeRecordValue(key, next, localWebhookEndpointSchema))) return next
      }
      throw new Error(`Webhook endpoint ${id} kept changing while it was being updated`)
    },
    async countActive() {
      let active = 0
      for (const stored of await listStoredRecords(LOCAL_WEBHOOK_ENDPOINT_KEY_PREFIX)) {
        try {
          if (parseRecordValue(stored.key, stored.value, localWebhookEndpointSchema).status === 'active') active++
        } catch (error) {
          // Counted, so a record nobody can read still takes its place in the limit.
          active++
          captureException(error, { level: 'warning', tags: { area: 'webhook-relay', op: 'count-endpoints' } })
        }
      }
      return active
    },
  }
}
