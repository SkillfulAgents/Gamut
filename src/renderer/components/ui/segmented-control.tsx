import { useRef, type KeyboardEvent } from 'react'
import type { LucideIcon } from 'lucide-react'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import { cn } from '@shared/lib/utils/cn'

export interface SegmentedOption<T extends string> {
  value: T
  /** The segment's text, or the tooltip of a segment drawn as an icon. */
  label: string
  /** Draws the segment as this icon alone, with `label` as its tooltip. */
  icon?: LucideIcon
  /** The segment's accessible name when `label` alone would not say enough ("Light theme"). */
  ariaLabel?: string
  /** The segment's `data-testid`. */
  testId?: string
}

/** What names the group: its own label, or an element on the page that already says it. */
type GroupName = { 'aria-label': string; 'aria-labelledby'?: never } | { 'aria-labelledby': string; 'aria-label'?: never }

type SegmentedControlProps<T extends string> = GroupName & {
  value: T
  options: readonly SegmentedOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  className?: string
  'data-testid'?: string
}

const SEGMENT =
  'inline-flex h-7 items-center justify-center rounded-control font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50'

const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown'])
const PREVIOUS_KEYS = new Set(['ArrowLeft', 'ArrowUp'])

/**
 * A single choice among a few, drawn as one pill with the chosen segment lifted: the Appearance picker's look,
 * and an On/Off switch where a row's own switch would be lost (a page title's row).
 *
 * A radiogroup, intentionally not Radix Tabs: there are no tab panels, so a TabsTrigger's aria-controls would
 * dangle (a critical aria-valid-attr-value violation). As a radiogroup it is one Tab stop, the chosen segment,
 * and the arrow keys move the choice.
 */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled,
  className,
  'data-testid': testId,
  ...name
}: SegmentedControlProps<T>) {
  const segmentsRef = useRef<(HTMLButtonElement | null)[]>([])
  // With no segment chosen (a value outside the options), the first is the Tab stop.
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value))

  // The arrow keys step from the focused segment, wrapping at the ends; Home and End jump to them.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, from: number) => {
    const step = NEXT_KEYS.has(event.key) ? 1 : PREVIOUS_KEYS.has(event.key) ? -1 : 0
    const target =
      event.key === 'Home' ? 0
        : event.key === 'End' ? options.length - 1
          : step ? (from + step + options.length) % options.length
            : -1
    if (target < 0 || disabled) return
    event.preventDefault()
    segmentsRef.current[target]?.focus()
    if (options[target].value !== value) onChange(options[target].value)
  }

  return (
    <TooltipProvider delayDuration={0}>
      <div
        role="radiogroup"
        {...name}
        data-testid={testId}
        className={cn('inline-flex h-8 items-center justify-center rounded-control bg-muted p-0.5 text-muted-foreground', className)}
      >
        {options.map((option, index) => {
          const selected = option.value === value
          const Icon = option.icon
          const segment = (
            <button
              key={option.value}
              ref={(element) => { segmentsRef.current[index] = element }}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={option.ariaLabel ?? (Icon ? option.label : undefined)}
              tabIndex={index === selectedIndex ? 0 : -1}
              onKeyDown={(event) => onKeyDown(event, index)}
              disabled={disabled}
              // Choosing what is already chosen changes nothing, so it calls nothing.
              onClick={() => { if (!selected) onChange(option.value) }}
              data-testid={option.testId}
              className={cn(
                SEGMENT,
                Icon ? 'w-8 text-sm' : 'min-w-9 px-2.5 text-xs',
                selected && 'bg-background text-foreground shadow',
              )}
            >
              {Icon ? <Icon className="h-3.5 w-3.5" /> : option.label}
            </button>
          )
          // Text says what it is; an icon needs its name on hover.
          if (!Icon) return segment
          return (
            <Tooltip key={option.value}>
              <TooltipTrigger asChild>{segment}</TooltipTrigger>
              <TooltipContent>{option.label}</TooltipContent>
            </Tooltip>
          )
        })}
      </div>
    </TooltipProvider>
  )
}
