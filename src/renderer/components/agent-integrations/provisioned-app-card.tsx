import { useEffect, useState } from 'react'
import { ExternalLink, Loader2 } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@renderer/components/ui/button'
import { DetailCard } from '@renderer/components/triggers/detail-card'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { useAgent } from '@renderer/hooks/use-agents'
import { agentIntegrationKeys, useAuthorizeAgentIntegration, useRefreshAppPublication, useUpdateProvisionedApp } from '@renderer/hooks/use-agent-integrations'
import { useLoginWindow } from '@renderer/hooks/use-login-window'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { IntegrationSetupFeedback, IntegrationSetupField } from './integration-setup-layout'
import type { IntegrationSetupProvider } from './setup-types'
import { agentAppIconBase64 } from './agent-app-icon'

/** Starts the install of an installation's provisioned app in a login window; resolves once it is open. */
export function useInstallProvisionedApp(integration: Pick<PublicAgentIntegration, 'id' | 'agentSlug'> | null) {
  const authorize = useAuthorizeAgentIntegration()
  const login = useLoginWindow()
  const install = async () => {
    if (!integration) return
    await login.open(async () => (await authorize.mutateAsync({ id: integration.id, agentSlug: integration.agentSlug, config: {} })).url)
  }
  return { install, waiting: login.waiting, busy: authorize.isPending, close: login.close }
}

/**
 * The app a team directory created for this installation, whatever the
 * provider: finish its install, rename it (name and handle), give it the
 * agent's avatar as its icon.
 */
export function ProvisionedAppCard({ integration, provider }: {
  integration: PublicAgentIntegration
  provider: Pick<IntegrationSetupProvider, 'label' | 'appIconFields'>
}) {
  const app = integration.provisionedApp
  const { data: agent } = useAgent(integration.agentSlug)
  const update = useUpdateProvisionedApp()
  const refresh = useRefreshAppPublication()
  const queryClient = useQueryClient()
  const { install, waiting, busy, close } = useInstallProvisionedApp(integration)
  const [name, setName] = useState(app?.name ?? '')
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  useEffect(() => setName(app?.name ?? ''), [app?.name])
  // The install finished in the other window.
  useEffect(() => { if (app?.installed) close() }, [app?.installed, close])
  if (!app) return null

  const run = async (action: () => Promise<unknown>, success: string) => {
    setError(null); setDone(null)
    try {
      await action()
      setDone(success)
      void queryClient.invalidateQueries({ queryKey: agentIntegrationKeys.lists(integration.agentSlug) })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update the app')
    }
  }
  const rename = () => run(() => update.mutateAsync({ id: integration.id, agentSlug: integration.agentSlug, name: name.trim() }), 'Renamed')
  const setIcon = () => run(async () => {
    if (!agent?.avatar) throw new Error('This agent has no avatar')
    const icons = provider.appIconFields ? await provider.appIconFields(agent) : { icon: await agentAppIconBase64(agent) }
    await update.mutateAsync({ id: integration.id, agentSlug: integration.agentSlug, ...icons })
  }, 'Icon updated')
  const pendingPublication = app.installMode === 'external' && app.publicationStatus !== 'published'
  const catalogStatus = {
    submitted: `Pending admin approval in the ${provider.label} app catalog.`,
    rejected: `The ${provider.label} app catalog rejected this app.`,
    published: `Published to the ${provider.label} app catalog.`,
  }

  return <DetailCard label="App">
    <div className="space-y-3 text-sm" data-testid="provisioned-app-card">
      {app.workloadStatus && <div className="space-y-2">
        <p>{app.workloadStatus === 'onboarding' ? `${provider.label} is setting up this agent.`
          : app.workloadStatus === 'disabled' ? `${provider.label} disabled this agent.`
          : app.workloadStatus === 'deleted' ? `${provider.label} deleted this agent.`
          : app.roundTripVerified ? `Ready · Reply verified in ${provider.label}.` : `Send this agent a message in ${provider.label} to verify its first reply.`}</p>
        {app.workloadStatus === 'enabled' && !app.roundTripVerified && <p className="text-xs text-muted-foreground">The agent can take longer to appear in {provider.label} people search. You can open its chat directly.</p>}
        {app.workloadStatus === 'enabled' && <Button size="sm" variant="outline" disabled={busy}
          onClick={() => void install().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Could not open agent chat'))}>
          Open agent chat<ExternalLink className="h-3 w-3" />
        </Button>}
      </div>}
      {app.installMode === 'external' && !app.workloadStatus && <div className="space-y-2">
        <p>{app.publicationStatus ? catalogStatus[app.publicationStatus] : 'Publication status is unavailable.'}</p>
        {pendingPublication && <Button size="sm" variant="outline" disabled={refresh.isPending}
          onClick={() => void run(() => refresh.mutateAsync(integration.id), 'Publication status checked')}>Check publication status</Button>}
        {app.installed && <p>{app.roundTripVerified ? `Installed · Reply verified in ${provider.label}` : `Installed · Send a message in ${provider.label} to verify the first reply.`}</p>}
      </div>}
      {!app.installed && !pendingPublication && !app.workloadStatus && <>
        <p>This agent’s app is created. Install it to your workspace to connect.</p>
        <Button size="sm" disabled={busy} onClick={() => void install().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Could not start the install'))} data-testid="provisioned-app-finish-install">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}Finish install
        </Button>
        {waiting && <IntegrationSetupFeedback state="pending">Approve the install in the window that opened. This page updates when it’s done.</IntegrationSetupFeedback>}
      </>}
      {app.installed && <>
        <IntegrationSetupField id={`app-name-${integration.id}`} label={app.workloadStatus ? `Agent name in ${provider.label}` : "App name and handle"} value={name} maxLength={35}
          onChange={(event) => { setName(event.target.value); setDone(null) }} />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={update.isPending || !name.trim() || name.trim() === app.name} onClick={() => void rename()} data-testid="provisioned-app-rename">
            Rename
          </Button>
          {agent?.avatar && (
            <Button size="sm" variant="outline" className="gap-1.5" disabled={update.isPending} onClick={() => void setIcon()} data-testid="provisioned-app-icon">
              <AgentAvatar agent={agent} size={14} />{app.iconSet ? 'Update icon' : 'Set icon'}
            </Button>
          )}
          {update.isPending && <Loader2 className="h-4 w-4 animate-spin self-center text-muted-foreground" />}
        </div>
        {!app.iconSet && agent?.avatar && <p className="text-xs text-muted-foreground">The app doesn’t show this agent’s avatar yet.</p>}
      </>}
      {app.settingsUrl && (
        <a className="inline-flex items-center gap-1 text-xs text-primary hover:underline" href={app.settingsUrl} target="_blank" rel="noreferrer">
          App settings<ExternalLink className="h-3 w-3" />
        </a>
      )}
      {done && <IntegrationSetupFeedback state="success">{done}</IntegrationSetupFeedback>}
      {error && <IntegrationSetupFeedback state="error">{error}</IntegrationSetupFeedback>}
    </div>
  </DetailCard>
}
