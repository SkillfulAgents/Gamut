/**
 * Who in-memory state with promises in it belongs to.
 *
 * On Workers a promise that waits on I/O belongs to the request, or the Durable Object, that started
 * the I/O. Anyone else in the isolate who awaits it fails once that owner ends ("created by a request
 * that has since ended, so it can never settle"), and module state is shared by all of them: several
 * requests and several Durable Objects run in one isolate. So a module-level cache that holds work in
 * flight is declared with `scoped()`, which gives each owner its own.
 *
 * Desktop and the web server never enter a scope, so there `scoped()` is one value per process, as a
 * plain module-level value is.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** A runtime's hold on the request it serves, e.g. a Worker's ExecutionContext. */
export interface RequestLifetime {
  waitUntil(work: Promise<unknown>): void
}

interface Scope {
  readonly owner: object
  /** Set when the owner is one request, which ends soon after its response. */
  readonly lifetime?: RequestLifetime
}

const scopes = new AsyncLocalStorage<Scope>()
const processOwner = {}

/** Runs `fn` as one request: what it keeps with `scoped()` ends with it. */
export function runAsRequest<T>(lifetime: RequestLifetime, fn: () => T): T {
  return scopes.run({ owner: lifetime, lifetime }, fn)
}

/** Runs `fn` as an owner that outlives its requests, such as a Durable Object: they share what it keeps. */
export function runAsOwner<T>(owner: object, fn: () => T): T {
  return scopes.run({ owner }, fn)
}

/** The request whose code is running, when its runtime handed one over. */
export function requestLifetime(): RequestLifetime | undefined {
  return scopes.getStore()?.lifetime
}

/**
 * Module-level state that holds promises: a `make()` per owner, on first use, behind one value.
 * Use it as the object itself. It reads and writes the running owner's copy, so it also works as a
 * constructor argument of another scoped value.
 */
export function scoped<T extends object>(make: () => T): T {
  const made = new WeakMap<object, T>()
  const own = (): T => {
    const owner = scopes.getStore()?.owner ?? processOwner
    let value = made.get(owner)
    if (!value) made.set(owner, (value = make()))
    return value
  }
  return new Proxy({} as T, {
    get(_target, key) {
      const value = own()
      const member: unknown = Reflect.get(value, key, value)
      // Map, Set and classes with private fields refuse a method called on the proxy.
      return typeof member === 'function' ? member.bind(value) : member
    },
    set: (_target, key, member) => Reflect.set(own(), key, member),
    has: (_target, key) => Reflect.has(own(), key),
    getPrototypeOf: () => Reflect.getPrototypeOf(own()),
  })
}
