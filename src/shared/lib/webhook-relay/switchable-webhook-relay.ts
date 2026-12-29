/**
 * The host's relay as every feature holds it: one object for the life of the
 * process, whose provider can change underneath. It reads which relay to run
 * when it starts (the environment, then the setting: selection.ts) and again
 * when an admin changes the setting (`reconfigure`). A change stops the old
 * relay, builds the new one, hands it every registration the features made,
 * and starts it; features keep their handles and never notice.
 *
 * Endpoints belong to the relay that minted them, so after a change the
 * endpoints features stored receive nothing until they are minted again.
 * Settings → Webhook Relay says so before it changes anything. Events the old
 * relay had received but not yet delivered stay with it: the platform's come
 * back if this host returns to the platform, the local relay's are lost.
 */

import type { Task } from '@shared/lib/background-work'
import { captureException } from '@shared/lib/error-reporting'
import type { WebhookFilterTestResult } from '@shared/lib/services/webhook-endpoint-schema'
import { sameSelection, type ResolvedWebhookRelay, type WebhookRelaySelection } from './selection'
import type {
  RelayConsumer,
  RelayConsumerHandle,
  RelayEndpoint,
  RelayEndpointChanges,
  RelayEndpointEvents,
  RelayEndpointSpec,
  RelayScope,
  WebhookRelayKind,
  WebhookRelayService,
  WebhookRelaySnapshot,
} from './types'
import { UnavailableWebhookRelayService } from './unavailable-webhook-relay-service'

export interface SwitchableWebhookRelayDeps {
  /** Which relay to run now. A failure falls back to `fallback`. */
  resolve(): Promise<ResolvedWebhookRelay>
  /** What to run when `resolve` fails: the environment's choice, or the default. */
  fallback(): ResolvedWebhookRelay
  disableLocal(endpointId: string): Promise<boolean>
  /** The relay for a selection. An invalid one gets a relay that receives nothing. */
  build(selection: WebhookRelaySelection): WebhookRelayService
  /** Hands a relay's tasks to the task manager, whose later registration of a type replaces the earlier one. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each task has its own payload type; the manager only dispatches them
  registerTasks(tasks: readonly Task<any>[]): void
}

interface Registration {
  /** The consumer as it stands now: its latest scope and endpoints, and its own accept. */
  consumer: RelayConsumer
  /** Its registration with the relay running now. */
  handle: RelayConsumerHandle
}

const NO_HANDLE: RelayConsumerHandle = { update: () => {}, retryNow: () => {}, dispose: () => {} }

export class SwitchableWebhookRelay implements WebhookRelayService {
  readonly id = 'webhook-relay'
  readonly phase = 'eager' as const
  readonly critical = true

  /** Until the first start, a relay that is stopped; registrations made meanwhile are carried over. */
  private inner: WebhookRelayService = new UnavailableWebhookRelayService('stopped')
  private resolved: ResolvedWebhookRelay | null = null
  private started = false
  private innerRunning = false
  /** Starts, stops and changes, one at a time and in order. */
  private queue: Promise<unknown> = Promise.resolve()
  private readonly registrations = new Map<string, Registration>()
  private readonly listeners = new Set<(snapshot: WebhookRelaySnapshot) => void>()
  private unwatchInner: () => void = () => {}
  private lastEmitted = ''

  constructor(private readonly deps: SwitchableWebhookRelayDeps) {}

  get kind(): WebhookRelayKind {
    return this.inner.kind
  }

  get receivesComposioTriggers(): boolean {
    return this.inner.receivesComposioTriggers
  }

  /** The relay running now, for the settings that describe it. */
  current(): WebhookRelayService {
    return this.inner
  }

  /** Which relay runs and where that came from; null before the first start. */
  resolution(): ResolvedWebhookRelay | null {
    return this.resolved
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  start(): Promise<void> {
    return this.serialize(async () => {
      this.started = true
      await this.apply()
    })
  }

  stop(): Promise<void> {
    return this.serialize(async () => {
      this.started = false
      await this.stopInner()
    })
  }

  /**
   * Reads which relay to run again and switches to it if it changed (an
   * admin saved the setting). Resolves once the new relay has started.
   */
  reconfigure(): Promise<ResolvedWebhookRelay> {
    return this.serialize(() => this.apply())
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work)
    this.queue = run.catch(() => {})
    return run
  }

  private async apply(): Promise<ResolvedWebhookRelay> {
    let resolved: ResolvedWebhookRelay
    try {
      resolved = await this.deps.resolve()
    } catch (error) {
      // The relay is critical to boot: an unreadable setting must not stop it.
      captureException(error, { level: 'warning', tags: { area: 'webhook-relay', op: 'resolve' } })
      if (this.resolved) throw error
      console.warn('[WebhookRelay] Could not read the relay setting; using the environment or the default:', error)
      resolved = this.deps.fallback()
    }
    if (!this.resolved || !sameSelection(this.resolved.selection, resolved.selection)) {
      await this.switchTo(resolved)
    } else {
      this.resolved = resolved
    }
    if (this.started && !this.innerRunning) {
      this.innerRunning = true
      await this.inner.start?.()
    }
    this.emit()
    return resolved
  }

