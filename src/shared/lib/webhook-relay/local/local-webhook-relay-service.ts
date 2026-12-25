/**
 * The webhook relay for a host that receives webhooks itself.
 *
 * The operator gives the host a public URL that reaches its webhook listener
 * (a reverse proxy, a load balancer, a tunnel). Endpoints are minted at
 * `<public URL>/hooks/<id>`, kept in the app database, and checked on every
 * delivery exactly as the platform proxy checks its own (handshake replies,
 * HMAC profiles, Teams tokens, CEL filters: see ingest.ts). Where the platform
 * stores a delivery for the host to claim, this relay hands it straight to
 * the consumer that owns the endpoint, through the same delivery the platform
 * relay uses (consumer-delivery.ts): per-event results, retries with backoff,
 * and draining when a consumer lets go.
 *
 * Deliveries live in this process's memory: one with no consumer to take it
 * yet waits here (bounded, and for a day at most), and a restart loses what
 * hadn't been delivered. When nothing can take a delivery, the sender is
 * answered 503 and retries, as it would after any transient failure.
 */

import { randomUUID } from 'node:crypto'
import { background } from '@shared/lib/background'
import { PassTask, taskManager } from '@shared/lib/background-work'
import { captureException } from '@shared/lib/error-reporting'
import {
  webhookEndpointSchema,
  type WebhookEndpointEvent,
  type WebhookFilterTestResult,
} from '@shared/lib/services/webhook-endpoint-schema'
import { RelayDelivery } from '../consumer-delivery'
import { WebhookEndpointError, WebhookRelayUnavailableError } from '../errors'
import type {
  RelayConsumer,
  RelayConsumerHandle,
  RelayEndpoint,
  RelayEndpointChanges,
  RelayEndpointEvents,
  RelayEndpointSpec,
  RelayEvent,
  RelayScope,
  WebhookRelayService,
  WebhookRelaySnapshot,
} from '../types'
import type { LocalWebhookRelayConfig } from './config'
import { deliveryBytes, DeliveryLog, type DeliveryLogOptions, type LoggedDelivery } from './delivery-log'
import { LOCAL_ENDPOINT_ID, MAX_ENDPOINT_NAME_LENGTH, type LocalWebhookEndpoint, type StoredVerificationProfile } from './endpoint-schema'
import { disableLocalEndpoint, type LocalEndpointStore } from './endpoint-store'
import { evaluateFilter, filterContextFromEnvelope, validateFilterExpression } from './filter'
import { CUSTOM_WEBHOOK_TRIGGER_TYPE, handleIngest, jsonMessage, type IngestDelivery } from './ingest'
import type { WebhookInbound } from './inbound'
import type { WebhookListener } from './listener'
import type { TeamsSigningKeys } from './microsoft-teams'
import { PROBE_PATH, PROBE_SERVICE, probePublicUrl, type UrlProbes } from './probe'
import { validateVerificationProfile } from './verification'
import type { WebhookRelayUrlTestResult } from '../settings-schema'

export interface LocalWebhookRelayDeps {
  store: LocalEndpointStore
  /** How the relay's routes are served: a port of its own, or the deployment's own address. */
  inbound: WebhookInbound
  teamsKeys: TeamsSigningKeys
  /** The one-time codes that prove a public URL reaches this listener. */
  probes: UrlProbes
  /** Counts a delivery against its endpoint's rate limit; false when it is over. */
  admit(endpointId: string): Promise<boolean>
  /** Runs fn, and what it schedules, outside any request/attribution scope. */
  detach<T>(fn: () => T): T
  now?(): number
}

