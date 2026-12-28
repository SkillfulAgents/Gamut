/**
 * The tools for a script that runs on in the background: read its output, and
 * stop it. Each answers only for scripts of the calling session.
 */
import { z } from 'zod'
import type { HostToolRequest, HostToolResult } from '@shared/lib/agent-actor/host-port'
import { readScript, stopScriptForAgent } from '../script-calls'
import { errorMessage, rejected, resolved } from './host-tool-result'

const jobInputSchema = z.object({ job_id: z.string().trim().min(1) })

async function onJob(request: HostToolRequest, act: (jobId: string) => string | null | Promise<string | null>): Promise<HostToolResult> {
  let jobId: string
  try {
    jobId = jobInputSchema.parse(JSON.parse(request.input)).job_id
  } catch {
    return rejected('job_id is required: the job id request_script_run gave when the script went to the background.')
  }
  try {
    const text = await act(jobId)
    return text === null
      ? rejected(`This session has no script with job id ${jobId}. The output of a script that ended is kept for a while, and only until the app quits.`)
      : resolved(text)
  } catch (error) {
    return rejected(errorMessage(error))
  }
}

export const getHostScript = (request: HostToolRequest): Promise<HostToolResult> =>
  onJob(request, (jobId) => readScript(request, jobId))

export const stopHostScript = (request: HostToolRequest): Promise<HostToolResult> =>
  onJob(request, (jobId) => stopScriptForAgent(request, jobId))
