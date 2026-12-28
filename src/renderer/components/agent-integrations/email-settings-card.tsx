import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { z } from 'zod'
import { emailAccessSchema } from '@shared/lib/email-integrations/config-schema'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { useUpdateAgentIntegration } from '@renderer/hooks/use-agent-integrations'
import { DetailCard } from '@renderer/components/triggers/detail-card'
import { Button } from '@renderer/components/ui/button'
import { copyTextToClipboard } from '@renderer/lib/clipboard'
import { EmailAccessFields } from './email-access-fields'
import { useEmailDomains } from './email-domains-input'
import { ToggleRow } from './integration-settings-controls'
const settingsSchema = z.object({ address: z.string(), accessLevel: emailAccessSchema, allowedDomains: z.array(z.string()),
  /** Missing from a deployment older than the setting, which couldn't save it either. */
  replyAll: z.boolean().optional() })
export function EmailSettingsCard({ integration, canManageAccess }: { integration: PublicAgentIntegration; canManageAccess?: boolean }) {
  const settings = settingsSchema.parse(integration.settings)
  const [accessLevel, setAccessLevel] = useState(settings.accessLevel)
  const domains = useEmailDomains(accessLevel, settings.allowedDomains)
  const [copied, setCopied] = useState(false)
  const update = useUpdateAgentIntegration()
  const updateReplyAll = useUpdateAgentIntegration()
  const copyAddress = () => {
    copyTextToClipboard(settings.address)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      })
      .catch(() => toast.error('Could not copy. Select and copy the address manually.'))
  }
  return <><DetailCard label="Email Settings"><div className="space-y-4">
    <div className="flex items-center gap-2">
      <p className="min-w-0 select-text text-sm break-all" aria-label="Inbox address">{settings.address}</p>
      <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" aria-label={copied ? 'Copied' : 'Copy email address'} title={copied ? 'Copied' : 'Copy email address'} onClick={copyAddress}>
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </Button>
    </div>
    <p className="text-xs text-muted-foreground">One conversation per email thread. Renaming changes the sender name, not the address.</p>
    <EmailAccessFields agentSlug={integration.agentSlug} canPreview={!!canManageAccess} value={accessLevel} onChange={setAccessLevel} domains={domains} disabled={!canManageAccess || update.isPending} />
    {canManageAccess && <Button size="sm" disabled={update.isPending || domains.invalid} onClick={() => update.mutate({ id: integration.id, config: { accessLevel, allowedDomains: domains.allowedDomains } })}>Save email access</Button>}
    {update.isError && <p role="alert" className="text-xs text-destructive">{update.error.message}</p>}
    {update.isSuccess && <p role="status" className="text-xs text-muted-foreground">Email access saved.</p>}
  </div></DetailCard>
  {settings.replyAll !== undefined && <DetailCard label="Reply Settings"><div className="-mx-4">
    <ToggleRow label="Reply all (recommended)"
      helperText={updateReplyAll.isError ? 'Could not update. Try again.' : 'Answers everyone on the email, not just its sender.'}
      checked={settings.replyAll} disabled={!canManageAccess || updateReplyAll.isPending}
      onCheckedChange={replyAll => updateReplyAll.mutate({ id: integration.id, config: { replyAll } })} />
  </div></DetailCard>}</>
}
