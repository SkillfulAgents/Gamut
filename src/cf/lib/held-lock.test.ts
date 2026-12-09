import { describe, expect, it } from 'vitest'
import { AgentLocks } from '@shared/lib/agent-actor/agent-locks'
import type { LockOps } from '@shared/lib/agent-actor/types'
import { takeHeldLock } from './held-lock'

/** The agent's locks, as its actor exposes them. */
function agentLocks(): LockOps {
  const locks = new AgentLocks()
  return {
    tryAcquire: async (key) => locks.tryAcquire(key),
    acquire: (key) => locks.acquire(key),
    release: async (key, token) => locks.release(key, token),
  }
}

const present = { here: () => true as const }
/** What a stub answers once the request that sent it has ended. */
const gone = { here: (): true => { throw new Error('RPC stub used after being disposed.') } }
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('takeHeldLock', () => {
  it('lets the lock go when the holder ends without releasing it', async () => {
    const locks = agentLocks()
    const grant = await takeHeldLock(locks, 'heldLocks.acquire', 'creation:first-session', present)

    grant!.held[Symbol.dispose]()
    await settled()

    expect(await locks.tryAcquire('creation:first-session')).not.toBeNull()
  })

  it('does nothing on disposal after a release, so a new holder keeps the lock', async () => {
    const locks = agentLocks()
    const first = await takeHeldLock(locks, 'heldLocks.acquire', 'identity', present)
    await locks.release('identity', first!.token)
    const second = await takeHeldLock(locks, 'heldLocks.acquire', 'identity', present)

    first!.held[Symbol.dispose]()
    await settled()

    expect(await locks.tryAcquire('identity')).toBeNull()
    await locks.release('identity', second!.token)
    expect(await locks.tryAcquire('identity')).not.toBeNull()
  })

  it('answers null for a held lock when only trying, without waiting', async () => {
    const locks = agentLocks()
    await takeHeldLock(locks, 'heldLocks.acquire', 'wake:task-7', present)

    expect(await takeHeldLock(locks, 'heldLocks.tryAcquire', 'wake:task-7', present)).toBeNull()
  })

  it('passes the lock on from a waiter whose request ended while it waited', async () => {
    const locks = agentLocks()
    const holder = await takeHeldLock(locks, 'heldLocks.acquire', 'mcp-session-init:s1', present)
    const leftEarly = takeHeldLock(locks, 'heldLocks.acquire', 'mcp-session-init:s1', gone)
    const stillThere = takeHeldLock(locks, 'heldLocks.acquire', 'mcp-session-init:s1', present)

    await locks.release('mcp-session-init:s1', holder!.token)

    await expect(leftEarly).rejects.toThrow('RPC stub used after being disposed.')
    const next = await stillThere
    expect(next?.token).toEqual(expect.any(String))
    expect(await locks.tryAcquire('mcp-session-init:s1')).toBeNull()
  })
})
