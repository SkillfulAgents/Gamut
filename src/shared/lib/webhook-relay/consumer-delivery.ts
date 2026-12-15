/**
 * The consumer side every relay shares: registrations, which consumer owns
 * which endpoint in which scope, and delivery of events to their owner.
 *
 * A relay decides how events reach the host (claimed from the platform,
 * posted to this host's own listener) and hands each one to the consumer that
 * owns its endpoint. From there delivery is the same everywhere: events wait
 * in their consumer's queue and are offered oldest first, a few consumers at
 * a time; whatever the consumer settles (anything but `retry`) is reported to
 * the relay; a retried event waits out its own backoff so the rest keep
 * flowing. A consumer that lets go stops getting new events, but what was
 * already handed to it is still delivered, and its registration ends after.
 */

import pLimit from 'p-limit'
import { background } from '@shared/lib/background'
import { Task, taskManager, type TaskResult, type TaskSpec } from '@shared/lib/background-work'
import { captureException } from '@shared/lib/error-reporting'
import { relayConsumerRetryPayloadSchema, type RelayConsumerRetryPayload } from './consumer-delivery-schema'
import type {
  RelayAcceptResult,
  RelayConsumer,
  RelayConsumerHandle,
  RelayEvent,
  RelayScope,
} from './types'

export interface QueuedRelayEvent {
  event: RelayEvent
  /** The scope the event was received under, which is the one that settles it. */
  scope: RelayScope
  /** Times the consumer answered `retry`, and when it may be offered again. */
  attempt: number
  retryAt: number
}

/** One consumer's registration, as delivery tracks it. Relays read it; only RelayDelivery changes it. */
export interface RelayConsumerState {
  readonly id: string
  scope: RelayScope
  endpointIds: Set<string>
  accept: RelayConsumer['accept']
  queue: QueuedRelayEvent[]
  queuedIds: Set<string>
  offering: boolean
  /** This registration's own, since a consumer can register again under its id while it drains. */
  readonly retryKey: string
  /** A wakeup is scheduled for when the earliest waiting retry is due. */
  retryScheduled: boolean
  /** Events for it were held back because its queue was full. */
  heldBack: boolean
  /** Disposed, but still delivering events handed to it before that. */
  draining: boolean
  /** Work in flight that may still hand it events (a platform claim), which keeps a draining consumer open. */
  holds: number
  disposed: boolean
}

export interface RelayDeliveryHooks {
  /** Whether delivery runs: false before the relay starts and after it stops. */
  running(): boolean
  /** A consumer registered, changed its scope or endpoints, or let go. */
  registrationsChanged(change: 'registered' | 'updated' | 'disposed'): void
  /**
   * Events a consumer settled, with the scope each was received under.
   * Reported even when the consumer let go meanwhile: its work is done.
   */
  settled(events: ReadonlyArray<{ scope: RelayScope; event: RelayEvent; result: RelayAcceptResult }>): void
  /** A consumer that had events held back for a full queue has room again. */
  roomFreed(): void
  /** Runs fn, and what it schedules, outside any request/attribution scope. */
  detach<T>(fn: () => T): T
}

export interface RelayDeliveryOptions {
  /** Events for a consumer are held back while this many wait in its queue. */
  maxBacklog: number
  /** Offered to a consumer at once. */
  batchSize: number
  retryDelaysMs: readonly number[]
  /** Consumers offered events at once. */
  acceptConcurrency: number
  /** Endpoint ids this relay can receive for; others are left out of a registration, with a warning. */
  acceptsEndpointId?(endpointId: string): boolean
}

/** Wakes delivery to one consumer when its earliest waiting retry is due. */
class RelayConsumerRetryTask extends Task<RelayConsumerRetryPayload> {
  readonly type = 'webhook-relay.consumer-retry'
  readonly payloadSchema = relayConsumerRetryPayloadSchema

  constructor(private readonly due: (consumerKey: string) => void) {
    super()
  }

