import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { BrainChange, CloudBrainDiscovery } from '@shared/lib/config/cloud-team-brain-schema'
import { useTeamBrain } from '@renderer/lib/team-brain/team-brain-store'
import { useIsOnline } from '@renderer/context/connectivity-context'
import { canUseHostFeatures } from '@renderer/lib/capabilities'
import { usePlatformAuthStatus } from './use-platform-auth'
import { cloudAgentsPageUrl } from './use-target-switch'

export function offersCloudTeamBrain() {
  return canUseHostFeatures() && !!window.electronAPI?.cloudTeamBrain
}

function bridge() {
  if (!offersCloudTeamBrain()) throw new Error('Open Team Brain on this computer.')
  return window.electronAPI!.cloudTeamBrain!
}

export type CloudTeamBrainLookup = (CloudBrainDiscovery | { state: 'checking' | 'signed-out' }) & {
  platformPage: string | null
  checkAgain: () => void
}

export function useCloudTeamBrain(enabled: boolean): CloudTeamBrainLookup {
  const auth = usePlatformAuthStatus()
  const platform = auth.data
  const online = useIsOnline()
  const canAsk = enabled && offersCloudTeamBrain() && !!platform?.connected && online
  const lookup = useQuery({
    queryKey: ['cloud-brain-discovery', platform?.orgId, platform?.memberId],
    enabled: canAsk,
    queryFn: () => bridge().discover(),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  })
  const answer = (): CloudBrainDiscovery | { state: 'checking' | 'signed-out' } => {
    if (auth.isError) return { state: 'unreachable' }
    if (auth.isPending) return { state: 'checking' }
    if (!platform?.connected) return { state: 'signed-out' }
    if (!online || lookup.isError) return { state: 'unreachable' }
    if (!canAsk || lookup.isFetching || !lookup.data) return { state: 'checking' }
    return lookup.data
  }
  return {
    ...answer(),
    platformPage: cloudAgentsPageUrl(platform),
    checkAgain: () => {
      if (auth.isError) void auth.refetch()
      else if (canAsk) void lookup.refetch()
    },
  }
}

const KEY = ['cloud-brain-connection']

/** Local IPC only. Reading a saved connection never wakes the workspace. */
export function useCloudBrainConnection() {
  const auth = usePlatformAuthStatus()
  const platform = auth.data
  const desktop = offersCloudTeamBrain()
  const enabled = desktop && !!platform?.connected
  const query = useQuery({
    queryKey: [...KEY, platform?.orgId, platform?.memberId],
    enabled,
    queryFn: () => bridge().read(),
    networkMode: 'always',
    gcTime: 0,
    retry: false,
  })
  return {
    data: enabled ? query.data : null,
    isPending: desktop && (auth.isPending || (enabled && query.isPending)),
    isError: desktop && (auth.isError || (enabled && query.isError)),
    refetch: auth.isError ? auth.refetch : query.refetch,
  }
}

export function useChangeCloudBrain() {
  const client = useQueryClient()
  const { close } = useTeamBrain()
  return useMutation({
    mutationFn: async (request: BrainChange) => {
      try {
        return await bridge().change(request)
      } catch (error) {
        // Electron wraps a rejected IPC call with its internal channel and exception type.
        if (!(error instanceof Error)) throw error
        throw new Error(error.message.replace(/^Error invoking remote method 'cloud-team-brain': (?:\w+Error|Error): /, ''))
      }
    },
    networkMode: 'always',
    meta: { skipGlobalErrorToast: true },
    onSuccess: (_, request) => { if (request.action === 'connect') close() },
    onSettled: async () => {
      await Promise.all([KEY, ['mounts'], ['team-brain-setup']].map(queryKey => client.invalidateQueries({ queryKey })))
    },
  })
}