  private async switchTo(resolved: ResolvedWebhookRelay): Promise<void> {
    const next = this.deps.build(resolved.selection)
    this.deps.registerTasks(next.tasks ?? [])
    if (this.resolved) console.log(`[WebhookRelay] Switching from the ${this.inner.kind} relay to ${resolved.selection.provider}`)
    this.unwatchInner()
    await this.stopInner()
    this.inner = next
    this.resolved = resolved
    this.unwatchInner = next.onChange(() => this.emit())
    for (const registration of this.registrations.values()) {
      try {
        registration.handle = next.register({ ...registration.consumer })
      } catch (error) {
        registration.handle = NO_HANDLE
        captureException(error, { tags: { area: 'webhook-relay', op: 'carry-registration' }, extra: { consumerId: registration.consumer.id } })
      }
    }
  }

  private async stopInner(): Promise<void> {
    if (!this.innerRunning) return
    this.innerRunning = false
    await this.inner.stop?.()
  }

  // ==========================================================================
  // Status
  // ==========================================================================

  snapshot(): WebhookRelaySnapshot {
    return this.inner.snapshot()
  }

  onChange(listener: (snapshot: WebhookRelaySnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    const snapshot = this.snapshot()
    const key = [this.kind, snapshot.available, snapshot.unavailableReason, snapshot.transport, snapshot.lastError].join('|')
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

  // ==========================================================================
  // Consumers
  // ==========================================================================

  register(consumer: RelayConsumer): RelayConsumerHandle {
    if (this.registrations.has(consumer.id)) {
      throw new Error(`Webhook relay consumer ${consumer.id} is already registered`)
    }
    const kept: RelayConsumer = { ...consumer, endpointIds: [...consumer.endpointIds] }
    const registration: Registration = { consumer: kept, handle: this.inner.register({ ...kept }) }
    this.registrations.set(consumer.id, registration)
    const live = () => this.registrations.get(consumer.id) === registration
    return {
      update: (changes) => {
        if (!live()) return
        registration.handle.update(changes)
        registration.consumer = {
          ...registration.consumer,
          ...(changes.scope !== undefined ? { scope: changes.scope } : {}),
          ...(changes.endpointIds ? { endpointIds: [...changes.endpointIds] } : {}),
        }
      },
      retryNow: () => {
        if (live()) registration.handle.retryNow()
      },
      dispose: () => {
        if (!live()) return
        this.registrations.delete(consumer.id)
        registration.handle.dispose()
      },
    }
  }

  // ==========================================================================
  // Delegated to the relay running now
  // ==========================================================================

  createEndpoint(scope: RelayScope, spec: RelayEndpointSpec): Promise<RelayEndpoint> {
    return this.inner.createEndpoint(scope, spec)
  }

  updateEndpoint(scope: RelayScope, endpointId: string, changes: RelayEndpointChanges): Promise<RelayEndpoint> {
    return this.inner.updateEndpoint(scope, endpointId, changes)
  }

  async disableEndpoint(scope: RelayScope, endpointId: string): Promise<void> {
    // Local records survive provider changes. Only the minting provider can disable the URL.
    if (await this.deps.disableLocal(endpointId)) return
    const platform = this.inner.kind === 'platform' ? this.inner : this.deps.build({ provider: 'platform' })
    await platform.disableEndpoint(scope, endpointId)
  }

  listEndpointEvents(scope: RelayScope, endpointId: string, limit?: number): Promise<RelayEndpointEvents> {
    return this.inner.listEndpointEvents(scope, endpointId, limit)
  }

  testEndpointFilter(scope: RelayScope, endpointId: string, filterExp: string, limit?: number): Promise<WebhookFilterTestResult> {
    return this.inner.testEndpointFilter(scope, endpointId, filterExp, limit)
  }

  /**
   * Answers a request to `/hooks/…` (api/routes/hooks.ts). The app takes
   * requests a moment before its services start, and while a switch or a
   * shutdown runs: the sender is told to try again, since a 404 would make
   * some give up on the webhook. Any other relay has no endpoints here.
   */
  async handleRequest(request: Request): Promise<Response> {
    if (!this.innerRunning) {
      return Response.json({ message: 'Not receiving webhooks right now; retry later' }, { status: 503, headers: { 'retry-after': '60' } })
    }
    return await this.inner.handleRequest?.(request) ?? Response.json({ message: 'Not found' }, { status: 404 })
  }

  wake(): void {
    this.inner.wake()
  }

  onAuthChanged(): void {
    this.inner.onAuthChanged()
  }
}