  async execute({ consumerKey }: RelayConsumerRetryPayload): Promise<TaskResult<RelayConsumerRetryPayload>> {
    this.due(consumerKey)
    return { kind: 'done' }
  }
}

export class RelayDelivery {
  private readonly consumers = new Map<string, RelayConsumerState>()
  private readonly drainingConsumers = new Set<RelayConsumerState>()
  private readonly owners = new Map<string, RelayConsumerState>()
  private readonly limit: ReturnType<typeof pLimit>
  private registrations = 0
  /** Schedules each consumer's retry wakeup; the relay lists it among its service tasks. */
  readonly retryTask = new RelayConsumerRetryTask((consumerKey) => this.retryDue(consumerKey))

  constructor(
    private readonly hooks: RelayDeliveryHooks,
    private readonly options: RelayDeliveryOptions,
  ) {
    this.limit = pLimit(options.acceptConcurrency)
  }

  // ==========================================================================
  // Registrations
  // ==========================================================================

  register(consumer: RelayConsumer): RelayConsumerHandle {
    if (this.consumers.has(consumer.id)) {
      throw new Error(`Webhook relay consumer ${consumer.id} is already registered`)
    }
    const state: RelayConsumerState = {
      id: consumer.id,
      scope: consumer.scope,
      endpointIds: this.validEndpointIds(consumer.id, consumer.endpointIds),
      accept: consumer.accept,
      queue: [],
      queuedIds: new Set(),
      offering: false,
      retryKey: `${consumer.id}#${++this.registrations}`,
      retryScheduled: false,
      heldBack: false,
      draining: false,
      holds: 0,
      disposed: false,
    }
    this.takeOwnership(state)
    this.consumers.set(state.id, state)
    this.hooks.registrationsChanged('registered')

    return {
      update: (changes) => {
        if (state.disposed || state.draining) return
        const previous = { scope: state.scope, endpointIds: state.endpointIds }
        this.releaseOwnership(state)
        state.scope = changes.scope ?? state.scope
        if (changes.endpointIds) state.endpointIds = this.validEndpointIds(state.id, changes.endpointIds)
        try {
          this.takeOwnership(state)
        } catch (error) {
          Object.assign(state, previous)
          this.takeOwnership(state)
          throw error
        }
        this.hooks.registrationsChanged('updated')
      },
      retryNow: () => {
        if (state.disposed) return
        for (const queued of state.queue) {
          queued.attempt = 0
          queued.retryAt = 0
        }
        this.pump(state)
      },
      dispose: () => {
        if (state.disposed || state.draining) return
        this.releaseOwnership(state)
        this.consumers.delete(state.id)
        // Nothing more is handed to it, but what it already has is delivered
        // first: those events exist nowhere else.
        state.draining = true
        this.drainingConsumers.add(state)
        this.finishIfDrained(state)
        this.hooks.registrationsChanged('disposed')
      },
    }
  }

  /** Registered consumers, not those that let go and are still delivering. */
  registered(): Iterable<RelayConsumerState> {
    return this.consumers.values()
  }

  /** The consumer that owns an endpoint within a scope, if one is registered. */
  owner(scope: RelayScope, endpointId: string): RelayConsumerState | undefined {
    return this.owners.get(this.ownerKey(scope, endpointId))
  }

  /** Whether any registered consumer owns this endpoint, in any scope. */
  isRegisteredEndpoint(endpointId: string): boolean {
    for (const state of this.consumers.values()) if (state.endpointIds.has(endpointId)) return true
    return false
  }

  /**
   * Whether a consumer can take more events now. When it can't, that is
   * remembered, and `roomFreed` fires once its queue drains below the limit.
   */
  hasRoom(state: RelayConsumerState): boolean {
    if (state.queue.length < this.options.maxBacklog) return true
    state.heldBack = true
    return false
  }

