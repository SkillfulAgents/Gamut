import { useId, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Download, Loader2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { DetailCard } from '@renderer/components/triggers/detail-card'
import { useAgent } from '@renderer/hooks/use-agents'
import { useCreateAgentIntegration, useUpdateAgentIntegration } from '@renderer/hooks/use-agent-integrations'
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
import { teamsAppPackage, type TeamsPackageAgent } from './teams-app-package'
import type { IntegrationSetupProps } from './setup-types'

const { appId: appIdSchema, tenantId: tenantIdSchema } = teamsIdentitySchema.shape
const ENTRA_URL = 'https://entra.microsoft.com/'
const BOT_MANAGEMENT_URL = 'https://dev.teams.microsoft.com/tools/bots'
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
function deliveryInstruction(mode: DeliveryMode) {
  return <>In <IntegrationSetupWizardLink href={BOT_MANAGEMENT_URL}>Bot management</IntegrationSetupWizardLink>, open your bot and go to <strong>Configure → Delivery method</strong>. {mode === 'socket'
    ? <>Choose <strong>Socket mode</strong> and save.</>
    : <>Choose <strong>HTTPS endpoint</strong>, paste this URL and save.</>}</>
}

const ADMIN_NOTE = <>Can’t upload apps? A Teams admin can add it in the <IntegrationSetupWizardLink href={TEAMS_ADMIN_URL}>Teams admin center</IntegrationSetupWizardLink>.</>

/**
 * Teams' setup, in Slack's shape: create the bot, paste what it gives you one
 * thing at a time, connect, then point the bot here and add the app to Teams.
 * With the host's webhook relay, Teams posts to an HTTPS endpoint (recommended):
 * messages sent while the agent is offline wait for it. Otherwise, or by
 * choice, the bot uses Socket mode.
 */
export function TeamsSetup({ agentSlug, initial, onClose, onIntegrationCreated }: IntegrationSetupProps) {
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
  const delivery = saved ? publicTeamsDelivery(saved) : undefined
  // A relay that can't be read means Socket mode, as in Slack's setup.
  const relayAvailable = relay.data?.available === true && !relay.isError
  const mode: DeliveryMode = delivery?.deliveryMode ?? (relayAvailable && webhooks ? 'https' : 'socket')
  const locked = !!saved || create.isPending

  const connect = async () => {
    if (locked) return
    setError('')
    const fail = (at: number, message: string) => { setStep(at); setError(message) }
    if (!appIdSchema.safeParse(appId).success) return fail(1, 'That doesn’t look like a Bot ID. Copy it again from Bot management.')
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
        subtitle: <>Sign in to the Teams Developer Portal first. In <IntegrationSetupWizardLink href={BOT_MANAGEMENT_URL}>Bot management</IntegrationSetupWizardLink>, click <strong>New bot</strong> and give it this name.</>,
        content: <>
          <IntegrationSetupField id="teams-name" label="App name" {...name.input} disabled={locked} />
          {relayAvailable && <IntegrationSetupAdvanced flush>
            <IntegrationSetupToggle id="teams-webhooks-choice" testId="teams-webhooks-choice" label="Use webhooks (recommended)"
              description="Messages sent while this agent is offline arrive when it’s back. Without webhooks it uses Socket mode (preview) and misses them."
              checked={webhooks} onCheckedChange={setWebhooks} disabled={locked} />
          </IntegrationSetupAdvanced>}
        </>,
      },
      {
        label: 'Paste the Bot ID',
        subtitle: <>In <strong>Bot management</strong>, copy the <strong>Bot ID</strong> next to your bot’s name.</>,
        content: <IntegrationSetupField id="teams-app-id" label="Bot ID" value={appId} onChange={event => setAppId(event.target.value)}
          placeholder="Paste Bot ID" autoComplete="off" spellCheck={false} disabled={locked} />,
      },
      {
        label: 'Paste the secret',
        subtitle: <>Open your bot and go to <strong>Client secrets</strong>. Add a secret and copy its value.</>,
        content: <IntegrationSetupField id="teams-client-secret" label="Client secret" type="password" value={clientSecret} onChange={event => setSecret(event.target.value)}
          placeholder="Paste client secret" autoComplete="new-password" disabled={locked} />,
      },
      {
        label: 'Paste the tenant ID',
        subtitle: <>In the <IntegrationSetupWizardLink href={ENTRA_URL}>Microsoft Entra admin center</IntegrationSetupWizardLink>, go to <strong>Overview</strong> and copy the <strong>Tenant ID</strong>.</>,
        content: <IntegrationSetupField id="teams-tenant-id" label="Tenant ID" value={tenantId} onChange={event => setTenantId(event.target.value)}
          placeholder="Paste tenant ID" autoComplete="off" spellCheck={false} disabled={locked} />,
      },
      {
        label: SETTINGS_STEP_LABEL,
        subtitle: SETTINGS_STEP_SUBTITLE,
        content: <ChatSetupBehavior provider="teams" value={behavior} onChange={setBehavior} disabled={locked} />,
        action: saved ? undefined : { label: 'Connect', busyLabel: 'Connecting…', busy: create.isPending,
          disabled: !appId.trim() || !clientSecret.trim() || !tenantId.trim(), onClick: () => void connect() },
      },
      {
        label: mode === 'socket' ? 'Turn on Socket mode' : 'Set the endpoint',
        disabled: !saved,
        subtitle: deliveryInstruction(mode),
        content: saved && mode === 'https' && (endpoint ? <Endpoint id="teams-setup-endpoint" url={endpoint} />
          : <IntegrationSetupNote>Connect the Gamut webhook relay to get this URL.</IntegrationSetupNote>),
      },
      {
        label: 'Add to Teams',
        disabled: !saved,
        subtitle: <>Download the app, then upload it in Teams under <strong>Apps → Manage your apps → Upload an app</strong>.</>,
        content: saved && <>
          <PackageDownload agent={agent} name={saved.name || name.effective} appId={delivery?.appId ?? appId.trim()} />
          <IntegrationSetupNote>{ADMIN_NOTE}</IntegrationSetupNote>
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
  const update = useUpdateAgentIntegration()
  if (!teams) return null

  return <DetailCard label="Teams App">
    <div className="space-y-4 text-sm">
      <dl className="space-y-2 text-xs">
        <div><dt className="text-muted-foreground">Bot ID</dt><dd className="break-all font-mono">{teams.appId}</dd></div>
        <div><dt className="text-muted-foreground">Tenant ID</dt><dd className="break-all font-mono">{teams.tenantId}</dd></div>
      </dl>
      {teams.deliveryMode === 'socket' ? <p className="text-xs text-muted-foreground">Uses Socket mode (preview).</p> :
        teams.messagingEndpoint ? <Endpoint id="teams-settings-endpoint" url={teams.messagingEndpoint} /> : <p className="text-xs text-muted-foreground">Connect the Gamut webhook relay and reconnect this integration to get its messaging endpoint.</p>}
      <div className="space-y-2">
        <PackageDownload agent={agent} appId={teams.appId} name={integration.name || agent?.name || 'Gamut agent'} canUpdate />
        <p className="text-xs text-muted-foreground [&_strong]:font-normal [&_strong]:text-foreground">Upload it in Teams under <strong>Apps → Manage your apps → Upload an app</strong>.</p>
      </div>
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
