import { useParams, useSearch } from '@tanstack/react-router'
import { DashboardView } from '@renderer/components/dashboards/dashboard-view'
import { useAgentSlug } from './use-agent-slug'

export function DashboardRoute() {
  const slug = useAgentSlug()
  const { dashSlug } = useParams({ strict: false }) as { dashSlug?: string }
  const { request } = useSearch({ strict: false }) as { request?: string }
  if (!slug || !dashSlug) return null
  return <DashboardView key={`${slug}/${dashSlug}`} agentSlug={slug} dashboardSlug={dashSlug} openRequestId={request} />
}
