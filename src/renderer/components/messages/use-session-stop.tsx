import { useEffect, useMemo, useState } from 'react'
import type { ApiMessageOrBoundary } from '@shared/lib/types/api'
import { useInterruptSession } from '@renderer/hooks/use-messages'
import type { useWaitedOnAgentCalls } from '@renderer/hooks/use-waited-on-agent-calls'
import { labelBackgroundTasks, type BackgroundTaskRef } from '@renderer/lib/background-task-label'
import { StopSessionDialog } from './stop-session-dialog'

interface StopOptions {
  sessionId: string | null
  agentSlug: string
  messages?: readonly ApiMessageOrBoundary[]
  backgroundTasks: readonly BackgroundTaskRef[]
  isActive: boolean
  isWaitingOnTasks: boolean
  waits?: ReturnType<typeof useWaitedOnAgentCalls>
}

export function useSessionStop({
  sessionId, agentSlug, messages, backgroundTasks, isActive, isWaitingOnTasks, waits = [],
}: StopOptions) {
  const interruptSession = useInterruptSession()
  // Idle on its waits is waiting in the background, as on its tasks.
  const isWaitingBackground = isWaitingOnTasks || (!isActive && waits.length > 0)
  const [stopDialogOpen, setStopDialogOpen] = useState(false)
  const stopDialogTasks = useMemo(
    () => (stopDialogOpen ? [
      ...labelBackgroundTasks(backgroundTasks, messages),
      ...waits.map((call) => ({ taskId: call.wait.id, startedAt: Date.parse(call.wait.openedAt), title: call.name, detail: call.prompt || null, isWait: true })),
    ] : []),
    [stopDialogOpen, backgroundTasks, messages, waits]
  )
  // The tasks and waits can end while the question is open; with none left
  // there is nothing to decide, and the next Stop goes straight through.
  useEffect(() => {
    if (stopDialogOpen && backgroundTasks.length === 0 && waits.length === 0) setStopDialogOpen(false)
  }, [stopDialogOpen, backgroundTasks.length, waits.length])

  const runInterrupt = async (scope: 'turn' | 'all') => {
    if (!sessionId || interruptSession.isPending) return
    try {
      await interruptSession.mutateAsync({ sessionId, agentSlug, scope })
    } catch (error) {
      console.error('Failed to interrupt session:', error)
    }
  }

  // Stop ends the response. Background tasks and waits are the user's call:
  // with any open, ask whether they go too, instead of ending them silently.
  const handleInterrupt = () => {
    if (!sessionId || interruptSession.isPending) return
    if (backgroundTasks.length > 0 || waits.length > 0) {
      setStopDialogOpen(true)
      return
    }
    void runInterrupt('turn')
  }

  return {
    isWaitingBackground,
    isInterrupting: interruptSession.isPending,
    handleInterrupt,
    dialog: (
      <StopSessionDialog
        open={stopDialogOpen}
        onOpenChange={setStopDialogOpen}
        tasks={stopDialogTasks}
        // Waiting on background work means the response already ended; the
        // only thing left to stop is the tasks themselves.
        turnInProgress={!isWaitingBackground}
        onStopTurn={() => { setStopDialogOpen(false); void runInterrupt('turn') }}
        onStopAll={() => { setStopDialogOpen(false); void runInterrupt('all') }}
      />
    ),
  }
}
