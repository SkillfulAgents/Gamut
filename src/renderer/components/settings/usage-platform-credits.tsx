import { ExternalLink } from 'lucide-react'
import { isPlatformOrgAdmin } from '@renderer/components/provider-error/platform-paywall-cta'
import { Progress } from '@renderer/components/ui/progress'
import type { useBillingInfo } from '@renderer/hooks/use-billing-info'
import type { PlatformAuthStatus } from '@renderer/hooks/use-platform-auth'
import { formatCents } from '@renderer/lib/currency'
import { orgBillingUrl } from '@shared/lib/llm-provider/platform-error-presentation'
import { SUBSCRIPTION_CREDIT_COPY, subscriptionCreditScope } from '@shared/lib/services/platform-billing-copy'
import type { ParsedPlatformBillingInfo } from '@shared/lib/types/skillset-schema'
import { cn } from '@shared/lib/utils/cn'

// A balance is independent of transcript dates, agents, and the current model
// provider. Never substitute a cached balance or an estimated spend for it.
export function UsagePlatformCredits({ auth, query }: {
  auth: PlatformAuthStatus
  query: ReturnType<typeof useBillingInfo>
}) {
  const { data, isError, isPaused, isFetching, isFetchedAfterMount, failureCount } = query
  const loading = isFetching && !isFetchedAfterMount
  const billing = !isError && !isPaused && !failureCount && data?.connected && !data.stale ? data.billing : undefined
  if (!loading && billing && !billing.configured) return null
  const link = auth.role == null || isPlatformOrgAdmin(auth.role)
    ? orgBillingUrl(auth.platformBaseUrl, auth.orgId)
    : null

  return (
    <section className="space-y-3 rounded-card border bg-card/70 px-5 py-4 shadow-sm sm:px-6" aria-labelledby="usage-credits-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id="usage-credits-heading" className="text-sm font-medium">Gamut Platform credits</h3>
        {link && (
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            View billing <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>
        )}
      </div>
      {loading ? (
        <p className="text-sm text-muted-foreground">Checking balance…</p>
      ) : billing ? (
        <>
          <Balance billing={billing} />
          {billing.access?.allowed === false && (
            <p className="text-sm font-medium text-red-700 dark:text-red-400" role="alert">
              Platform billing is blocking new requests.
            </p>
          )}
          <p className="text-xs leading-5 text-muted-foreground">
            Includes all Platform services.
            {query.dataUpdatedAt > 0 && ` Checked at ${new Date(query.dataUpdatedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.`}
          </p>
        </>
      ) : (
        <p className="text-sm text-amber-700 dark:text-amber-400">Current balance unavailable. Refresh to try again.</p>
      )}
    </section>
  )
}

function Balance({ billing }: { billing: ParsedPlatformBillingInfo }) {
  const { seat, orgPool, subscription } = billing
  const scope = subscriptionCreditScope(billing)
  const periodEnd = subscription.currentPeriodEnd
  const end = periodEnd && Number.isFinite(Date.parse(periodEnd))
    ? new Date(periodEnd).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    : null
  // A grant or adjustment can leave a balance outside the starting allowance.
  // Show the reported balance alone in that case, never a negative amount used.
  const remaining = seat && seat.startingBalanceCents > 0 &&
    seat.balanceCents >= 0 && seat.balanceCents <= seat.startingBalanceCents
    ? (seat.balanceCents / seat.startingBalanceCents) * 100
    : null
  return (
    <div className="flex flex-col gap-4 text-xs text-muted-foreground sm:flex-row sm:gap-6">
      {seat && (
        <div className="min-w-0 flex-1 space-y-2">
          <p>{SUBSCRIPTION_CREDIT_COPY[scope].credits} · {end ? `Period ends ${end}` : 'Current billing period'}</p>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <strong className={cn(
              'text-2xl font-semibold tabular-nums tracking-tight text-foreground sm:text-3xl',
              (seat.balanceCents <= 0 || (remaining !== null && remaining <= 5)) && 'text-red-700 dark:text-red-400',
            )}>
              {formatCents(seat.balanceCents)} remaining
            </strong>
            {remaining !== null && (
              <p className="tabular-nums">
                {formatCents(seat.startingBalanceCents - seat.balanceCents)} of {formatCents(seat.startingBalanceCents)} used
                {scope === 'org' && ' by your team'}
              </p>
            )}
          </div>
          {remaining !== null && (
            <Progress percent={remaining} thresholds={{ warning: 20, critical: 5 }} />
          )}
        </div>
      )}
      <div className={cn(
        'flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 sm:flex-col sm:justify-start sm:gap-y-2',
        seat && 'border-t pt-3 sm:border-l sm:border-t-0 sm:pl-6 sm:pt-0',
      )}>
        <span>Organization credits</span>
        <strong className="text-2xl font-semibold tabular-nums tracking-tight text-foreground sm:text-3xl">
          {formatCents(orgPool.poolBalanceCents)}
        </strong>
      </div>
    </div>
  )
}
