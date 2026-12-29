/**
 * What the agent reads when a person grants a request. The tool returns it to
 * a call that waited (a subagent's), and the host sends it as a message for
 * one that returned at once, so both read the same.
 *
 * No runtime dependencies: the host imports it too.
 */
import { sanitizeMcpName } from './sanitize-mcp-name'

/** Said by every request tool: who asked decides how the answer comes back. */
export const ANSWER_ARRIVES_LATER =
  'Called from the main conversation, this returns at once and the user\'s answer arrives later as a message: ' +
  'continue work that does not depend on it, or end your turn. Called by a subagent, it waits and returns the answer.'

export function secretSavedText(secretName: string): string {
  return `Secret ${secretName} has been saved to /workspace/.env. When running Python scripts with uv, use: uv run --env-file .env your_script.py`
}

/** The path is quoted: the uploaded file's name is in it. */
export function fileUploadedText(filePath: string): string {
  return `User uploaded file to: ${JSON.stringify(filePath)}`
}

export function accountGrantedText(toolkit: string, accounts: ReadonlyArray<{ name: string; id: string; status?: string }>): string {
  const listed = accounts.length > 0
    ? `\n\nAvailable ${toolkit} accounts:\n${accounts.map((account) => `- ${JSON.stringify(account.name)} (ID: ${account.id}, status: ${account.status ?? 'active'})`).join('\n')}`
    : ''
  return `Access to ${toolkit} has been granted. Make API calls through the proxy:\n\nURL: $PROXY_BASE_URL/<account_id>/<target_host>/<api_path>\nAuthorization: Bearer $PROXY_TOKEN${listed}\n\nAs a reminder, if you run snippets that use the \`requests\` library, run \`uv --with requests\`.`
}

export function remoteMcpGrantedText(mcps: ReadonlyArray<{ name: string; tools: ReadonlyArray<{ name: string }> }>): string {
  const servers = mcps.map((mcp) => {
    const name = sanitizeMcpName(mcp.name)
    const tools = mcp.tools.map((tool) => `mcp__${name}__${tool.name}`).join(', ')
    return `MCP Server registered as: ${name}${tools ? `\nUse these tools: ${tools}` : ''}`
  })
  return [
    'Access to the remote MCP server has been granted.',
    ...servers,
    'Load the tools with ToolSearch if they are deferred, and continue with the original request. Scripts, dashboards and widgets can call them too: see /opt/gamut/docs/mcp-from-code.md.',
  ].join('\n\n')
}

/** A remote MCP server of this agent that the session could not connect to: its tools do not exist here, whatever else says so. */
export function remoteMcpUnreachableText(name: string, detail: string | undefined): string {
  return `The remote MCP server ${JSON.stringify(name)} is assigned to this agent, but could not be connected to this session${detail ? `: ${detail}` : ''}. Its tools are not available here right now.`
}
