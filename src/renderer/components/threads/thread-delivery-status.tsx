import type { ThreadReply } from '@shared/lib/session-threads/thread-schema'

export function ThreadDeliveryStatus({
  reply,
  joined,
  retry,
  retrying,
}: {
  reply: Pick<ThreadReply, 'invocationStatus' | 'followUp'>
  joined: boolean
  retry?: () => void
  retrying?: boolean
}) {
  if (reply.invocationStatus === 'cancelled') {
    return (
      <p data-testid="thread-cancelled" className="ml-[54px] mb-2 text-xs text-muted-foreground">
        Agent request canceled
      </p>
    )
  }
  const uncertain = reply.invocationStatus === 'uncertain'
  const checkOnly = uncertain || reply.invocationStatus === 'pending'
  if (!checkOnly && reply.invocationStatus !== 'failed') return null
  // Only the initial mention can bring in the agent. A plain follow-up
  // saved while that request was in flight needs a bound child to retry.
  const waiting = !checkOnly && reply.followUp && !joined
  return (
    <p role="status" className="px-14 text-xs text-muted-foreground">
      {waiting
        ? 'Reply saved. Wait for the agent to join before retrying.'
        : uncertain
          ? 'Delivery unconfirmed. The agent may have acted. Check before sending again. '
          : checkOnly
            ? 'Awaiting agent confirmation. '
            : 'Reply saved. The agent couldn’t start. '}
      {!waiting && retry && (
        <button type="button" className="underline" disabled={retrying} onClick={retry}>
          {checkOnly ? 'Check delivery' : 'Retry'}
        </button>
      )}
    </p>
  )
}
