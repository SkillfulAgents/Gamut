import pLimit from 'p-limit'
import { describe, expect, it } from 'vitest'
import { requestLifetime, runAsOwner, runAsRequest, scoped, type RequestLifetime } from './execution-scope'

const request = (): RequestLifetime => ({ waitUntil: () => {} })

describe('scoped', () => {
  it('is one value for the process outside any scope', () => {
    let made = 0
    const state = scoped(() => { made++; return new Map<string, number>() })
    expect(made).toBe(0)
    state.set('a', 1)
    expect([...state]).toEqual([['a', 1]])
    expect(state.size).toBe(1)
    expect(state).toBeInstanceOf(Map)
    expect(made).toBe(1)
  })

  it('keeps one value per request, and follows the request through its async calls', async () => {
    const state = scoped(() => new Set<string>())
    const [a, b] = [request(), request()]
    await runAsRequest(a, async () => {
      state.add('from a')
      await Promise.resolve()
      expect(state.has('from a')).toBe(true)
      expect(requestLifetime()).toBe(a)
    })
    runAsRequest(b, () => expect(state.size).toBe(0))
    expect(state.size).toBe(0)
  })

  it('shares one value between the calls of a long-lived owner, which is not a request', () => {
    const state = scoped(() => new Map<string, number>())
    const [one, two] = [{}, {}]
    runAsOwner(one, () => state.set('a', 1))
    runAsOwner(one, () => { expect(state.get('a')).toBe(1); expect(requestLifetime()).toBeUndefined() })
    runAsOwner(two, () => expect(state.get('a')).toBeUndefined())
  })

  it('reaches private fields and properties, and a scoped value built from another', () => {
    class Counter { #n = 0; step = 1; add() { return (this.#n += this.step) } }
    const counter = scoped(() => new Counter())
    const pair = scoped(() => ({ counter }))
    counter.step = 5
    expect(pair.counter.add()).toBe(5)
    runAsOwner({}, () => expect(pair.counter.add()).toBe(1))
    expect(counter.add()).toBe(10)
  })

  it('never queues one owner behind another', async () => {
    const queue = scoped(() => ({ run: pLimit(1) }))
    const stuck = runAsRequest(request(), () => queue.run(() => new Promise(() => {})))
    void stuck
    expect(await runAsRequest(request(), () => queue.run(async () => 'ran'))).toBe('ran')
  })
})
