import { describe, expect, it } from 'vitest'
import { runWithBackground, type RequestLifetime } from '../background'
import { RemoteListingCache } from './remote-listing-cache'

const request = (): RequestLifetime => ({ waitUntil: () => {} })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('RemoteListingCache in-flight reads', () => {
  it('shares a read in flight outside requests', async () => {
    const cache = new RemoteListingCache<string>()
    const read = deferred<string[]>()
    let reads = 0
    const list = () => cache.list('account', 'folder', () => { reads++; return read.promise })
    const first = list()
    const second = list()
    read.resolve(['report.txt'])
    expect(await Promise.all([first, second])).toEqual([['report.txt'], ['report.txt']])
    expect(reads).toBe(1)
  })

  it('shares a read only within the request that started it', async () => {
    const cache = new RemoteListingCache<string>()
    const [a, b] = [request(), request()]
    const stuck = deferred<string[]>()
    const reads: string[] = []
    const first = runWithBackground(a, () => cache.list('account', 'folder', () => { reads.push('a'); return stuck.promise }))
    const sameRequest = runWithBackground(a, () => cache.list('account', 'folder', () => { reads.push('a again'); return Promise.resolve([]) }))
    const other = await runWithBackground(b, () => cache.list('account', 'folder', () => { reads.push('b'); return Promise.resolve(['notes.md']) }))
    expect(other).toEqual(['notes.md'])
    expect(reads).toEqual(['a', 'b'])
    stuck.resolve(['old.md'])
    expect(await Promise.all([first, sameRequest])).toEqual([['old.md'], ['old.md']])
  })
})
