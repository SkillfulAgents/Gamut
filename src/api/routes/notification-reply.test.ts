// @vitest-environment node
import { expect, it } from 'vitest'
import { reserveNotificationReply } from './notification-reply'

it('scopes concurrent replies to the member and checks the target before returning a receipt', async () => {
  const key = '5dcf759d-34c4-42f3-82e8-b8ccade89c57'
  const id = '86f0982e-391e-47a1-a444-a819c6328e8d'
  const claim = (member = 'a', session = 'chat') => reserveNotificationReply(member, key, 'atlas', session, 'hello')
  const results = await Promise.all([claim(), claim(), claim()])
  expect(results.map(item => item.kind).sort()).toEqual(['conflict', 'conflict', 'ready'])
  const first = results.find(item => item.kind === 'ready')
  expect((await claim('b')).kind).toEqual('ready')
  await first!.finish(id, true)
  expect(await claim()).toEqual({ kind: 'replay', receipt: { uuid: id, queued: true } })
  expect((await claim('a', 'other')).kind).toEqual('conflict')
})
