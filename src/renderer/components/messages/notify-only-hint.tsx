import type { CSSProperties } from 'react'
import { AtSign } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'

interface NotifyOnlyHintProps {
  /** Under a sent message, smaller than under a composer. */
  sent?: boolean
  /** The teammates it notifies, as the tooltip names them. */
  notifies?: string
  className?: string
  style?: CSSProperties
}

/** A message that opens on a teammate only notifies them: the agent does not run for it. */
export function NotifyOnlyHint({ sent, notifies, className, style }: NotifyOnlyHintProps) {
  return (
    <span
      className={cn('flex min-w-0 items-center text-muted-foreground', sent ? 'gap-1 text-2xs' : 'gap-1.5 text-xs', className)}
      style={style}
      data-testid={sent ? 'mention-notified' : 'mention-notify-only-hint'}
    >
      <AtSign className={cn('shrink-0 text-violet-500', sent ? 'size-2.5' : 'size-3')} aria-hidden />
      <span className="truncate" title={notifies ? `Only notifies ${notifies}` : undefined}>Message ignored by agent</span>
    </span>
  )
}
