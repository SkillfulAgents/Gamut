import { parseComposerMessage } from '@shared/lib/utils/user-message-parts'
import { readableCitations } from '@shared/lib/utils/citations'
import { parseDashboardCommentContext } from '@shared/lib/utils/dashboard-comment'
import { createSummarizerText, getConfiguredLlmClientAndModel } from '@shared/lib/llm-provider/helpers'
import { AGENT_NAME_MAX_LENGTH } from './agent-identity-schema'
import { captureException } from '@shared/lib/error-reporting'

// The prompts ask for a short name, but a chatty model can answer with prose
// anyway (the old max_tokens: 50 doubled as a truncator); clamp to one line
// and a sidebar-sized length before using it.
export function clampGeneratedName(raw: string): string {
  return raw.split('\n')[0].trim().substring(0, AGENT_NAME_MAX_LENGTH)
}

export async function generateSessionName(firstMessage: string, agentName: string): Promise<string> {
  // Named from what the person wrote, without the notes that tell the agent who it tags, that it was
  // dictated, that it may use the computer, or what a dashboard comment was looking at.
  const { cleanText, citations } = parseComposerMessage(firstMessage)
  const message = readableCitations(parseDashboardCommentContext(cleanText).cleanText, citations)
  let sessionName: string | null = null
  // The E2E mock avoids all real provider calls — but this host-direct SDK
  // call bypassed it, so every test session made a doomed HTTPS round trip
  // (plus SDK retries) and logged an auth-error stack. Skip straight to the
  // truncated-message fallback below.
  const skipProviderNaming = process.env.E2E_MOCK === 'true'
  if (!skipProviderNaming) {
    try {
      const { client: anthropic, model: summarizerModel } = await getConfiguredLlmClientAndModel()
      sessionName = await createSummarizerText(anthropic, {
        model: summarizerModel,
        messages: [
          {
            role: 'user',
            content: `Generate a short, descriptive session name (3-6 words max) for a conversation with an AI agent named "${agentName}". The first message in the conversation is:

"${message}"

Respond with ONLY the session name, nothing else. No quotes, no explanation.`,
          },
        ],
      })
    } catch (error) {
      captureException(error, { tags: { service: 'session-name' } })
    }
  }
  return (
    (sessionName && clampGeneratedName(sessionName)) ||
    message.trim().split(/\s+/).slice(0, 6).join(' ').substring(0, 60)
  )
}
