import { tool } from '@anthropic-ai/claude-agent-sdk'
import { callHost, textResult, XAgentError } from './host-client'
import { listModelsResultSchema } from './host-response-schemas'

export const makeListModelsTool = (getCallerSessionId: () => string) => tool(
  'list_models',
  `List the model accounts and their models that the person this session runs for can use, as they see them in the composer.

The account marked agentDefault is this agent's saved account. For this agent, choose an id or family alias from the account marked checksModel. This can be the app's default account if the saved default model cannot run. Skip models marked unavailable. Another agent or an automation owner may have different choices. If a tool rejects the model, use the alternatives in its error message.`,
  {},
  async () => {
    try {
      const data = await callHost('models', {}, listModelsResultSchema, { callerSessionId: getCallerSessionId() })
      return textResult(data.accounts.length ? JSON.stringify(data, null, 2) : 'No model accounts to list.')
    } catch (error) {
      const msg = error instanceof XAgentError ? error.message : String(error)
      return textResult(`Failed to list models: ${msg}`, true)
    }
  },
)
