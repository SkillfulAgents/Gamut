// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AgentResourceUsage } from '@shared/lib/container/resource-usage-schema'

const MIB = 1024 * 1024

const state = {
  usage: null as AgentResourceUsage | null,
  status: 'running',
  canUse: true,
  stop: vi.fn(),
}
vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ canUseAgent: () => state.canUse }) }))
vi.mock('@renderer/hooks/use-agents', () => ({ useAgent: () => ({ data: { status: state.status } }) }))
vi.mock('@renderer/hooks/use-messages', () => ({
  useStopBackgroundTask: () => ({ mutate: state.stop, isPending: false, isSuccess: false }),
}))
vi.mock('@renderer/hooks/use-resource-usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/hooks/use-resource-usage')>()),
  useResourceUsage: () => ({ data: state.usage, isLoading: false, isError: false }),
}))
vi.mock('@renderer/components/agents/agent-home/home-resource-level', () => ({
  HomeResourceLevel: () => <div data-testid="resource-level" />,
}))

import { ResourcesTrayContent, formatMemoryBytes } from './resources-tray-content'

const USAGE: AgentResourceUsage = {
  usedBytes: 2560 * MIB,
  limitBytes: 4096 * MIB,
  sessions: [
    {
      sessionId: 's-report',
      memoryBytes: 360 * MIB,
      name: 'Weekly sales report',
      backgroundTasks: [],
    },
    {
      sessionId: 's-bug',
      memoryBytes: 960 * MIB,
      name: 'Fix login redirect bug',
      backgroundTasks: [{ taskId: 'task-1', description: 'npm run test:watch' }],
    },
  ],
  dashboards: [{ slug: 'sales', memoryBytes: 140 * MIB }],
  browserBytes: 480 * MIB,
}

function rowTexts(): string[] {
  return screen.getAllByTestId('resource-row').map((row) => row.querySelector('div')?.textContent ?? '')
}

describe('formatMemoryBytes', () => {
  it('writes MB below a gigabyte and GB from one', () => {
    expect(formatMemoryBytes(360 * MIB)).toBe('360 MB')
    expect(formatMemoryBytes(2560 * MIB)).toBe('2.5 GB')
  })
})

describe('ResourcesTrayContent', () => {
  beforeEach(() => {
    state.usage = USAGE
    state.status = 'running'
    state.canUse = true
    state.stop.mockClear()
  })

  it('lists sessions, the browser and dashboards largest first, then what no row holds', () => {
    render(<ResourcesTrayContent agentSlug="sales-agent" sessionId="s-report" />)

    expect(screen.getByTestId('resources-percent').textContent).toBe('63% used')
    expect(screen.getByText('2.5 GB / 4.0 GB')).toBeTruthy()
    expect(rowTexts()).toEqual([
      'Fix login redirect bug960 MB',
      'Browser480 MB',
      'Weekly sales report · this chat360 MB',
      'Dashboard: sales140 MB',
      'Other620 MB',
    ])
  })

  it('stops a background task of its session', async () => {
    render(<ResourcesTrayContent agentSlug="sales-agent" sessionId="s-report" />)

    const task = screen.getByTestId('resource-task')
    expect(task.textContent).toContain('npm run test:watch')
    await userEvent.click(within(task).getByRole('button', { name: 'Stop' }))

    expect(state.stop).toHaveBeenCalledWith({ agentSlug: 'sales-agent', sessionId: 's-bug', taskId: 'task-1' })
  })

  it('says why there is no reading', () => {
    state.status = 'stopped'
    const { rerender } = render(<ResourcesTrayContent agentSlug="sales-agent" sessionId="s-report" />)
    expect(screen.getByTestId('resources-unavailable').textContent).toBe('The agent is not running.')

    state.status = 'running'
    state.usage = null
    rerender(<ResourcesTrayContent agentSlug="sales-agent" sessionId="s-report" />)
    expect(screen.getByTestId('resources-unavailable').textContent).toBe('Restart the agent to see its resource usage.')
    // The level menu, with its Restart agent button, stays reachable without a reading.
    expect(screen.getByTestId('resource-level')).toBeTruthy()
  })
})
