import { AtSign } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import type { CSSProperties } from 'react'

interface Props {
  sent?: boolean
  title?: string
  className?: string
  style?: CSSProperties
}

export function NotifyOnlyHint({ sent, title, className, style }: Props) {
  return (
    <span
      className={cn(
        'flex min-w-0 items-center text-muted-foreground',
        sent ? 'gap-1 text-2xs' : 'gap-1.5 text-xs',
        className,
      )}
      style={style}
      data-testid={sent ? 'mention-notified' : 'mention-notify-only-hint'}
    >
      <AtSign className={cn('shrink-0 text-violet-500', sent ? 'size-2.5' : 'size-3')} aria-hidden />
      <span className="truncate" title={title}>
        Message ignored by agent
      </span>
    </span>
  )
}
