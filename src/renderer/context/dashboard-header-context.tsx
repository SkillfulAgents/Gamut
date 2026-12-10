import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'

export interface DashboardHeaderRegistration {
  agentSlug: string
  dashboardSlug: string
  dashboardName: string
  /** Start mutations owned by the dashboard view, outside AgentShell. */
  isAgentStarting?: boolean
  actions: {
    onOpenExternal: () => void
    onRefresh: () => void
    onAddToDock?: () => void
    refreshState: 'idle' | 'loading' | 'refreshing'
    /**
     * Comment mode, for people who can start sessions on the agent. For
     * someone who cannot (a Viewer) the same gesture raises a `request` that
     * the agent's owner approves first.
     */
    comment?: {
      kind: 'comment' | 'request'
      onToggle: () => void
      /** `opening`: capturing the frame; `sending`: the comment is on its way. */
      state: 'idle' | 'opening' | 'open' | 'sending'
      /** The dashboard isn't up yet, so there is nothing to comment on. */
      disabled?: boolean
    }
    /**
     * The agent is drawn on this dashboard (at the element it works on, or on
     * what it changed): a switch that hides it for this person, in this browser.
     */
    agentOnDashboard?: {
      hidden: boolean
      onToggle: () => void
    }
    /**
     * Teammates' cursors are shared on this dashboard: a switch that hides
     * theirs for this person, in this browser. Their own is still shown to others.
     */
    teammateCursors?: {
      hidden: boolean
      onToggle: () => void
    }
  } | null
}

interface DashboardHeaderContextValue {
  registration: DashboardHeaderRegistration | null
  setRegistration: React.Dispatch<React.SetStateAction<DashboardHeaderRegistration | null>>
}

const DashboardHeaderContext = createContext<DashboardHeaderContextValue | null>(null)

/**
 * Bridges dashboard-owned state (notably the iframe refresh lifecycle) into the
 * persistent AgentShell header without making the shared layout own the iframe.
 */
export function DashboardHeaderProvider({ children }: { children: ReactNode }) {
  const [registration, setRegistration] = useState<DashboardHeaderRegistration | null>(null)
  const value = useMemo(
    () => ({ registration, setRegistration }),
    [registration],
  )

  return (
    <DashboardHeaderContext.Provider value={value}>
      {children}
    </DashboardHeaderContext.Provider>
  )
}

/** Registers the active dashboard's breadcrumb label and optional toolbar actions. */
export function useRegisterDashboardHeader(registration: DashboardHeaderRegistration) {
  const setRegistration = useContext(DashboardHeaderContext)?.setRegistration
  const registrationKey = `${registration.agentSlug}/${registration.dashboardSlug}`

  useLayoutEffect(() => {
    setRegistration?.(registration)
  }, [registration, setRegistration])

  useLayoutEffect(() => {
    return () => {
      setRegistration?.((current) => {
        if (!current) return null
        const currentKey = `${current.agentSlug}/${current.dashboardSlug}`
        return currentKey === registrationKey ? null : current
      })
    }
  }, [registrationKey, setRegistration])
}

/** Returns chrome only when it belongs to the currently rendered dashboard route. */
export function useDashboardHeader(
  agentSlug: string,
  dashboardSlug: string | null,
): DashboardHeaderRegistration | null {
  const registration = useContext(DashboardHeaderContext)?.registration ?? null
  if (
    !dashboardSlug
    || registration?.agentSlug !== agentSlug
    || registration.dashboardSlug !== dashboardSlug
  ) {
    return null
  }
  return registration
}