  /**
   * Keeps these consumers open while work that may still hand them events is
   * in flight, even if they let go meanwhile. Returns the release, which is
   * safe to call more than once.
   */
  hold(states: Iterable<RelayConsumerState>): () => void {
    const held = new Set(states)
    for (const state of held) state.holds++
    let released = false
    return () => {
      if (released) return
      released = true
      for (const state of held) {
        state.holds--
        this.finishIfDrained(state)
      }
    }
  }

  private validEndpointIds(consumerId: string, endpointIds: readonly string[]): Set<string> {
    const valid = new Set<string>()
    for (const id of endpointIds) {
      if (!this.options.acceptsEndpointId || this.options.acceptsEndpointId(id)) valid.add(id)
      else console.warn(`[WebhookRelay] Ignoring endpoint id "${id}" from ${consumerId}: the relay would reject every claim that includes it`)
    }
    return valid
  }

  private ownerKey(scope: RelayScope, endpointId: string): string {
    return `${scope}\n${endpointId}`
  }

  private takeOwnership(state: RelayConsumerState): void {
    for (const endpointId of state.endpointIds) {
      const owner = this.owners.get(this.ownerKey(state.scope, endpointId))
      if (owner && owner !== state) {
        throw new Error(`Webhook relay endpoint ${endpointId} in scope ${state.scope} already belongs to ${owner.id}`)
      }
    }
    for (const endpointId of state.endpointIds) this.owners.set(this.ownerKey(state.scope, endpointId), state)
  }

  private releaseOwnership(state: RelayConsumerState): void {
    for (const endpointId of state.endpointIds) {
      const key = this.ownerKey(state.scope, endpointId)
      if (this.owners.get(key) === state) this.owners.delete(key)
    }
  }

  private finishIfDrained(state: RelayConsumerState): void {
    if (state.draining && state.queue.length === 0 && state.holds === 0 && !state.offering) this.finish(state)
  }

  private finish(state: RelayConsumerState): void {
    state.disposed = true
    state.draining = false
    this.drainingConsumers.delete(state)
    this.cancelRetry(state)
    state.queue = []
    state.queuedIds.clear()
  }

  /** Registered consumers and disposed ones still delivering. */
  private deliveringConsumers(): RelayConsumerState[] {
    return [...this.consumers.values(), ...this.drainingConsumers]
  }

  // ==========================================================================
  // Delivery
  // ==========================================================================

  /**
   * Queues events for the consumers that own them, as `ownerOf` decided (a
   * consumer that let go meanwhile still gets them while it drains). An event
   * already queued for its owner, or one `skip` names, is left out. Returns how
   * many events had no consumer to go to.
   */
  enqueue(
    scope: RelayScope,
    events: readonly RelayEvent[],
    ownerOf: (endpointId: string) => RelayConsumerState | undefined,
    skip?: (eventId: string) => boolean,
  ): { unowned: number } {
    let unowned = 0
    const touched = new Set<RelayConsumerState>()
    for (const event of events) {
      const owner = ownerOf(event.endpointId)
      if (!owner || owner.disposed) {
        unowned++
        continue
      }
      if (owner.queuedIds.has(event.id)) continue
      if (skip?.(event.id)) continue
      owner.queue.push({ event, scope, attempt: 0, retryAt: 0 })
      owner.queuedIds.add(event.id)
      touched.add(owner)
    }
    for (const state of touched) this.pump(state)
    return { unowned }
  }

  /** Resumes delivery, e.g. on the relay's start: what waited is offered now. */
  resume(): void {
    for (const state of this.deliveringConsumers()) this.pump(state)
  }

  /** Suspends retry wakeups, e.g. on the relay's stop; `resume` picks delivery up again. */
  suspend(): void {
    for (const state of this.deliveringConsumers()) this.cancelRetry(state)
  }

