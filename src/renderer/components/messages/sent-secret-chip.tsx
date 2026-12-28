import { formatChipMarker, type Chip } from '@shared/lib/user-message/chip-marker'
import { useAgentSecrets } from '@renderer/hooks/use-secrets'

export const SECRET_CHIP_CLASS = 'rounded-[3px] bg-amber-500/10 outline outline-1 outline-amber-500/70'

export function maskedSecretLabel(name: string): string {
  return `[${name} | *********]`
}

/** Sent messages carry the env var. The agent's secret list supplies its display name. */
export function SentSecretChip({ chip, agentSlug }: { chip: Chip; agentSlug?: string }) {
  const envVar = chip.referent
  const { data: secrets } = useAgentSecrets(agentSlug ?? null)
  const name = secrets?.find((secret) => secret.envVar === envVar)?.key ?? envVar
  return <span data-chip={formatChipMarker({ ...chip, label: name })} className={SECRET_CHIP_CLASS} data-testid="secured-secret" title={envVar}>{maskedSecretLabel(name)}</span>
}
