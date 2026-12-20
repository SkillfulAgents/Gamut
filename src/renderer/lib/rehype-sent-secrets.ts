import type { Root } from 'hast'
import { liftReferences } from './rehype-lift-references'

/** The placeholder secretChip.toAgentText writes into the transcript. */
export const SENT_SECRET_REFERENCE = /\[Key saved to \.env - ([A-Z0-9_]+)\]/
export const SENT_SECRET_TAG = 'sent-secret-chip'

export function rehypeSentSecrets({ agentSlug }: { agentSlug?: string }) {
  return (tree: Root) => liftReferences(tree, SENT_SECRET_REFERENCE, SENT_SECRET_TAG, (match) => ({ dataEnvVar: match[1], dataAgentSlug: agentSlug }))
}
