import { useState } from 'react'
import { Trash2, Loader2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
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
import { useDeleteAgentIntegration } from '@renderer/hooks/use-agent-integrations'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'

/**
 * Header action that deletes the integration behind a confirm dialog.
 * Used in the chat integration page title actions, alongside Pause/Clear.
 * `startOver` (the provider's label) words it as dropping an unfinished setup.
 */
export function IntegrationDeleteButton({ integration, onDeleted, startOver }: {
  integration: PublicAgentIntegration
  onDeleted: () => void
  startOver?: string
}) {
  const deleteIntegration = useDeleteAgentIntegration()
  const [open, setOpen] = useState(false)

  return (
    <>
      {startOver
        ? <Button type="button" size="sm" variant="ghost" disabled={deleteIntegration.isPending} onClick={() => setOpen(true)}>Start over</Button>
        : <Button
          type="button"
          size="icon"
          variant="outline"
          aria-label="Delete integration"
          title="Delete integration"
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={deleteIntegration.isPending}
          onClick={() => setOpen(true)}
        >
          {deleteIntegration.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
        </Button>}
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{startOver ? `Start ${startOver} setup over?` : 'Delete Chat Integration'}</AlertDialogTitle>
            <AlertDialogDescription>
              {startOver
                ? integration.provisionedApp
                  ? `This removes the unfinished setup and the ${startOver} app Gamut created for it.`
                  : `This removes the unfinished setup from Gamut. Anything it already created in ${startOver}, such as an app, stays there.`
                : 'This will disconnect the bot and remove this integration permanently. Existing conversation history will be preserved.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                await deleteIntegration.mutateAsync({ id: integration.id, agentSlug: integration.agentSlug })
                onDeleted()
              }}
              disabled={deleteIntegration.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleteIntegration.isPending ? 'Deleting...' : startOver ? 'Start over' : 'Delete Integration'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
