import { useId, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Download, Loader2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { DetailCard } from '@renderer/components/triggers/detail-card'
import { useAgent } from '@renderer/hooks/use-agents'
import { useAgentIntegrationSetup, useCreateAgentIntegration, useUpdateAgentIntegration } from '@renderer/hooks/use-agent-integrations'
import { useWebhookRelay } from '@renderer/hooks/use-webhook-relay'
import { saveBlob } from '@renderer/lib/download'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { teamsIdentitySchema, type TeamsConfig } from '@shared/lib/chat-integrations/config-schema'
import { publicTeamsDelivery } from '@shared/lib/chat-integrations/public'
import { teamsPackageVersionSchema } from '@shared/lib/chat-integrations/teams-manifest'
import { IntegrationSetupChoices, IntegrationSetupFeedback, IntegrationSetupField, IntegrationSetupList, IntegrationSetupNote } from './integration-setup-layout'
import { IntegrationSetupWizard, IntegrationSetupWizardLink } from './integration-setup-wizard'
import { useIntegrationSetupName } from './use-integration-setup-name'
import { CopyTextButton } from './slack-delivery-card'
import { teamsAppIconFields, teamsAppPackage, type TeamsPackageAgent } from './teams-app-package'
import type { IntegrationSetupProps } from './setup-types'

const appIdSchema = teamsIdentitySchema.shape.appId
const ENTRA_URL = 'https://entra.microsoft.com/'
const BOT_MANAGEMENT_URL = 'https://dev.teams.microsoft.com/tools/bots'
const TEAMS_URL = 'https://teams.microsoft.com/'
const TEAMS_ADMIN_URL = 'https://admin.teams.microsoft.com/policies/manage-apps'
type DeliveryMode = TeamsConfig['deliveryMode']

function Endpoint({ url }: { url: string }) {
  return <div className="space-y-1.5">
    <p className="text-xs font-medium">Messaging endpoint</p>
    <p className="select-all break-all rounded-item border bg-background px-2 py-1.5 font-mono text-xs" data-testid="teams-messaging-endpoint">{url}</p>
    <CopyTextButton text={url} label="Copy endpoint" />
  </div>
}

function PackageDownload({ agent, appId, name, canUpdate }: {
  agent?: TeamsPackageAgent; appId: string; name: string; canUpdate?: boolean
}) {
  const versionId = useId()
  const [version, setVersion] = useState('1.0.0')
  const versionCheck = teamsPackageVersionSchema.safeParse(version)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const download = async () => {
    if (!agent || busy || !versionCheck.success) return
    setError('')
    setBusy(true)
    try {
      const blob = await teamsAppPackage(agent, appId, name, version)
      saveBlob(blob, `${agent.slug}-teams.zip`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the Teams app package')
    } finally { setBusy(false) }
  }
  return <div className="space-y-2">
    {agent && <div className="flex items-center gap-2">
      {agent.avatar && <AgentAvatar agent={agent} size={32} still />}
      <div className="min-w-0"><p className="truncate text-sm font-medium">{name}</p><p className="text-xs text-muted-foreground">Microsoft Teams app package</p></div>
    </div>}
    {canUpdate && <div className="max-w-72 space-y-1">
      <IntegrationSetupField id={versionId} label="Package version" value={version} onChange={event => setVersion(event.target.value)}
        aria-invalid={!versionCheck.success}
        hint={versionCheck.success ? 'Increase the version to update an installed app’s name or icon.' : <span className="text-destructive">{versionCheck.error.issues[0].message}</span>} />
    </div>}
    <Button type="button" variant="outline" size="sm" disabled={!agent || !appIdSchema.safeParse(appId).success || !name.trim() || !versionCheck.success || busy} onClick={download}>
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Download app package
    </Button>
    {error && <IntegrationSetupFeedback state="error">{error}</IntegrationSetupFeedback>}
  </div>
}

function ConfigureBot({ mode }: { mode: DeliveryMode }) {
  return <>In <IntegrationSetupWizardLink href={BOT_MANAGEMENT_URL}>Bot management</IntegrationSetupWizardLink>, select your bot and open <strong>Configure → Delivery method</strong>. {mode === 'socket'
    ? <>Select <strong>Socket mode</strong> and save.</>
    : <>Select <strong>HTTPS endpoint</strong>, paste the messaging endpoint, and save.</>}</>
}

function InstallInstructions() {
  return <div className="space-y-4">
    <IntegrationSetupList items={[
      <>In <IntegrationSetupWizardLink href={TEAMS_URL}>Teams</IntegrationSetupWizardLink>, click the <strong>square +</strong> in the far-left sidebar to open Apps.</>,
      <>Click the <strong>gear on the right</strong> of the apps panel to open <strong>Manage your apps</strong>.</>,
      <>Select <strong>Upload an app</strong> (under <strong>More options (…)</strong> if needed), then <strong>Upload a custom app</strong>. Choose the ZIP from Gamut.</>,
      <>On the app details screen, click <strong>Add</strong> below your agent’s name and the publisher <strong>Gamut</strong> to install the app.</>,
      <>Select <strong>Open</strong> for a personal chat. For a group chat or channel, choose it from the list and select <strong>Go</strong>. @mention the agent in each shared message or reply.</>,
    ]} />
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">Installing through a Teams admin</summary>
      <p className="pt-2">If custom uploads are unavailable, an admin can upload the ZIP in the <IntegrationSetupWizardLink href={TEAMS_ADMIN_URL}>Teams admin center</IntegrationSetupWizardLink> under <strong>Teams apps → Manage apps → Upload new app</strong>. Once published, open <strong>Apps → Built for your org</strong> in Teams, choose your agent, and click <strong>Add</strong>.</p>
    </details>
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">Private channels, shared channels, and files</summary>
      <p className="pt-2">Add the app to the host team and then to the channel. Channel members can @mention the agent there. Channel file links require access in Gamut. Use personal chat in the registered tenant for file transfers.</p>
    </details>
  </div>
}

export function TeamsSetup(props: IntegrationSetupProps) {
  const relay = useWebhookRelay()
  const setup = useAgentIntegrationSetup(props.agentSlug, 'teams')
  const [manual, setManual] = useState(false)
  const offer = setup.data?.provisioning
  if (!manual && !props.initial && relay.data?.available && !relay.isError) {
    if (setup.isPending) return <div role="status" className="p-8 text-sm">Checking Teams setup options…</div>
    if (offer) return <TeamsProvisionedSetup {...props} offer={offer} onManual={() => setManual(true)} />
  }
  return <TeamsManualSetup {...props} />
}

function TeamsProvisionedSetup({ agentSlug, offer, onManual, onIntegrationCreated, onClose }: IntegrationSetupProps & {
  offer: { directoryId: string; workspace: string; pendingRequestId?: string; needsReconnect?: boolean }
  onManual: () => void
}) {
  const navigate = useNavigate()
  const { data: agent } = useAgent(agentSlug)
  const create = useCreateAgentIntegration()
  const name = useIntegrationSetupName(agent?.name || 'Gamut agent', undefined, 30)
  const [requestId] = useState(() => crypto.randomUUID())
  const [error, setError] = useState('')
  const submit = async () => {
    if (!agent || create.isPending) return
    setError('')
    try {
      const icons = await teamsAppIconFields(agent)
      const row = await create.mutateAsync({
        provider: 'teams', agentSlug, name: name.override,
        config: { deliveryMode: 'https', provision: {
          directoryId: offer.directoryId, requestId: offer.pendingRequestId ?? requestId,
          name: name.effective, description: agent.description?.slice(0, 4000) || undefined, ...icons,
        } },
      })
      onClose()
      if (onIntegrationCreated) onIntegrationCreated(row.id)
      else void navigate({ to: '/agents/$slug/chat/$integrationId', params: { slug: agentSlug, integrationId: row.id } })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the Teams app.')
    }
  }
  return <IntegrationSetupWizard provider="teams" label="Microsoft Teams" testId="teams-provisioned-setup"
    description={`Create this agent’s Teams app in ${offer.workspace}.`}
    step={0} onStepChange={() => {}} steps={[{
      label: 'Create in Teams',
      subtitle: offer.needsReconnect ? 'Ask a workspace admin to reconnect Agent apps in Settings → Team Directory. Then resume this app.'
        : offer.pendingRequestId ? 'Resume the app that Gamut started creating in this directory.'
        : `Gamut creates a Teams app with this agent’s name and avatar in ${offer.workspace}.`,
      content: <IntegrationSetupField id="teams-app-name" label="App name in Teams" {...name.input} disabled={create.isPending || !!offer.pendingRequestId} />,
      secondary: { label: 'Set up manually', onClick: onManual, disabled: create.isPending },
      action: { label: offer.pendingRequestId ? 'Resume setup' : 'Create in Teams', busy: create.isPending,
        disabled: !agent || !!offer.needsReconnect, onClick: () => void submit() },
    }]} feedback={error && <IntegrationSetupFeedback state="error">{error}</IntegrationSetupFeedback>} />
}

function TeamsManualSetup({ agentSlug, initial, onClose, onIntegrationCreated }: IntegrationSetupProps) {
  const navigate = useNavigate()
  const { data: agent } = useAgent(agentSlug)
  const relay = useWebhookRelay()
  const create = useCreateAgentIntegration()
  const [saved, setSaved] = useState<PublicAgentIntegration | null>(null)
  const name = useIntegrationSetupName(agent?.name || 'Gamut agent', initial?.name, 100)
  const [step, setStep] = useState(0)
  const [tenantId, setTenantId] = useState('')
  const [appId, setAppId] = useState('')
  const [clientSecret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [chosenMode, setMode] = useState<DeliveryMode>()
  const parsedAppId = appIdSchema.safeParse(appId).data
  const delivery = saved ? publicTeamsDelivery(saved) : undefined
  const relayAvailable = relay.data?.available === true && !relay.isError
  const mode = delivery?.deliveryMode ?? (relayAvailable ? chosenMode ?? 'https' : 'socket')
  const relayStatusText = relay.isPending ? 'Checking webhook relay availability…'
    : relay.isError ? 'Gamut couldn’t verify webhook relay availability.'
    : 'HTTPS delivery requires a connected Gamut webhook relay.'
  const endpoint = delivery?.messagingEndpoint
  const locked = !!saved || create.isPending

  const save = async () => {
    if (locked) return
    setError('')
    const identity = teamsIdentitySchema.safeParse({ tenantId, appId })
    if (!identity.success) {
      setStep(parsedAppId ? 1 : 0)
      setError('Enter the Bot ID and directory (tenant) ID as UUIDs.')
      return
    }
    if (!clientSecret.trim()) {
      setStep(1)
      setError('Enter the client secret value.')
      return
    }
    try {
      const row = await create.mutateAsync({ agentSlug, provider: 'teams', name: name.override,
        config: { ...identity.data, clientSecret: clientSecret.trim(), deliveryMode: mode } })
      setSecret('')
      setSaved(row)
      setStep(3)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save Teams credentials')
    }
  }

  const finish = () => {
    if (!saved) return
    onClose()
    if (onIntegrationCreated) onIntegrationCreated(saved.id)
    else void navigate({ to: '/agents/$slug/chat/$integrationId', params: { slug: agentSlug, integrationId: saved.id } })
  }

  return <IntegrationSetupWizard provider="teams" label="Microsoft Teams" description="Message this agent in Teams or mention it in channels."
    step={step} onStepChange={next => { if (!create.isPending) { setStep(next); setError('') } }} complete={!!saved}
    feedback={error && <IntegrationSetupFeedback state="error">{error}</IntegrationSetupFeedback>}
    steps={[
      {
        label: 'Create the bot',
        lead: <IntegrationSetupField id="teams-name" label="App name in Teams" {...name.input} disabled={locked} />,
        subtitle: <>In the Teams Developer Portal, open <IntegrationSetupWizardLink href={BOT_MANAGEMENT_URL}>Tools → Bot management</IntegrationSetupWizardLink>. Under <strong>Teams-managed bots</strong>, select <strong>+ New bot</strong> and create it with the app name above.</>,
        content: <>
          <IntegrationSetupField id="teams-app-id" label="Bot ID" value={appId} onChange={event => setAppId(event.target.value)} autoComplete="off" spellCheck={false} disabled={locked}
            hint="From Configure, click Bots at the top. Copy the Bot Id next to your bot’s name. This is its application (client) ID in Microsoft Entra." />
          {parsedAppId && !saved && <PackageDownload agent={agent} appId={parsedAppId} name={name.effective} />}
        </>,
      },
      {
        label: 'Enter credentials',
        content: <div className="space-y-6 text-sm [&_legend]:mb-2 [&_legend]:text-muted-foreground [&_strong]:font-normal [&_strong]:text-foreground">
          <fieldset>
            <legend>In the <IntegrationSetupWizardLink href={ENTRA_URL}>Microsoft Entra admin center</IntegrationSetupWizardLink>, open <strong>Entra ID → Overview</strong> and copy the tenant ID.</legend>
            <IntegrationSetupField id="teams-tenant-id" label="Directory (tenant) ID" value={tenantId} onChange={event => setTenantId(event.target.value)} autoComplete="off" spellCheck={false} disabled={locked} />
          </fieldset>
          <fieldset>
            <legend>In the <IntegrationSetupWizardLink href={parsedAppId ? `${BOT_MANAGEMENT_URL}/${parsedAppId}` : BOT_MANAGEMENT_URL}>Teams Developer Portal</IntegrationSetupWizardLink>, open your bot’s <strong>Client secrets</strong>, create a secret, and copy its value.</legend>
            <IntegrationSetupField id="teams-client-secret" label="Client secret value" type="password" value={clientSecret} onChange={event => setSecret(event.target.value)} autoComplete="new-password" disabled={locked} />
          </fieldset>
        </div>,
      },
      {
        label: 'Choose delivery',
        subtitle: <>Choose how Teams delivers messages to the agent.</>,
        content: <>
          <IntegrationSetupChoices<DeliveryMode> label="Delivery method" value={mode} onChange={setMode} disabled={locked}
            options={[{ value: 'https', label: 'HTTPS endpoint', disabledReason: !saved && !relayAvailable ? relayStatusText : undefined },
              { value: 'socket', label: 'Socket mode (preview)' }]}
            details={mode === 'socket' ? 'For development and testing with a newly created bot. Gamut opens an outbound connection to Teams.' : 'For production. The Gamut webhook relay receives Teams messages while your workspace is offline.'} />
          {mode === 'https' && !saved && <IntegrationSetupNote>Save the credentials to generate this bot’s public messaging endpoint.</IntegrationSetupNote>}
        </>,
        action: saved ? undefined : { label: 'Save and continue', busy: create.isPending, busyLabel: 'Saving…', onClick: () => void save() },
      },
      {
        label: 'Configure the bot',
        disabled: !saved,
        subtitle: <ConfigureBot mode={delivery?.deliveryMode ?? mode} />,
        content: saved && <>
          <IntegrationSetupFeedback state="success">Credentials saved for {saved.name || name.effective}.</IntegrationSetupFeedback>
          {(delivery?.deliveryMode ?? mode) === 'https' && (endpoint ? <Endpoint url={endpoint} /> :
            <IntegrationSetupNote>Connect the Gamut webhook relay to receive messages.</IntegrationSetupNote>)}
        </>,
      },
      {
        label: 'Install in Teams',
        disabled: !saved,
        lead: saved && <PackageDownload agent={agent} name={saved.name || name.effective} appId={delivery?.appId ?? appId.trim()} />,
        content: <InstallInstructions />,
      },
    ]}
    finish={{ label: 'Done', disabled: !saved, onClick: finish }}
  />
}

export function TeamsConnectionSettings({ integration }: { integration: PublicAgentIntegration }) {
  const { data: agent } = useAgent(integration.agentSlug)
  const teams = publicTeamsDelivery(integration)
  const [secret, setSecret] = useState('')
  const update = useUpdateAgentIntegration()
  if (!teams) return null
  if (teams.factory) return <DetailCard label="Agent Factory connection">
    <dl className="space-y-2 text-xs" data-testid="teams-factory-identity">
      {Object.entries({ 'Directory (tenant) ID': teams.tenantId, 'Blueprint application (client) ID': teams.factory.blueprintId,
        'Agent identity client ID': teams.appId, 'Agent identity object ID': teams.factory.agentPrincipalId, 'Agentic User object ID': teams.factory.agentUserId }).map(([label, value]) =>
        <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="break-all font-mono">{value}</dd></div>)}
    </dl>
    <p className="mt-2 text-xs text-muted-foreground">Removing this integration deletes the Agentic User. An administrator can also retire its agent identity in Microsoft Entra using the agent identity object ID.</p>
  </DetailCard>
  if (integration.provisionedApp) return null

  return <DetailCard label="Teams app connection">
    <div className="space-y-4 text-sm">
      <dl className="space-y-2 text-xs">
        <div><dt className="text-muted-foreground">Directory (tenant) ID</dt><dd className="break-all font-mono">{teams.tenantId}</dd></div>
        <div><dt className="text-muted-foreground">Bot ID</dt><dd className="break-all font-mono">{teams.appId}</dd></div>
      </dl>
      {teams.deliveryMode === 'socket' ? <p className="text-xs text-muted-foreground">Delivery method · Socket mode (preview)</p> :
        teams.messagingEndpoint ? <Endpoint url={teams.messagingEndpoint} /> : <p className="text-xs text-muted-foreground">Connect the Gamut webhook relay and reconnect this integration to get its messaging endpoint.</p>}
      <PackageDownload agent={agent} appId={teams.appId} name={integration.name || agent?.name || 'Gamut agent'} canUpdate />
      <details><summary className="cursor-pointer font-medium">Installation instructions</summary>
        <div className="space-y-3 pt-2"><p><ConfigureBot mode={teams.deliveryMode} /></p><InstallInstructions /></div>
      </details>
      <details><summary className="cursor-pointer font-medium">Replace client secret</summary>
        <form className="space-y-2 pt-2" onSubmit={async event => {
          event.preventDefault()
          if (!secret.trim() || update.isPending) return
          try {
            await update.mutateAsync({ id: integration.id, config: { clientSecret: secret.trim() } })
            setSecret('')
          } catch { /* The mutation exposes its error below. */ }
        }}>
          <IntegrationSetupField id="teams-replacement-secret" label="New client secret value" type="password" autoComplete="new-password" value={secret} onChange={event => { update.reset(); setSecret(event.target.value) }} required />
          <Button size="sm" variant="outline" type="submit" disabled={!secret.trim() || update.isPending}>Save new secret</Button>
          {update.isError && <IntegrationSetupFeedback state="error">{update.error.message}</IntegrationSetupFeedback>}
          {update.isSuccess && <IntegrationSetupFeedback state="success">Client secret updated.</IntegrationSetupFeedback>}
        </form>
      </details>
    </div>
  </DetailCard>
}
