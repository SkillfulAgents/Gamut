import { useEffect, useState } from 'react'
import { CheckCircle2, Loader2, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { SegmentedControl, type SegmentedOption } from '@renderer/components/ui/segmented-control'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { useUser } from '@renderer/context/user-context'
import { canTestWebhookUrl } from '@renderer/lib/capabilities'
import { useSaveWebhookRelaySettings, useTestWebhookRelayUrl, useWebhookRelaySettings } from '@renderer/hooks/use-webhook-relay'
import type {
  WebhookRelayProvider,
  WebhookRelaySettings,
  WebhookRelaySettingsResponse,
  WebhookRelayUrlTestResult,
} from '@shared/lib/webhook-relay/settings-schema'
import { SettingRow, SettingsCard, SettingsSection } from './setting-row'

const PROVIDER_OPTIONS: readonly SegmentedOption<WebhookRelayProvider>[] = [
  { value: 'platform', label: 'Gamut Platform', testId: 'webhook-relay-provider-platform' },
  { value: 'local', label: 'This host', testId: 'webhook-relay-provider-local' },
  { value: 'none', label: 'Off', testId: 'webhook-relay-provider-none' },
]

const PROVIDER_NAME: Record<WebhookRelayProvider, string> = { platform: 'Gamut Platform', local: 'This host', none: 'Off' }

const PROVIDER_HELP: Record<WebhookRelayProvider, string> = {
  platform: 'The Gamut platform receives webhooks and holds them until this host collects them, even while it is offline. Needs a connected Gamut account.',
  local: 'Webhooks go straight to this host, at a public URL you give it: a domain, a reverse proxy or a tunnel. Senders retry what arrives while it is down.',
  none: 'This workspace receives no webhooks. Webhook triggers, and integrations that need webhooks, are unavailable.',
}

interface Draft {
  provider: WebhookRelayProvider
  publicUrl: string
}

function draftOf(settings: WebhookRelaySettingsResponse, origin: string): Draft {
  return {
    provider: settings.provider,
    // The address this page is open at receives webhooks too. Without HTTPS it is likely a private one.
    publicUrl: settings.local.publicUrl ?? (origin.startsWith('https://') ? origin : ''),
  }
}

function requestOf(draft: Draft): WebhookRelaySettings {
  const publicUrl = draft.publicUrl.trim()
  return {
    provider: draft.provider,
    ...(publicUrl ? { publicUrl } : {}),
  }
}

function formatWhen(iso: string | null): string {
  if (!iso) return 'None yet'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** One sentence on whether webhooks arrive, and why not. */
function statusSentence(settings: WebhookRelaySettingsResponse): string {
  const { status, configError, lastError } = settings
  if (configError) return `Not set up: ${configError}`
  switch (status.unavailableReason) {
    case 'not_configured':
      return settings.provider === 'platform'
        ? 'This build has no Gamut platform to receive webhooks through.'
        : 'Off: this workspace receives no webhooks.'
    case 'platform_disconnected':
      return 'The Gamut platform is not connected. Connect your Gamut account in Settings → Account.'
    case 'stopped':
      return 'The relay is not running.'
    case null:
      break
  }
  switch (status.transport) {
    case 'direct':
      return 'Receiving at this host\'s public URL.'
    case 'realtime':
      return 'Receiving through the Gamut platform, which tells this host as webhooks arrive.'
    case 'polling':
      return 'Receiving through the Gamut platform, checking for new webhooks every 30 seconds.'
    case 'connecting':
      return 'Connecting to the Gamut platform…'
    case 'unreachable':
      return `The Gamut platform can't be reached right now${lastError ? `: ${lastError}` : ''}.`
    case 'idle':
      return 'Ready. Nothing on this workspace is waiting for webhooks yet.'
  }
}

function TestResult({ result }: { result: WebhookRelayUrlTestResult }) {
  if (result.ok) {
    return (
      <div className="mt-2 flex items-center gap-1.5 text-[11px] text-green-700 dark:text-green-400" data-testid="webhook-relay-test-result">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        The public URL reaches this host ({result.latencyMs} ms).
      </div>
    )
  }
  return (
    <div className="mt-2 flex items-start gap-1.5 text-[11px] text-destructive" data-testid="webhook-relay-test-result">
      <XCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{result.detail}</span>
    </div>
  )
}

function StatusCard({ settings }: { settings: WebhookRelaySettingsResponse }) {
  const test = useTestWebhookRelayUrl()
  const local = settings.status.kind === 'local'
  // A result is about the URL it tested; a switch makes it stale.
  useEffect(() => test.reset(), [settings.local.publicUrl, settings.status.kind]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <SettingsSection title="Status">
      <SettingsCard data-testid="webhook-relay-status">
        <SettingRow
          name="Receiving webhooks"
          status={<span data-testid="webhook-relay-status-text">{statusSentence(settings)}</span>}
          right={
            <span
              className={settings.status.available
                ? 'rounded-full bg-green-500/10 px-2 py-0.5 text-[11px] font-medium text-green-700 dark:text-green-400'
                : 'rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground'}
              data-testid="webhook-relay-status-pill"
            >
              {settings.status.available ? `On · ${PROVIDER_NAME[settings.provider]}` : 'Off'}
            </span>
          }
        />
        {local && settings.local.publicUrl && (
          <SettingRow
            name="Webhook URLs"
            status={<span className="break-all font-mono" data-testid="webhook-relay-public-url">{settings.local.publicUrl}/hooks/…</span>}
            right={canTestWebhookUrl() ? (
              <Button variant="soft" size="sm" onClick={() => test.mutate()} disabled={test.isPending} data-testid="webhook-relay-test">
                {test.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                Test public URL
              </Button>
            ) : null}
          >
            {test.data && <TestResult result={test.data} />}
            {test.error && <div className="mt-2 text-[11px] text-destructive">{test.error.message}</div>}
          </SettingRow>
        )}
        <SettingRow name="Last webhook" status={formatWhen(settings.status.lastClaimAt)} right={null} />
      </SettingsCard>
    </SettingsSection>
  )
}

function ChoiceCard({ settings }: { settings: WebhookRelaySettingsResponse }) {
  const save = useSaveWebhookRelaySettings()
  const { isAuthMode } = useUser()
  const origin = typeof window === 'undefined' ? '' : window.location.origin
  const [edits, setEdits] = useState<Draft | null>(null)
  const [pending, setPending] = useState<{
    request: WebhookRelaySettings
    dependents: WebhookRelaySettingsResponse['dependents']
  } | null>(null)
  const locked = settings.source === 'environment'
  const saved = draftOf(settings, origin)
  const draft = edits ?? saved
  const request = requestOf(draft)
  const dirty = JSON.stringify(request) !== JSON.stringify(requestOf(saved))
  // Follow refetches again when the user reverts the edits or the server catches up.
  useEffect(() => {
    if (edits && (locked || (!dirty && !pending))) setEdits(null)
    if (locked) setPending(null)
  }, [edits, dirty, locked, pending])

  // Endpoints are the relay's, and a local relay's are under its URL: either change cuts them off.
  const cutsOff = draft.provider !== settings.provider
    || (draft.provider === 'local' && draft.publicUrl.trim().replace(/\/+$/, '') !== (settings.local.publicUrl ?? ''))
  const { webhookTriggers, integrations } = pending?.dependents ?? settings.dependents
  const affected = webhookTriggers + integrations

  const submit = (choice: WebhookRelaySettings) => {
    save.mutate(choice, {
      onSuccess: (next) => {
        setEdits(null)
        toast.success(next.status.available
          ? `Webhooks now arrive through ${PROVIDER_NAME[next.provider]}.`
          : 'Saved. Webhooks are not arriving yet: see Status.')
      },
      onError: (error) => toast.error(error.message),
    })
  }
  const onSave = () => {
    if (cutsOff && affected > 0) setPending({ request, dependents: settings.dependents })
    else submit(request)
  }

  return (
    <SettingsSection title="Relay">
      {locked && (
        <p className="px-1 text-[11px] leading-relaxed text-muted-foreground" data-testid="webhook-relay-locked">
          This deployment sets its relay in its environment (<span className="font-mono">WEBHOOK_RELAY_PROVIDER</span>), so it can&apos;t be changed here.
        </p>
      )}
      <SettingsCard data-testid="webhook-relay-choice">
        <div className="space-y-2 px-4 py-3">
          <div className="text-xs font-normal" id="webhook-relay-provider-label">How this workspace receives webhooks</div>
          <SegmentedControl
            aria-labelledby="webhook-relay-provider-label"
            value={draft.provider}
            options={PROVIDER_OPTIONS}
            onChange={(provider) => setEdits({ ...draft, provider })}
            disabled={locked || save.isPending}
          />
          <div className="text-[11px] leading-relaxed text-muted-foreground" data-testid="webhook-relay-provider-help">
            {PROVIDER_HELP[draft.provider]}
          </div>
          {draft.provider === 'platform' && !settings.platform.configured && (
            <div className="text-[11px] text-destructive">This build has no Gamut platform to receive through.</div>
          )}
          {draft.provider === 'platform' && settings.platform.configured && !settings.platform.connected && (
            <div className="text-[11px] text-amber-700 dark:text-amber-400">Your Gamut account is not connected, so nothing arrives until it is.</div>
          )}
        </div>
        {draft.provider === 'local' && (
          <SettingRow
            name="Public URL"
            help="The address senders reach this workspace at, through your domain, reverse proxy or tunnel. Webhook URLs are this address followed by /hooks/ and the endpoint id."
            htmlFor="webhook-relay-public-url"
            stack
            right={
              <Input
                id="webhook-relay-public-url"
                placeholder="https://hooks.example.com"
                className="h-8 w-full text-xs md:w-[300px]"
                value={draft.publicUrl}
                onChange={(event) => setEdits({ ...draft, publicUrl: event.target.value })}
                disabled={locked || save.isPending}
              />
            }
          >
            {!isAuthMode && (
              <div className="mt-2 text-[11px] leading-relaxed text-amber-700 dark:text-amber-400" data-testid="webhook-relay-no-sign-in">
                This workspace has no sign-in, so anyone who can open it can use it. Have your proxy or tunnel forward only /hooks/ from this address.
              </div>
            )}
          </SettingRow>
        )}
        {!locked && (
          <div className="flex items-center justify-end gap-2 px-4 py-3">
            {dirty && (
              <Button variant="soft" size="sm" onClick={() => setEdits(null)} disabled={save.isPending} data-testid="webhook-relay-cancel">
                Cancel
              </Button>
            )}
            <Button size="sm" onClick={onSave} disabled={!dirty || save.isPending} data-testid="webhook-relay-save">
              {save.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              Save
            </Button>
          </div>
        )}
      </SettingsCard>
      <AlertDialog open={pending !== null && !locked} onOpenChange={(open) => { if (!open) setPending(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Switch how webhooks arrive?</AlertDialogTitle>
            <AlertDialogDescription data-testid="webhook-relay-confirm-text">
              {[
                webhookTriggers > 0 ? `${webhookTriggers} webhook trigger${webhookTriggers === 1 ? '' : 's'}` : null,
                integrations > 0 ? `${integrations} integration${integrations === 1 ? '' : 's'}` : null,
              ].filter(Boolean).join(' and ')}{' '}
              {affected === 1 ? 'has a webhook URL' : 'have webhook URLs'} from the current relay. They stop receiving
              webhooks until they are set up again with a new URL. Switching back brings them back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (pending) submit(pending.request) }} data-testid="webhook-relay-confirm">Switch</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  )
}

export function WebhookRelayTab() {
  const { data: settings, isLoading, error } = useWebhookRelaySettings()
  if (isLoading) return <div className="px-1 text-xs text-muted-foreground" role="status">Loading…</div>
  if (error || !settings) return <div className="px-1 text-xs text-destructive">Could not load the webhook relay settings.</div>

  return (
    <div className="space-y-6" data-testid="webhook-relay-tab">
      <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">
        Webhooks are how other services tell your agents something happened: a push to GitHub, a Slack message, a new Linear
        issue. The relay is where this workspace receives them, for webhook triggers and for integrations such as Slack,
        Teams, Linear and GitHub.
      </p>
      <StatusCard settings={settings} />
      <ChoiceCard settings={settings} />
    </div>
  )
}
