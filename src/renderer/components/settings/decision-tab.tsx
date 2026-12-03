import { useEffect, useState } from 'react'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { useSettings, useUpdateSettings } from '@renderer/hooks/use-settings'
import { usePlatformAuthStatus } from '@renderer/hooks/use-platform-auth'
import { defaultDecisionModel } from '@shared/lib/decision/builtin-catalogs'
import { DEFAULT_DECISION_PROVIDER, type DecisionProviderId } from '@shared/lib/decision/types'
import { ProviderApiKeyInput } from './provider-api-key-input'
import { ProviderCard } from './provider-card'
import { SettingsSection } from './setting-row'

const DECISION_PROVIDERS: {
  value: DecisionProviderId
  label: string
  note: string
  /** Absent for Gamut, which uses the platform login instead of a key. */
  key?: { settingsField: string; envVarName: string; label: string; placeholder: string }
}[] = [
  {
    value: 'platform',
    label: 'Gamut',
    note: 'Included with your Gamut plan. Nothing to set up.',
  },
  {
    value: 'openai',
    label: 'OpenAI',
    note: 'Uses your OpenAI API key, shared with OpenAI voice.',
    key: { settingsField: 'openaiApiKey', envVarName: 'OPENAI_API_KEY', label: 'OpenAI API Key', placeholder: 'sk-...' },
  },
  {
    value: 'typesafe',
    label: 'TypeSafe',
    note: 'Uses your TypeSafe API key.',
    key: { settingsField: 'typesafeApiKey', envVarName: 'TYPESAFE_API_KEY', label: 'TypeSafe API Key', placeholder: 'Enter your TypeSafe API key' },
  },
  {
    value: 'cloudflare',
    label: 'Cloudflare',
    note: 'Uses your Cloudflare account ID and API token.',
    key: { settingsField: 'cloudflareApiToken', envVarName: 'CLOUDFLARE_API_TOKEN', label: 'Cloudflare API Token', placeholder: 'Enter your Cloudflare API token' },
  },
]

function CloudflareAccountIdInput() {
  const { data: settings } = useSettings()
  const updateSettings = useUpdateSettings()
  const saved = settings?.cloudflareAccountId ?? ''
  const [value, setValue] = useState(saved)
  useEffect(() => setValue(saved), [saved])

  const save = () => {
    const trimmed = value.trim()
    if (trimmed !== saved) updateSettings.mutate({ apiKeys: { cloudflareAccountId: trimmed } })
  }

  return (
    <div className="space-y-2">
      <Label htmlFor="cloudflare-account-id">Cloudflare Account ID</Label>
      <Input
        id="cloudflare-account-id"
        value={value}
        placeholder="Enter your Cloudflare account ID"
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => { if (e.key === 'Enter') save() }}
      />
    </div>
  )
}

export function DecisionTab() {
  const { data: settings, isLoading } = useSettings()
  const updateSettings = useUpdateSettings()
  const { data: platformAuth } = usePlatformAuthStatus()
  const isPlatformConnected = platformAuth?.connected ?? false

  const selected = settings?.decision?.provider ?? DEFAULT_DECISION_PROVIDER
  const isDefault = !settings?.decision?.provider

  return (
    <div className="space-y-6">
      <SettingsSection title="Decision model">
        <p className="text-[11px] text-muted-foreground px-1">
          A fast model that answers yes/no, pick-one and score questions with probabilities. If you
          don&apos;t pick one, Gamut is used. When it is not available, the summarizer model answers instead.
        </p>
        <div role="radiogroup" aria-label="Decision provider" className="space-y-3 pt-1">
          {DECISION_PROVIDERS.map((provider) => {
            const gated = provider.value === 'platform' && !isPlatformConnected
            const isSelected = selected === provider.value
            const key = provider.key
            return (
              <ProviderCard
                key={provider.value}
                id={provider.value}
                testIdPrefix="decision-provider-card"
                name={provider.label}
                nameSuffix={
                  isSelected && isDefault ? (
                    <span className="text-xs text-muted-foreground">(default)</span>
                  ) : undefined
                }
                description={`${provider.note} Model: ${defaultDecisionModel(provider.value).label}.`}
                selected={isSelected}
                disabled={gated || isLoading}
                disabledReason={gated ? 'Requires Gamut account' : undefined}
                onSelect={() => updateSettings.mutate({ decision: { provider: provider.value } })}
              >
                {key ? (
                  <div className="space-y-4">
                    {provider.value === 'cloudflare' && <CloudflareAccountIdInput />}
                    <ProviderApiKeyInput
                      providerId={provider.value}
                      label={key.label}
                      apiKeySettingsField={key.settingsField}
                      apiKeyStatusKey={provider.value}
                      validationEndpoint="/api/settings/validate-decision-key"
                      validationBody={(apiKey) => ({ provider: provider.value, apiKey })}
                      envVarName={key.envVarName}
                      placeholder={key.placeholder}
                    />
                  </div>
                ) : null}
              </ProviderCard>
            )
          })}
        </div>
      </SettingsSection>
    </div>
  )
}
