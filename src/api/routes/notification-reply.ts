import { z } from 'zod'
import { appState, defineNamespace, digestKeyPart } from '@shared/lib/app-state'

/** A one-time action can arrive twice from notification shade, watch or a
 * lost response. Keep its receipt, without the message or any credentials. */
const replies = defineNamespace({
  name: 'notification:reply',
  consistency: 'strong',
  schema: z.object({
    fingerprint: z.string(),
    receipt: z.object({ uuid: z.string().uuid(), queued: z.boolean() }).nullable(),
  }),
  expiry: { ttlMs: 24 * 60 * 60_000, onUpdate: 'keep' },
})

export async function reserveNotificationReply(
  userId: string, requestId: string, agentSlug: string, sessionId: string, text: string,
) {
  const key = replies.key(digestKeyPart(userId), requestId)
  const fingerprint = digestKeyPart(JSON.stringify([agentSlug, sessionId, text]))
  const claim = await appState().insertIfAbsent(key, { fingerprint, receipt: null })
  if (!claim.inserted) {
    const prior = claim.current.value
    if (prior.fingerprint !== fingerprint || !prior.receipt) return { kind: 'conflict' } as const
    return { kind: 'replay', receipt: prior.receipt } as const
  }
  const revision = claim.entry.revision
  return {
    kind: 'ready' as const,
    async finish(uuid: string, queued: boolean) {
      // A failed acknowledgement must never turn a successful delivery into
      // a second attempt. The original claim still prevents a duplicate.
      await appState().compareAndSet(key, revision, { fingerprint, receipt: { uuid, queued } })
        .catch(() => console.warn('Could not record the notification reply receipt'))
    },
  }
}
