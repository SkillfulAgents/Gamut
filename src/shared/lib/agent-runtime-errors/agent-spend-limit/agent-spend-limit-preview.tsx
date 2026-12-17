import { ProviderErrorCard } from '@renderer/components/ui/provider-error-card'

import type { AgentRuntimeErrorPreviewProps } from '../previews'

export function AgentSpendLimitPreview({ error }: AgentRuntimeErrorPreviewProps) {
  return (
    <ProviderErrorCard
      message={error.message}
      presentation={{ severity: 'error', icon: 'circle-dollar-sign', message: `**Spend Limit Reached:** ${error.message}` }}
      showDefaultHint={false}
      dismissible
    />
  )
}
