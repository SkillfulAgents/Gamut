/**
 * An agent lock taken across RPC, held for as long as the request that took it.
 *
 * A caller lets go of an agent lock in a `finally`. On Cloudflare a stateless request can end
 * before that `finally` runs: its client goes away, or its work outlives the response. The lock
 * would then be held for as long as the agent's object lives. So the agent's object hands the lock
 * out with a `HeldLock`. When the caller's request ends, Cloudflare disposes every stub the request
 * holds, and the `HeldLock`'s disposer lets the lock go. A release by token comes first in the
 * normal case, and the disposer then does nothing, since the token no longer holds the lock.
 * A caller in another Durable Object keeps its stubs for as long as that object lives.
 */
import { RpcTarget } from 'cloudflare:workers'
import type { LockOps } from '@shared/lib/agent-actor/types'

/** The paths `CloudflareAgentActor` takes a lock on, each with the lock op it runs. */
export const HELD_LOCK_TAKES = {
  'heldLocks.tryAcquire': 'tryAcquire',
  'heldLocks.acquire': 'acquire',
} as const
export type HeldLockTake = keyof typeof HELD_LOCK_TAKES
export const isHeldLockTake = (path: string): path is HeldLockTake => Object.hasOwn(HELD_LOCK_TAKES, path)

/** A taken lock as it crosses RPC: its token, and the stub whose disposal lets it go. */
export interface HeldLockGrant {
  token: string
  held: Disposable
}

/** In the agent's object: lets the lock go when the caller's stub of it is disposed. */
export class HeldLock extends RpcTarget {
  readonly #release: () => Promise<void>

  constructor(locks: LockOps, key: string, token: string) {
    super()
    this.#release = () => locks.release(key, token)
  }

  [Symbol.dispose](): void {
    this.#release().catch((error: unknown) => console.error('[HeldLock] letting go of a lock failed:', error))
  }
}

/** In the caller: answers for as long as the request that waits for a lock is there. */
export class LockWaiter extends RpcTarget {
  here(): true {
    return true
  }
}

/**
 * Takes a lock in the agent's object for a caller across RPC. A caller that waited is asked
 * whether it is still there before it gets the lock: one whose request ended while it waited has
 * a disposed stub, and the lock goes to the next waiter.
 */
export async function takeHeldLock(locks: LockOps, take: HeldLockTake, key: string, waiter: Pick<LockWaiter, 'here'>): Promise<HeldLockGrant | null> {
  let token = await locks.tryAcquire(key)
  if (token === null) {
    if (HELD_LOCK_TAKES[take] === 'tryAcquire') return null
    token = await locks.acquire(key)
    try {
      await waiter.here()
    } catch (error) {
      await locks.release(key, token)
      throw error
    }
  }
  return { token, held: new HeldLock(locks, key, token) }
}
