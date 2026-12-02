import { useId, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Download, Loader2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { DetailCard } from '@renderer/components/triggers/detail-card'
import { useAgent } from '@renderer/hooks/use-agents'
import { useAgentIntegrationSetup, useCreateAgentIntegration, useUpdateAgentIntegration } from '@renderer/hooks/use-agent-integrations'
import { useWebhookRelay } from '@renderer/hooks/use-webhook-relay'
import { saveBlob } from '@renderer/lib/download'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { teamsIdentitySchema, type TeamsConfig } from '@shared/lib/chat-integrations/config-schema'
import { publicTeamsDelivery } from '@shared/lib/chat-integrations/public'
import { teamsPackageVersionSchema } from '@shared/lib/chat-integrations/teams-manifest'
import { ChatSetupBehavior, DEFAULT_CHAT_SETUP_BEHAVIOR, SETTINGS_STEP_LABEL, SETTINGS_STEP_SUBTITLE } from './chat-setup-behavior'
import { IntegrationSetupAdvanced, IntegrationSetupFeedback, IntegrationSetupField, IntegrationSetupNote, IntegrationSetupToggle } from './integration-setup-layout'
import { IntegrationSetupWizard, IntegrationSetupWizardLink } from './integration-setup-wizard'
import { useIntegrationSetupName } from './use-integration-setup-name'
import { teamsAppIconFields, teamsAppPackage, type TeamsPackageAgent } from './teams-app-package'
import { TeamsSetupGuide } from './teams-setup-guide'
import type { IntegrationSetupProps } from './setup-types'

const { appId: appIdSchema, tenantId: tenantIdSchema } = teamsIdentitySchema.shape
const ENTRA_URL = 'https://entra.microsoft.com/'
const BOT_MANAGEMENT_URL = 'https://dev.teams.microsoft.com/tools/bots'
const TEAMS_URL = 'https://teams.microsoft.com/'
const TEAMS_ADMIN_URL = 'https://admin.teams.microsoft.com/policies/manage-apps'
type DeliveryMode = TeamsConfig['deliveryMode']

/** The URL Teams posts to, read-only with a copy button inside the field. */
function Endpoint({ url, id }: { url: string; id: string }) {
  const [copied, setCopied] = useState(false)
  return <IntegrationSetupField id={id} label="Messaging endpoint" value={url} readOnly data-testid="teams-messaging-endpoint"
    onFocus={event => event.currentTarget.select()}
    action={{ label: copied ? 'Copied' : 'Copy', onClick: () => void navigator.clipboard.writeText(url).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }) }} />
}

/** The Teams app (a ZIP with its manifest and icons) to upload in Teams. */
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
      setError(err instanceof Error ? err.message : 'Could not create the Teams app')
    } finally { setBusy(false) }
  }
  return <div className="space-y-2">
    {canUpdate && <div className="max-w-72">
      <IntegrationSetupField id={versionId} label="App version" value={version} onChange={event => setVersion(event.target.value)}
        aria-invalid={!versionCheck.success}
        hint={versionCheck.success ? 'Raise it to update the name or icon of an installed app.' : <span className="text-destructive">{versionCheck.error.issues[0].message}</span>} />
    </div>}
    <Button type="button" variant="outline" size="sm" disabled={!agent || !appIdSchema.safeParse(appId).success || !name.trim() || !versionCheck.success || busy} onClick={download}>
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Download app
    </Button>
    {error && <IntegrationSetupFeedback state="error">{error}</IntegrationSetupFeedback>}
  </div>
}

/** Where the bot is told how to reach this agent. */
function deliveryInstruction(mode: DeliveryMode, botUrl: string) {
  return <>Open <strong>Configure → Delivery method</strong> in <IntegrationSetupWizardLink href={botUrl}>Bot management</IntegrationSetupWizardLink>. {mode === 'socket'
    ? <>Choose <strong>Socket mode</strong> and save. Microsoft supports this mode for development and testing.</>
    : <>Choose <strong>HTTPS endpoint</strong>, paste this URL and save.</>}</>
}

