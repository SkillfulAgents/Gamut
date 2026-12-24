import { resolvePlatformMemberForCandidates } from '@shared/lib/services/webhook-trigger-service'
import { getStoredPlatformMemberId } from '@shared/lib/services/platform-auth-service'

/**
 * The platform member a session's webhook calls act as: the session owner
 * first, the stored member as a fallback, and the 'local' placeholder last
 * (opaque platform keys ignore the member suffix entirely).
 */
export async function resolvePlatformMemberForOwner(ownerId: string | undefined): Promise<string> {
  const resolved = await resolvePlatformMemberForCandidates([ownerId])
  return resolved?.memberId ?? (await getStoredPlatformMemberId()) ?? 'local'
}
