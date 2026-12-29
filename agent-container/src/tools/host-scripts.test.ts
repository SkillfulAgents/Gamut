import { afterEach, describe, expect, it, vi } from 'vitest'
import { inputManager } from '../input-manager'
import { getHostScriptTool, stopHostScriptTool } from './host-scripts'

type Result = { content: Array<{ text: string }>; isError?: boolean }
const run = (tool: unknown, args: object) => (tool as { handler: (args: object) => Promise<Result> }).handler(args)

describe.each([
  ['get_host_script', getHostScriptTool],
  ['stop_host_script', stopHostScriptTool],
])('%s', (name, tool) => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('answers with what the host says', async () => {
    inputManager.setCurrentToolUseId(`${name}-1`)
    const result = run(tool, { job_id: 'script_1' })
    expect(inputManager.getAllPending()).toMatchObject([{ toolUseId: `${name}-1`, inputType: name }])
    inputManager.resolve(`${name}-1`, 'Host script (job script_1) is still running')
    expect(await result).toEqual({ content: [{ type: 'text', text: 'Host script (job script_1) is still running' }] })
  })

  it('reports the host\'s refusal, and a host that does not answer, as errors', async () => {
    inputManager.setCurrentToolUseId(`${name}-2`)
    const refused = run(tool, { job_id: 'nope' })
    inputManager.reject(`${name}-2`, 'This session has no script with job id nope.')
    expect(await refused).toEqual({ content: [{ type: 'text', text: 'This session has no script with job id nope.' }], isError: true })

    vi.useFakeTimers()
    inputManager.setCurrentToolUseId(`${name}-3`)
    const silent = run(tool, { job_id: 'script_1' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await silent).toMatchObject({ isError: true })
    inputManager.reject(`${name}-3`, 'cleaned up')
  })
})