function InstallInstructions() {
  return <div className="space-y-3 text-sm">
    <p>Open <strong>Store</strong> (or <strong>Apps</strong>) in <IntegrationSetupWizardLink href={TEAMS_URL}>Teams</IntegrationSetupWizardLink>. Upload the ZIP, then select <strong>Add</strong> on the app’s details.</p>
    <TeamsSetupGuide kind="install" />
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">Installing through a Teams admin</summary>
      <p className="pt-2">If Teams only offers your org’s app catalog, an admin can upload there or you can choose <strong>Submit an app to your org</strong> for approval.</p>
      <p className="pt-2">Admins can also upload in the <IntegrationSetupWizardLink href={TEAMS_ADMIN_URL}>Teams admin center</IntegrationSetupWizardLink> under <strong>Teams apps → Manage apps → Upload new app</strong>. Once published, find the agent under <strong>Built for your org</strong> in Teams and click <strong>Add</strong>.</p>
    </details>
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">Chats, channels, and files</summary>
      <p className="pt-2">Select <strong>Open</strong> for a personal chat. For a group chat or channel, choose it and select <strong>Go</strong>. @mention the agent in each shared message or reply.</p>
      <p className="pt-2">For a private or shared channel, add the app to the host team first, then to the channel. Channel file links require access in Gamut. Use a personal chat in the registered tenant for file transfers.</p>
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

/**
 * Teams' setup, in Slack's shape: create the bot, paste what it gives you one
 * thing at a time, connect, then point the bot here and add the app to Teams.
 * With the host's webhook relay, Teams posts to an HTTPS endpoint (recommended):
 * messages sent while the agent is offline wait for it. Otherwise, or by
 * choice, the bot uses Socket mode.
 */
function TeamsManualSetup({ agentSlug, initial, onClose, onIntegrationCreated }: IntegrationSetupProps) {
  const navigate = useNavigate()
  const { data: agent } = useAgent(agentSlug)
  const relay = useWebhookRelay()
  const create = useCreateAgentIntegration()
  const [saved, setSaved] = useState<PublicAgentIntegration | null>(null)
  const name = useIntegrationSetupName(agent?.name || 'Gamut agent', initial?.name, 100)
  const [step, setStep] = useState(0)
  const [appId, setAppId] = useState('')
  const [clientSecret, setSecret] = useState('')
  const [tenantId, setTenantId] = useState('')
  const [behavior, setBehavior] = useState(DEFAULT_CHAT_SETUP_BEHAVIOR)
  const [webhooks, setWebhooks] = useState(true)
  const [error, setError] = useState('')
  const parsedAppId = appIdSchema.safeParse(appId).data
  const botUrl = parsedAppId ? `${BOT_MANAGEMENT_URL}/${parsedAppId}` : BOT_MANAGEMENT_URL
  const delivery = saved ? publicTeamsDelivery(saved) : undefined
  // A relay that can't be read means Socket mode, as in Slack's setup.
  const relayAvailable = relay.data?.available === true && !relay.isError
  const mode: DeliveryMode = delivery?.deliveryMode ?? (relayAvailable && webhooks ? 'https' : 'socket')
  const locked = !!saved || create.isPending

  const connect = async () => {
    if (locked) return
    setError('')
    const fail = (at: number, message: string) => { setStep(at); setError(message) }
    if (!parsedAppId) return fail(1, 'That doesn’t look like a Bot ID. Copy it again from Bot management.')
    if (!clientSecret.trim()) return fail(2, 'Paste the client secret.')
    if (!tenantIdSchema.safeParse(tenantId).success) return fail(3, 'That doesn’t look like a tenant ID. Copy it again from Microsoft Entra.')
    try {
      const identity = teamsIdentitySchema.parse({ tenantId, appId })
      const row = await create.mutateAsync({ agentSlug, provider: 'teams', name: name.override,
        config: { ...identity, clientSecret: clientSecret.trim(), deliveryMode: mode },
        showToolCalls: behavior.showToolCalls, sessionTimeout: behavior.sessionTimeout })
      setSecret('')
      setSaved(row)
      setStep(5)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not connect Teams')
    }
  }

  const finish = () => {
    if (!saved) return
    onClose()
    if (onIntegrationCreated) onIntegrationCreated(saved.id)
    else void navigate({ to: '/agents/$slug/chat/$integrationId', params: { slug: agentSlug, integrationId: saved.id } })
  }

  const endpoint = delivery?.messagingEndpoint
  return <IntegrationSetupWizard provider="teams" label="Microsoft Teams" description="Chat with this agent in Teams, or mention it in channels."
    step={step} onStepChange={next => { if (!create.isPending) { setStep(next); setError('') } }} complete={!!saved}
    feedback={error && <IntegrationSetupFeedback state="error">{error}</IntegrationSetupFeedback>}
    steps={[
      {
        label: 'Create the bot',
        subtitle: <>In <IntegrationSetupWizardLink href={BOT_MANAGEMENT_URL}>Bot management</IntegrationSetupWizardLink>, find <strong>Teams-managed bots</strong>, click <strong>New bot</strong>, and give it this name.</>,
        content: <>
          <IntegrationSetupField id="teams-name" label="App name" {...name.input} disabled={locked} />
          {(relayAvailable || saved) && <IntegrationSetupAdvanced flush>
            <IntegrationSetupToggle id="teams-webhooks-choice" testId="teams-webhooks-choice" label="Use webhooks (recommended)"
              description="Webhooks deliver messages sent while the agent is offline. Socket mode (preview) is for development and testing and misses those messages."
              checked={mode === 'https'} onCheckedChange={setWebhooks} disabled={locked} />
          </IntegrationSetupAdvanced>}
        </>,
      },
      {
        label: 'Paste the Bot ID',
        subtitle: <>From <strong>Configure</strong>, select <IntegrationSetupWizardLink href={BOT_MANAGEMENT_URL}>Bots</IntegrationSetupWizardLink> in the breadcrumb. Copy the <strong>Bot ID</strong> beside your bot’s name.</>,
        content: <>
          {step === 1 && <TeamsSetupGuide kind="bot-id" />}
          <IntegrationSetupField id="teams-app-id" label="Bot ID" value={appId} onChange={event => setAppId(event.target.value)}
            placeholder="Paste Bot ID" autoComplete="off" spellCheck={false} disabled={locked} />
          {parsedAppId && !saved && <PackageDownload agent={agent} appId={parsedAppId} name={name.effective} />}
        </>,
      },
      {
        label: 'Paste the secret',
        subtitle: <>Open your bot in the <IntegrationSetupWizardLink href={botUrl}>Teams Developer Portal</IntegrationSetupWizardLink>. Under <strong>Client secrets</strong>, add a secret and copy its <strong>value</strong>.</>,
        content: <>
          {step === 2 && <TeamsSetupGuide kind="secret" />}
          <IntegrationSetupField id="teams-client-secret" label="Client secret" type="password" value={clientSecret} onChange={event => setSecret(event.target.value)}
            placeholder="Paste client secret" autoComplete="new-password" disabled={locked} />
        </>,
      },
      {
        label: 'Paste the tenant ID',
        subtitle: <>In the <IntegrationSetupWizardLink href={ENTRA_URL}>Microsoft Entra admin center</IntegrationSetupWizardLink>, open <strong>Entra ID → Overview</strong> and copy the <strong>Tenant ID</strong>.</>,
        content: <>
          {step === 3 && <TeamsSetupGuide kind="tenant" />}
          <IntegrationSetupField id="teams-tenant-id" label="Tenant ID" value={tenantId} onChange={event => setTenantId(event.target.value)}
            placeholder="Paste tenant ID" autoComplete="off" spellCheck={false} disabled={locked} />
        </>,
      },
      {
        label: SETTINGS_STEP_LABEL,
        subtitle: SETTINGS_STEP_SUBTITLE,
        content: <>
          <ChatSetupBehavior provider="teams" value={behavior} onChange={setBehavior} disabled={locked} />
          {!saved && !relayAvailable && <IntegrationSetupNote>{relay.isPending ? 'Checking the webhook relay. Connecting now uses Socket mode (preview).'
            : relay.isError ? 'Gamut couldn’t verify the webhook relay. Connecting now uses Socket mode (preview).'
            : 'Without a connected webhook relay, this bot uses Socket mode (preview).'}</IntegrationSetupNote>}
        </>,
        action: saved ? undefined : { label: 'Connect', busyLabel: 'Connecting…', busy: create.isPending, onClick: () => void connect() },
      },
      {
        label: mode === 'socket' ? 'Turn on Socket mode' : 'Set the endpoint',
        disabled: !saved,
        subtitle: deliveryInstruction(mode, botUrl),
        content: saved && <>
          <IntegrationSetupFeedback state="success">Credentials saved for {saved.name || name.effective}.</IntegrationSetupFeedback>
          {step === 5 && <TeamsSetupGuide kind={mode} />}
          {mode === 'https' && (endpoint ? <Endpoint id="teams-setup-endpoint" url={endpoint} />
            : <IntegrationSetupNote>Connect the Gamut webhook relay to get this URL.</IntegrationSetupNote>)}
        </>,
      },
      {
        label: 'Add to Teams',
        disabled: !saved,
        subtitle: <>Download the Teams app package.</>,
        content: saved && <>
          <PackageDownload agent={agent} name={saved.name || name.effective} appId={delivery?.appId ?? appId.trim()} />
          {step === 6 && <InstallInstructions />}
        </>,
      },
    ]}
    finish={{ label: 'Done', disabled: !saved, onClick: finish }}
  />
}

export function TeamsConnectionSettings({ integration }: { integration: PublicAgentIntegration }) {
  const { data: agent } = useAgent(integration.agentSlug)
  const teams = publicTeamsDelivery(integration)
  const [secret, setSecret] = useState('')
  const [showInstructions, setShowInstructions] = useState(false)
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

  return <DetailCard label="Teams App">
    <div className="space-y-4 text-sm">
      <dl className="space-y-2 text-xs">
        <div><dt className="text-muted-foreground">Bot ID</dt><dd className="break-all font-mono">{teams.appId}</dd></div>
        <div><dt className="text-muted-foreground">Tenant ID</dt><dd className="break-all font-mono">{teams.tenantId}</dd></div>
      </dl>
      {teams.deliveryMode === 'socket' ? <p className="text-xs text-muted-foreground">Uses Socket mode (preview).</p> :
        teams.messagingEndpoint ? <Endpoint id="teams-settings-endpoint" url={teams.messagingEndpoint} /> : <p className="text-xs text-muted-foreground">Connect the Gamut webhook relay and reconnect this integration to get its messaging endpoint.</p>}
      <PackageDownload agent={agent} appId={teams.appId} name={integration.name || agent?.name || 'Gamut agent'} canUpdate />
      <details onToggle={event => setShowInstructions(event.currentTarget.open)}>
        <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">Installation instructions</summary>
        {showInstructions && <div className="space-y-3 pt-2">
          <p>{deliveryInstruction(teams.deliveryMode, `${BOT_MANAGEMENT_URL}/${teams.appId}`)}</p>
          <TeamsSetupGuide kind={teams.deliveryMode} />
          <InstallInstructions />
        </div>}
      </details>
      <details><summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">Replace client secret</summary>
        <form className="space-y-2 pt-2" onSubmit={async event => {
          event.preventDefault()
          if (!secret.trim() || update.isPending) return
          try {
            await update.mutateAsync({ id: integration.id, config: { clientSecret: secret.trim() } })
            setSecret('')
          } catch { /* The mutation exposes its error below. */ }
        }}>
          <IntegrationSetupField id="teams-replacement-secret" label="New client secret" type="password" autoComplete="new-password" placeholder="Paste client secret" value={secret} onChange={event => { update.reset(); setSecret(event.target.value) }} required />
          <Button size="sm" variant="outline" type="submit" disabled={!secret.trim() || update.isPending}>Save new secret</Button>
          {update.isError && <IntegrationSetupFeedback state="error">{update.error.message}</IntegrationSetupFeedback>}
          {update.isSuccess && <IntegrationSetupFeedback state="success">Client secret updated.</IntegrationSetupFeedback>}
        </form>
      </details>
    </div>
  </DetailCard>
}