  private pump(state: RelayConsumerState): void {
    if (!this.hooks.running() || state.offering || state.disposed || state.queue.length === 0) return
    // Retries wait out their own backoff; everything else goes now, so one
    // event that keeps retrying never holds up the rest.
    const dueAt = Math.min(...state.queue.map((queued) => queued.retryAt))
    const now = Date.now()
    if (dueAt > now) {
      this.scheduleRetry(state, dueAt - now)
      return
    }
    this.cancelRetry(state)
    state.offering = true
    this.hooks.detach(() => {
      background(this.limit(() => this.offer(state))
        .catch((error: unknown) => {
          captureException(error, { tags: { area: 'webhook-relay', op: 'offer' }, extra: { consumerId: state.id } })
        })
        .finally(() => {
          state.offering = false
          this.finishIfDrained(state)
          this.pump(state)
        }), { name: 'webhook-relay.offer' })
    })
  }

  private async offer(state: RelayConsumerState): Promise<void> {
    // The relay may have stopped while this offer waited for a concurrency slot.
    if (!this.hooks.running() || state.disposed) return
    const now = Date.now()
    const batch = state.queue.filter((queued) => queued.retryAt <= now).slice(0, this.options.batchSize)
    if (batch.length === 0) return

    let outcome: RelayAcceptResult | ReadonlyMap<string, RelayAcceptResult>
    try {
      outcome = await state.accept(batch.map((queued) => queued.event))
    } catch (error) {
      console.error(`[WebhookRelay] Consumer ${state.id} failed to accept ${batch.length} event(s):`, error)
      captureException(error, { tags: { area: 'webhook-relay', op: 'accept' }, extra: { consumerId: state.id } })
      outcome = 'retry'
    }

    const settled: Array<{ queued: QueuedRelayEvent; result: RelayAcceptResult }> = []
    for (const queued of batch) {
      const result = typeof outcome === 'string' ? outcome : (outcome.get(queued.event.id) ?? 'retry')
      if (result !== 'retry') {
        settled.push({ queued, result })
        continue
      }
      queued.retryAt = Date.now() + this.options.retryDelaysMs[Math.min(queued.attempt, this.options.retryDelaysMs.length - 1)]
      queued.attempt++
    }
    // Settled work is done even if the consumer let go meanwhile.
    if (settled.length > 0) {
      this.hooks.settled(settled.map(({ queued, result }) => ({ scope: queued.scope, event: queued.event, result })))
    }
    if (state.disposed) return

    if (settled.length > 0) {
      const settledIds = new Set(settled.map(({ queued }) => queued.event.id))
      state.queue = state.queue.filter((queued) => !settledIds.has(queued.event.id))
      for (const id of settledIds) state.queuedIds.delete(id)
    }

    if (state.draining) return
    // Events for this consumer were held back while it was full.
    if (state.heldBack && state.queue.length < this.options.maxBacklog) {
      state.heldBack = false
      this.hooks.roomFreed()
    }
  }

  private scheduleRetry(state: RelayConsumerState, delay: number): void {
    // After the relay stops, its start resumes delivery instead.
    if (!this.hooks.running() || state.disposed) return
    state.retryScheduled = true
    const retry: TaskSpec<RelayConsumerRetryPayload> = { taskType: this.retryTask.type, payload: { consumerKey: state.retryKey } }
    background(taskManager().at(Date.now() + delay, this.retryJobId(state), retry), { name: 'webhook-relay.schedule-retry' })
  }

  private cancelRetry(state: RelayConsumerState): void {
    if (!state.retryScheduled) return
    state.retryScheduled = false
    background(taskManager().cancel(this.retryJobId(state)), { name: 'webhook-relay.cancel-retry' })
  }

  private retryJobId(state: RelayConsumerState): string {
    return `${this.retryTask.type}:${state.retryKey}`
  }

  private retryDue(consumerKey: string): void {
    const state = this.deliveringConsumers().find((candidate) => candidate.retryKey === consumerKey)
    if (!state) return
    state.retryScheduled = false
    this.pump(state)
  }
}
