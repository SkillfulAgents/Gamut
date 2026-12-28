/**
 * The tools for a script request_script_run left running on the user's
 * machine: read its output, stop it. The host does both.
 */
import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { inputManager } from '../input-manager'

/** A read of the host's memory, or a stop that kills after 2 seconds: a host that takes this long is not answering. */
const HOST_TIMEOUT_MS = 60_000

const jobId = z.string().describe('The job id request_script_run gave when the script went to the background')

const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], ...(isError ? { isError } : {}) })

/** The host's answer to this call. */
async function askHost(name: string) {
  const toolUseId = inputManager.consumeCurrentToolUseId()
  if (!toolUseId) return text('Unable to process request — no tool use ID available.', true)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return text(await Promise.race([
      inputManager.createPendingWithType<string>(toolUseId, name),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for the host')), HOST_TIMEOUT_MS)
      }),
    ]))
  } catch (error: unknown) {
    return text(error instanceof Error ? error.message : 'Unknown error', true)
  } finally {
    clearTimeout(timer)
  }
}

export const getHostScriptTool = tool(
  'get_host_script',
  `Read a script running in the background on the user's machine: whether it still runs, how it ended, and all of its output so far.

You are notified when it ends, so don't call this to wait for it. Use it when you need its output before then, or more of it than the notice showed.`,
  { job_id: jobId },
  () => askHost('get_host_script'),
)

export const stopHostScriptTool = tool(
  'stop_host_script',
  `Stop a script running in the background on the user's machine, along with everything it started. Returns its output until then. What it did is not undone.`,
  { job_id: jobId },
  () => askHost('stop_host_script'),
)

export const hostScriptTools = [getHostScriptTool, stopHostScriptTool]
