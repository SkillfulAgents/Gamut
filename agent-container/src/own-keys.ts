import type { HookCallback } from '@anthropic-ai/claude-agent-sdk'
import { REDACTED } from './injected-secrets'

/** Shorter values would redact ordinary text. redact-output.pl uses the same floor. */
const MIN_KEY_LENGTH = 20

/** On cloud the platform token is `<key>::<member>`. Only the key part is secret. */
function ownKeys(): string[] {
  return [process.env.PROXY_TOKEN, process.env.PLATFORM_AUTH_TOKEN]
    .map((token) => token?.split('::')[0] ?? '')
    .filter((key) => key.length > MIN_KEY_LENGTH)
}

/** `text` with the agent's own keys hidden. */
export function redactOwnKeys(text: string): string {
  return ownKeys().reduce((out, key) => out.replaceAll(key, REDACTED), text)
}

/** Hides the agent's own keys in a tool's result before it is shown, saved or read by the model. */
export const redactOwnKeysHook: HookCallback = async (input) => {
  if (input.hook_event_name !== 'PostToolUse') return {}
  const output = JSON.stringify(input.tool_response) ?? ''
  const redacted = redactOwnKeys(output)
  if (redacted === output) return {}
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: JSON.parse(redacted) } }
}
