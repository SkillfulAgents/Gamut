import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { wordCount } from '@renderer/lib/word-count'
import type { AutoModelTier } from '@shared/lib/llm-provider/auto-model'
import {
  SUGGEST_TIER_MAX_ATTACHMENTS,
  judgedText,
  suggestedModelTierSchema,
  type SuggestModelTierInput,
} from '@shared/lib/auto-model/suggest-tier-schema'

/** How long typing has to pause before it is judged. */
const DECIDE_DELAY_MS = 500
/** Fewer words than this say too little while typing. A send is judged whatever its length. */
const DECIDE_MIN_WORDS = 3
/** The longest a send waits. An answer takes about 0.3 s. */
const SEND_WAIT_MS = 1500

interface UseAutoModelTierArgs {
  agentSlug: string
  message: string
  /** Names of the attached files and folders. */
  attachments: string[]
  /** Judge while typing: Auto is selected, and the text may be sent to the decision model. */
  enabled: boolean
}

interface AutoModelTierState {
  /** The tier the text needs: the last answer while newer text is judged, null before one. */
  tier: AutoModelTier | null
  deciding: boolean
  /**
   * The tier for the text being sent, which can be newer than `message`: a
   * dictation's last words arrive with the send. Asks if the last answer was
   * for other text: half a message is often judged differently. Undefined when
   * no answer came in time.
   */
  decide: (text: string) => Promise<AutoModelTier | null | undefined>
}

async function fetchTier(agentSlug: string, input: SuggestModelTierInput): Promise<AutoModelTier | null> {
  const res = await apiFetch(`/api/agents/${agentSlug}/suggest-model-tier`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error('Failed to pick a model')
  return suggestedModelTierSchema.parse(await res.json()).tier
}

function tierInput(message: string, attachments: string[]): SuggestModelTierInput {
  return {
    message: judgedText(message),
    attachments: attachments.slice(0, SUGGEST_TIER_MAX_ATTACHMENTS).map((name) => name.slice(0, 500)),
  }
}

/** One answer per text. A failure shows nothing (queries do not toast unless asked to): the fallback tier is used. */
const tierQuery = (agentSlug: string, input: SuggestModelTierInput | null) => ({
  // Null while there is nothing to ask: even a query that is off keeps its key, and the text in it.
  queryKey: ['auto-model-tier', input && agentSlug, input] as const,
  queryFn: () => (input ? fetchTier(agentSlug, input) : null),
  staleTime: Infinity,
  retry: false as const,
})

/** The tier of model the message being written needs, judged each time typing pauses. */
export function useAutoModelTier({ agentSlug, message, attachments, enabled }: UseAutoModelTierArgs): AutoModelTierState {
  const queryClient = useQueryClient()
  const input = tierInput(message, attachments)
  const inputKey = JSON.stringify(input)
  const ready = enabled && !!agentSlug && (input.attachments.length > 0 || wordCount(input.message) >= DECIDE_MIN_WORDS)

  const [settled, setSettled] = useState<SuggestModelTierInput | null>(null)
  useEffect(() => {
    if (!ready) return
    const timer = window.setTimeout(() => setSettled(input), DECIDE_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      setSettled(null)
    }
    // `input` is rebuilt every render; its key is the dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, inputKey, agentSlug])

  const asking = ready && settled !== null
  const { data, isFetching, isFetched } = useQuery({
    ...tierQuery(agentSlug, settled),
    enabled: asking,
  })

  // The last answer stays while newer text is judged, so the picker does not flicker between pauses.
  // Not across agents: the same words can be one agent's routine and another's new ground.
  const [last, setLast] = useState<{ agentSlug: string; tier: AutoModelTier | null } | null>(null)
  const answered = asking && isFetched && !isFetching
  useEffect(() => {
    if (!ready) setLast(null)
    else if (answered) setLast({ agentSlug, tier: data ?? null })
  }, [ready, answered, data, agentSlug])
  const tier = ready && last?.agentSlug === agentSlug ? last.tier : null

  const [sending, setSending] = useState(false)
  const latest = useRef({ agentSlug, attachments })
  latest.current = { agentSlug, attachments }
  const decide = useCallback(async (text: string) => {
    const now = latest.current
    const sent = tierInput(text, now.attachments)
    if (!now.agentSlug || (!sent.message && sent.attachments.length === 0)) return null
    setSending(true)
    let timer: number | undefined
    try {
      return await Promise.race([
        // The same query as above: an answer already there, or on its way, is not asked for again.
        queryClient.fetchQuery(tierQuery(now.agentSlug, sent)).catch(() => undefined),
        new Promise<undefined>((resolve) => { timer = window.setTimeout(() => resolve(undefined), SEND_WAIT_MS) }),
      ])
    } finally {
      window.clearTimeout(timer)
      setSending(false)
    }
  }, [queryClient])

  return { tier, deciding: sending || (asking && isFetching), decide }
}