export interface LocalWebhookRelayOptions {
  /** Events for a consumer wait here while this many are in its queue. */
  maxConsumerBacklog?: number
  /** Events waiting for a consumer, in all; past this, senders are told to retry. */
  maxPending?: number
  maxQueuedBytes?: number
  /** How long an event waits for a consumer before it is dropped. */
  pendingTtlMs?: number
  /** Active endpoints at once, as on the platform. */
  maxActiveEndpoints?: number
  retryDelaysMs?: readonly number[]
  acceptConcurrency?: number
  /** Waits between attempts to open the listener after it failed to. */
  listenRetryDelaysMs?: readonly number[]
  deliveryLog?: DeliveryLogOptions
}

interface PendingEvent {
  scope: RelayScope
  event: RelayEvent
  receivedAt: number
}

// As on the platform's inspection routes.
const DEFAULT_EVENT_LIMIT = 20
const MAX_EVENT_LIMIT = 50
const MAX_EVENT_BODY_PREVIEW = 2048
const BATCH_SIZE = 50

function clampLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_EVENT_LIMIT
  return Math.min(Math.max(Math.trunc(value), 1), MAX_EVENT_LIMIT)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class LocalWebhookRelayService implements WebhookRelayService {
  readonly kind = 'local' as const
  readonly receivesComposioTriggers = false
  readonly id = 'webhook-relay'
  readonly phase = 'eager' as const
  readonly critical = true

  private readonly delivery: RelayDelivery
  private readonly log: DeliveryLog
  private readonly maxConsumerBacklog: number
  private readonly maxPending: number
  private readonly pendingTtlMs: number
  private readonly maxActiveEndpoints: number
  private readonly listenRetryDelaysMs: readonly number[]
  private readonly now: () => number
  /** The public URL's own path, which a proxy may or may not strip before forwarding. */
  private readonly basePath: string

  private readonly listeners = new Set<(snapshot: WebhookRelaySnapshot) => void>()
  /** Events waiting for a consumer to own their endpoint, or for room in its queue; oldest first per endpoint. */
  private readonly pending = new Map<string, PendingEvent[]>()
  private pendingCount = 0
  // Reserve once, from admission through handoff and retries until settlement or expiry.
  private readonly reservations = new Map<string, number>()
  private readonly maxQueuedBytes: number
  private queuedBytes = 0
  /** Endpoint ids a consumer registered that this relay was checked to know, so each is reported once. */
  private readonly audited = new Set<string>()

  private started = false
  private listener: WebhookListener | null = null
  private listening: Promise<void> | null = null
  private listenAttempts = 0
  private listenRetryScheduled = false
  private lastError: string | null = null
  private lastClaimAt: string | null = null
  private lastEmitted = ''

  private readonly listenRetryTask = new PassTask('webhook-relay.listen-retry', async () => {
    this.listenRetryScheduled = false
    await this.listen()
  })
  readonly tasks

  constructor(
    private readonly config: LocalWebhookRelayConfig,
    private readonly deps: LocalWebhookRelayDeps,
    options: LocalWebhookRelayOptions = {},
  ) {
    this.maxConsumerBacklog = options.maxConsumerBacklog ?? 200
    this.maxPending = options.maxPending ?? 2000
    this.maxQueuedBytes = options.maxQueuedBytes ?? 32 * 1024 * 1024
    this.pendingTtlMs = options.pendingTtlMs ?? 24 * 60 * 60_000
    this.maxActiveEndpoints = options.maxActiveEndpoints ?? 100
    this.listenRetryDelaysMs = options.listenRetryDelaysMs ?? [5_000, 30_000, 2 * 60_000, 10 * 60_000]
    this.now = deps.now ?? Date.now
    this.basePath = config.publicUrl.replace(/^https?:\/\/[^/]+/i, '')
    this.log = new DeliveryLog(options.deliveryLog)
    this.delivery = new RelayDelivery(
      {
        running: () => this.started,
        registrationsChanged: () => {
          this.wake()
          this.audit()
          this.emit()
        },
        settled: (events) => {
          for (const { event } of events) {
            this.release(event.id)
            this.log.setStatus(event.id, 'consumed')
          }
        },
        roomFreed: () => this.wake(),
        detach: (fn) => this.deps.detach(fn),
      },
      {
        maxBacklog: this.maxConsumerBacklog,
        batchSize: BATCH_SIZE,
        retryDelaysMs: options.retryDelaysMs ?? [5_000, 30_000, 2 * 60_000, 10 * 60_000],
        acceptConcurrency: options.acceptConcurrency ?? 4,
      },
    )
    this.tasks = [this.listenRetryTask, this.delivery.retryTask]
  }

  // ==========================================================================
  // Status
  // ==========================================================================

  snapshot(): WebhookRelaySnapshot {
    if (!this.started) {
      return { available: false, unavailableReason: 'stopped', transport: 'idle', lastClaimAt: this.lastClaimAt, lastError: null }
    }
    if (!this.listener) {
      return { available: false, unavailableReason: 'listener_unavailable', transport: 'idle', lastClaimAt: this.lastClaimAt, lastError: this.lastError }
    }
    return { available: true, unavailableReason: null, transport: 'direct', lastClaimAt: this.lastClaimAt, lastError: null }
  }

  onChange(listener: (snapshot: WebhookRelaySnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    const snapshot = this.snapshot()
    const key = [snapshot.available, snapshot.unavailableReason, snapshot.transport, snapshot.lastError].join('|')
    if (key === this.lastEmitted) return
    this.lastEmitted = key
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        captureException(error, { tags: { area: 'webhook-relay', op: 'status-listener' } })
      }
    }
  }

  /** Where the listener is accepting connections, or null while it isn't. */
  listenerAddress(): { host: string; port: number } | null {
    return this.listener ? { host: this.listener.host, port: this.listener.port } : null
  }

  /** The public URL endpoints are minted under. */
  get publicUrl(): string {
    return this.config.publicUrl
  }

  /** Whether the routes are served on a port of the relay's own or on the deployment's own address. */
  get inboundMode(): WebhookInbound['mode'] {
    return this.deps.inbound.mode
  }

  /** Whether the public URL reaches this listener, by fetching it from here. */
  async testPublicUrl(fetchImpl?: typeof fetch): Promise<WebhookRelayUrlTestResult> {
    if (!this.listener) {
      return { ok: false, url: `${this.config.publicUrl}/hooks/${PROBE_PATH}`, reason: 'listener_down', detail: this.lastError ?? 'The listener is not running.' }
    }
    return probePublicUrl(this.config.publicUrl, this.deps.probes, fetchImpl)
  }

  /** Where this relay receives an endpoint's webhooks. */
  endpointUrl(endpointId: string): string {
    return `${this.config.publicUrl}/hooks/${endpointId}`
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.delivery.resume()
    this.wake()
    await this.listen()
  }

  async stop(): Promise<void> {
    if (!this.started) return
    this.started = false
    this.delivery.suspend()
    if (this.listenRetryScheduled) {
      this.listenRetryScheduled = false
      background(taskManager().cancel(this.listenRetryTask.type), { name: 'webhook-relay.cancel-listen-retry' })
    }
    await this.listening
    const listener = this.listener
    this.listener = null
    this.emit()
    await listener?.close()
  }

  /** The relay doesn't depend on platform auth. */
  onAuthChanged(): void {}

  /** Opens the listener, and schedules another attempt if it can't. Never throws: the relay is critical to boot. */
  private listen(): Promise<void> {
    if (this.listening) return this.listening
    this.listening = this.openListener().finally(() => {
      this.listening = null
    })
    return this.listening
  }

  private async openListener(): Promise<void> {
    if (!this.started || this.listener) return
    const { host, port } = this.config
    try {
      const listener = await this.deps.inbound.listen({ host, port, handle: (request) => this.handleRequest(request) })
      if (!this.started) {
        await listener.close()
        return
      }
      this.listener = listener
      this.listenAttempts = 0
      this.lastError = null
      console.log(this.deps.inbound.mode === 'port'
        ? `[WebhookRelay] Listening for webhooks on ${listener.host}:${listener.port} (public URL ${this.config.publicUrl})`
        : `[WebhookRelay] Receiving webhooks at ${this.config.publicUrl}/hooks/`)
    } catch (error) {
      this.lastError = errorMessage(error)
      const delay = this.listenRetryDelaysMs[Math.min(this.listenAttempts, this.listenRetryDelaysMs.length - 1)]
      this.listenAttempts++
      console.warn(`[WebhookRelay] Can't listen for webhooks on ${host}:${port}; trying again in ${delay}ms: ${this.lastError}`)
      if (this.listenAttempts === 1) captureException(error, { level: 'warning', tags: { area: 'webhook-relay', op: 'listen' } })
      this.listenRetryScheduled = true
      background(taskManager().at(this.now() + delay, this.listenRetryTask.type, this.listenRetryTask.spec), { name: 'webhook-relay.schedule-listen-retry' })
    } finally {
      this.emit()
    }
  }

  // ==========================================================================
  // HTTP
  // ==========================================================================

  /**
   * Answers one request to the listener: `/healthz`, or a delivery to
   * `/hooks/<id>`, with or without the public URL's own path in front (a
   * proxy may forward either).
   */
  async handleRequest(request: Request): Promise<Response> {
    let pathname: string
    try {
      pathname = new URL(request.url).pathname
    } catch {
      return jsonMessage('Not found', 404)
    }
    if (pathname === '/healthz' && (request.method === 'GET' || request.method === 'HEAD')) {
      return Response.json({ ok: true, service: 'gamut-webhook-relay' })
    }
    const prefix = [`${this.basePath}/hooks/`, '/hooks/'].find((candidate) => pathname.startsWith(candidate))
    if (!prefix) return jsonMessage('Not found', 404)
    if (pathname.slice(prefix.length) === PROBE_PATH && request.method === 'GET') return this.answerProbe(request)

    const { response } = await handleIngest(request, pathname.slice(prefix.length), {
      lookupEndpoint: (id) => this.deps.store.get(id),
      admit: async (id) => {
        try {
          return await this.deps.admit(id)
        } catch (error) {
          // Best-effort abuse protection, never an availability gate.
          console.warn(`[WebhookRelay] Rate limit check failed; admitting: ${errorMessage(error)}`)
          return true
        }
      },
      keep: (delivery) => this.keep(delivery),
      publicUrl: (id, search) => `${this.endpointUrl(id)}${search}`,
      teamsKeys: this.deps.teamsKeys,
      nowSecs: () => this.now() / 1000,
      // One line per delivery that reached an endpoint, never its body or secret.
      log: (fields) => console.log(`[WebhookRelay] ${JSON.stringify(fields)}`),
    })
    return response
  }

  /** Says whether this host issued the probe's code (probe.ts). Never an error: the answer is the point. */
  private async answerProbe(request: Request): Promise<Response> {
    let nonce = ''
    try {
      nonce = new URL(request.url).searchParams.get('nonce') ?? ''
    } catch {
      // Unrecognized, below.
    }
    const recognized = await this.deps.probes.recognize(nonce).catch(() => false)
    return Response.json({ ok: true, service: PROBE_SERVICE, probe: recognized ? 'recognized' : 'unknown' }, {
      headers: { 'cache-control': 'no-store' },
    })
  }

  // ==========================================================================
  // Delivery
  // ==========================================================================

  /** Logs a delivery and hands it on: to its consumer now, or to wait for one. False when it can't wait either. */
  private keep({ endpoint, envelope, filtered }: IngestDelivery): boolean {
    const event: RelayEvent = {
      id: `whe_${randomUUID()}`,
      endpointId: endpoint.id,
      type: CUSTOM_WEBHOOK_TRIGGER_TYPE,
      payload: envelope,
      createdAt: new Date(this.now()).toISOString(),
    }
    const logged = { id: event.id, endpointId: endpoint.id, createdAt: event.createdAt, envelope }
    if (filtered) {
      this.log.add({ ...logged, status: 'filtered' })
      return true
    }
    this.dropExpired()
    const waiting = this.pending.get(endpoint.id)
    const owner = this.delivery.owner(endpoint.scope, endpoint.id)
    // Behind whatever already waits for this endpoint, so it keeps its order.
    const direct = !waiting && owner && this.delivery.hasRoom(owner)
    if (!direct && (this.pendingCount >= this.maxPending || (waiting?.length ?? 0) >= this.maxConsumerBacklog)) return false
    const bytes = deliveryBytes(envelope)
    if (this.queuedBytes + bytes > this.maxQueuedBytes) return false
    this.reservations.set(event.id, bytes)
    this.queuedBytes += bytes
    if (direct) {
      this.log.add({ ...logged, status: 'claimed' })
      this.handOver(endpoint.scope, [event])
      return true
    }
    this.log.add({ ...logged, status: 'pending' })
    this.pending.set(endpoint.id, [...(waiting ?? []), { scope: endpoint.scope, event, receivedAt: this.now() }])
    this.pendingCount++
    this.wake()
    return true
  }

  private handOver(scope: RelayScope, events: readonly RelayEvent[]): void {
    this.delivery.enqueue(scope, events, (endpointId) => this.delivery.owner(scope, endpointId))
    this.lastClaimAt = new Date(this.now()).toISOString()
  }

  /** Hands waiting events to the consumers that own their endpoints now, as far as their queues have room. */
  wake(): void {
    if (!this.started) return
    this.dropExpired()
    for (const [endpointId, waiting] of this.pending) {
      const { scope } = waiting[0]
      const owner = this.delivery.owner(scope, endpointId)
      if (!owner) continue
      const taken = waiting.splice(0, Math.max(0, this.maxConsumerBacklog - owner.queue.length))
      this.pendingCount -= taken.length
      for (const pending of taken) this.log.setStatus(pending.event.id, 'claimed')
      if (taken.length > 0) this.handOver(scope, taken.map((pending) => pending.event))
      if (waiting.length === 0) this.pending.delete(endpointId)
      // Its queue is full: marked, so its drain wakes this again.
      else this.delivery.hasRoom(owner)
    }
  }

  private release(id: string): void {
    const bytes = this.reservations.get(id)
    if (bytes === undefined) throw new Error('Missing webhook delivery reservation')
    this.reservations.delete(id)
    this.queuedBytes -= bytes
  }

  private dropExpired(): void {
    const cutoff = this.now() - this.pendingTtlMs
    for (const [endpointId, waiting] of this.pending) {
      const kept = waiting.filter((pending) => {
        if (pending.receivedAt > cutoff) return true
        this.release(pending.event.id)
        return false
      })
      const dropped = waiting.length - kept.length
      if (dropped === 0) continue
      console.warn(`[WebhookRelay] Dropping ${dropped} event(s) for ${endpointId}: no consumer took them within ${this.pendingTtlMs}ms`)
      this.pendingCount -= dropped
      if (kept.length > 0) this.pending.set(endpointId, kept)
      else this.pending.delete(endpointId)
    }
  }

  /**
   * Reports, once each, endpoints a consumer registered that this relay never
   * minted (another relay's, or a Composio trigger's): nothing will arrive for them.
   */
  private audit(): void {
    const unaudited = new Set<string>()
    for (const state of this.delivery.registered()) {
      for (const endpointId of state.endpointIds) if (!this.audited.has(endpointId)) unaudited.add(endpointId)
    }
    if (unaudited.size === 0) return
    for (const endpointId of unaudited) this.audited.add(endpointId)
    background((async () => {
      for (const endpointId of unaudited) {
        const known = LOCAL_ENDPOINT_ID.test(endpointId) ? await this.deps.store.get(endpointId).catch(() => null) : null
        if (!known) {
          console.warn(`[WebhookRelay] Endpoint ${endpointId} was not minted by this host's relay, so no webhooks will arrive for it here` +
            (endpointId.startsWith('ti_') ? ' (Composio trigger events reach only the platform relay)' : ''))
        }
      }
    })(), { name: 'webhook-relay.audit-registrations' })
  }

  register(consumer: RelayConsumer): RelayConsumerHandle {
    return this.delivery.register(consumer)
  }

  // ==========================================================================
  // Endpoints
  // ==========================================================================

  // As the platform relay: nothing mints a URL whose webhooks would go unreceived.
  private requireAvailable(): void {
    const { unavailableReason } = this.snapshot()
    if (unavailableReason) throw new WebhookRelayUnavailableError(unavailableReason)
  }

  private toWire(endpoint: LocalWebhookEndpoint): RelayEndpoint {
    const verification = endpoint.verification
      ? {
          ...Object.fromEntries(Object.entries(endpoint.verification).filter(([key]) => key !== 'secret')),
          has_secret: 'secret' in endpoint.verification && endpoint.verification.secret.length > 0,
        }
      : null
    return webhookEndpointSchema.parse({
      id: endpoint.id,
      url: this.endpointUrl(endpoint.id),
      name: endpoint.name,
      status: endpoint.status,
      verification,
      filter_exp: endpoint.filterExp,
      created_at: endpoint.createdAt,
    })
  }

  private validName(value: string): string {
    const name = value.trim()
    if (!name) throw new WebhookEndpointError('name is required', 400)
    if (name.length > MAX_ENDPOINT_NAME_LENGTH) throw new WebhookEndpointError(`name exceeds ${MAX_ENDPOINT_NAME_LENGTH} characters`, 400)
    return name
  }

  private validVerification(value: unknown): StoredVerificationProfile {
    const validated = validateVerificationProfile(value)
    if (!validated.ok) throw new WebhookEndpointError(`Invalid verification profile: ${validated.error}`, 400)
    return validated.profile
  }

  private validFilter(value: unknown): string {
    const validated = validateFilterExpression(value)
    if (!validated.ok) throw new WebhookEndpointError(`Invalid filter expression: ${validated.error}`, 400)
    return validated.expression
  }

  private async existing(endpointId: string): Promise<LocalWebhookEndpoint> {
    const endpoint = LOCAL_ENDPOINT_ID.test(endpointId) ? await this.deps.store.get(endpointId) : null
    if (!endpoint) throw new WebhookEndpointError('Webhook endpoint not found', 404)
    return endpoint
  }

  async createEndpoint(scope: RelayScope, spec: RelayEndpointSpec): Promise<RelayEndpoint> {
    this.requireAvailable()
    const name = this.validName(spec.name)
    const verification = spec.verification ? this.validVerification(spec.verification) : null
    const filterExp = spec.filterExp ? this.validFilter(spec.filterExp) : null
    if ((await this.deps.store.countActive()) >= this.maxActiveEndpoints) {
      throw new WebhookEndpointError(`Active webhook endpoint limit reached (${this.maxActiveEndpoints}); disable unused endpoints first`, 409)
    }
    const endpoint: LocalWebhookEndpoint = {
      id: `whep_${randomUUID()}`,
      scope,
      name,
      status: 'active',
      verification,
      filterExp,
      createdAt: new Date(this.now()).toISOString(),
      disabledAt: null,
    }
    if (!(await this.deps.store.create(endpoint))) throw new WebhookEndpointError('Failed to create webhook endpoint', 500)
    console.log(`[WebhookRelay] Minted endpoint ${endpoint.id} for scope ${scope}`)
    return this.toWire(endpoint)
  }

  async updateEndpoint(_scope: RelayScope, endpointId: string, changes: RelayEndpointChanges): Promise<RelayEndpoint> {
    this.requireAvailable()
    // Validated before the write, which may run more than once.
    const name = changes.name !== undefined ? this.validName(changes.name) : undefined
    const verification = changes.verification === undefined ? undefined
      : changes.verification === null ? null : this.validVerification(changes.verification)
    const filterExp = changes.filterExp === undefined ? undefined
      : changes.filterExp === null ? null : this.validFilter(changes.filterExp)
    if (name === undefined && verification === undefined && filterExp === undefined) {
      throw new WebhookEndpointError('No updatable fields provided (name, verification, filter_exp)', 400)
    }
    await this.existing(endpointId)
    const updated = await this.deps.store.update(endpointId, (current) => ({
      ...current,
      ...(name !== undefined ? { name } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(filterExp !== undefined ? { filterExp } : {}),
    }))
    if (!updated) throw new WebhookEndpointError('Webhook endpoint not found', 404)
    return this.toWire(updated)
  }

  // Endpoints live in this host's database, so one can be taken down whether
  // or not the listener is up.
  async disableEndpoint(_scope: RelayScope, endpointId: string): Promise<void> {
    const updated = LOCAL_ENDPOINT_ID.test(endpointId) &&
      await disableLocalEndpoint(this.deps.store, endpointId, new Date(this.now()).toISOString())
    if (!updated) throw new WebhookEndpointError('Webhook endpoint not found', 404)
    console.log(`[WebhookRelay] Disabled endpoint ${endpointId}`)
  }

  async listEndpointEvents(_scope: RelayScope, endpointId: string, limit?: number): Promise<RelayEndpointEvents> {
    this.requireAvailable()
    const endpoint = await this.existing(endpointId)
    return {
      filterExp: endpoint.filterExp,
      events: this.log.recent(endpointId, clampLimit(limit)).map(eventToWire),
    }
  }

  async testEndpointFilter(_scope: RelayScope, endpointId: string, filterExp: string, limit?: number): Promise<WebhookFilterTestResult> {
    this.requireAvailable()
    await this.existing(endpointId)
    const expression = this.validFilter(filterExp)
    const entries = this.log.recent(endpointId, clampLimit(limit))
    const summary = { passed: 0, filtered: 0, error: 0, skipped: 0 }
    const results = entries.map((entry) => {
      const context = filterContextFromEnvelope(entry.envelope)
      if (!context) {
        summary.skipped += 1
        return { event_id: entry.id, created_at: entry.createdAt, stored_status: entry.status, outcome: 'skipped' }
      }
      const evaluation = evaluateFilter(expression, context)
      summary[evaluation.outcome] += 1
      return {
        event_id: entry.id,
        created_at: entry.createdAt,
        stored_status: entry.status,
        outcome: evaluation.outcome,
        ...(evaluation.outcome === 'error' ? { error: evaluation.error } : {}),
      }
    })
    return { filter_exp: expression, evaluated: entries.length, summary, results }
  }
}

/** A logged delivery as the inspection route shows it: a capped preview, never the whole body. */
function eventToWire(entry: LoggedDelivery): WebhookEndpointEvent {
  const { envelope } = entry
  const body = typeof envelope.body === 'string' ? envelope.body : null
  return {
    id: entry.id,
    created_at: entry.createdAt,
    status: entry.status,
    kind: envelope.kind,
    verified: envelope.verified === true,
    filter: envelope.filter ?? null,
    method: envelope.method ?? null,
    content_type: envelope.content_type ?? null,
    headers: envelope.headers ?? null,
    query: envelope.query ?? null,
    body: body === null ? null : body.slice(0, MAX_EVENT_BODY_PREVIEW),
    body_truncated: body !== null && body.length > MAX_EVENT_BODY_PREVIEW,
    body_encoding: envelope.body_encoding ?? null,
  }
}
