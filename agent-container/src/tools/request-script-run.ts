import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { inputManager, pendingNote } from '../input-manager'
import { ANSWER_ARRIVES_LATER } from '../request-answers'

export const requestScriptRunTool = tool(
  'request_script_run',
  `Request the host machine to execute a script. The script runs on the user's desktop (outside the container) and requires explicit user approval before execution.

Before using this tool, check the HOST_PLATFORM environment variable:
- If HOST_PLATFORM is "darwin": use scriptType "applescript" or "shell"
- If HOST_PLATFORM is "win32": use scriptType "powershell"

Each invocation requires the user to click "Run" or "Deny" in the UI. Always provide a clear explanation of what the script does so the user can make an informed decision.

How scripts run:
- A script has 30 seconds. One still running then is stopped, along with everything it started, and the result says it timed out and shows its output until then.
- Shell scripts run in zsh, not bash. In zsh a wildcard that matches nothing is an error: the command is skipped, and a for loop over it ends the whole script. Write *.txt(N) where there may be no match.
- Nothing can be typed into a script: a command that reads its input gets none.

${ANSWER_ARRIVES_LATER} The answer is the script's output. When the user already allowed host scripts, the script runs without asking and this returns its output.

Examples:
- Open a URL: scriptType "applescript", script: 'open location "https://example.com"'
- Run a shell command: scriptType "shell", script: 'ls -la ~/Documents'
- PowerShell on Windows: scriptType "powershell", script: 'Get-Process | Select-Object -First 5'`,
  {
    script: z.string().describe('The script code to execute on the host machine'),
    explanation: z.string().describe("A question for the user following the pattern 'Allow {what the script does}?'. Plain English, never use first person. Must end with '?'. Example: 'Allow opening the project URL in the default browser?'"),
    scriptType: z.enum(['applescript', 'shell', 'powershell']).describe(
      'The type of script to execute. Check HOST_PLATFORM env var: darwin → applescript or shell, win32 → powershell'
    ),
  },
  async (args) => {
    console.log(`[request_script_run] Requesting script execution (${args.scriptType}): ${args.explanation}`)

    const toolUseId = inputManager.consumeCurrentToolUseId()

    if (!toolUseId) {
      console.error('[request_script_run] No toolUseId available')
      return {
        content: [{ type: 'text' as const, text: 'Unable to process script run request - no tool use ID available.' }],
        isError: true,
      }
    }

    try {
      const output = await inputManager.createPendingWithType<string>(toolUseId, 'script_run', {
        script: args.script,
        explanation: args.explanation,
        scriptType: args.scriptType,
      })
      const note = pendingNote(output)
      if (note !== null) return { content: [{ type: 'text' as const, text: note }] }

      return {
        content: [{ type: 'text' as const, text: output || 'Script executed successfully (no output).' }],
      }
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      console.log(`[request_script_run] Request failed: ${errorMessage}`)

      return {
        content: [{ type: 'text' as const, text: `Script execution request failed: ${errorMessage}` }],
        isError: true,
      }
    }
  }
)
