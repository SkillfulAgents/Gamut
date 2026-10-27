import { useEffect, useRef, type ReactNode } from 'react'
import { cn } from '@shared/lib/utils/cn'

// The look of Figma's Dev Mode welcome modal (UI Inspo, node 57:3), in this
// app's tokens: brand blue where Figma uses its green.
const BUTTON_BASE =
  'inline-flex h-7 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md px-3 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50'
export const PRIMARY = cn(BUTTON_BASE, 'bg-brand font-medium text-white hover:bg-brand/90')
export const SECONDARY = cn(BUTTON_BASE, 'border bg-background hover:bg-muted')

/** A held Enter repeats keydown, and a button clicks on each: one press moves one step. */
const ignoreRepeat = (event: { key: string; repeat: boolean; preventDefault: () => void }) => { if (event.repeat && event.key === 'Enter') event.preventDefault() }

/**
 * The right panel for one step: title and subtitle, the step's content
 * centred in the space beneath them (scrolling when it's long), and the ruled
 * footer with its buttons.
 */
export function StepPanel({
  title,
  subtitle,
  children,
  back,
  next,
}: {
  title: string
  subtitle: ReactNode
  children: ReactNode
  back?: () => void
  next?: { label: ReactNode; onClick: () => void; disabled?: boolean; testId?: string }
}) {
  const nextRef = useRef<HTMLButtonElement>(null)
  const arrived = useRef(false)
  const nextDisabled = next?.disabled
  // Each step starts on Next, over the dialog's own pick (Close). Next that comes on later (a drive done copying)
  // takes focus only if nothing else holds it, so someone who moved to a toggle or Close keeps it.
  useEffect(() => {
    const first = !arrived.current
    const timer = setTimeout(() => {
      // Set inside the timer: a cleanup before it runs (StrictMode, a quick change) runs the arrival again.
      arrived.current = true
      const active = document.activeElement
      const nowhere = !active || active === document.body || active.getAttribute('role') === 'dialog'
      if (!nextDisabled && (first || nowhere)) nextRef.current?.focus()
    })
    return () => clearTimeout(timer)
  }, [nextDisabled])

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pb-8 pt-11 sm:px-[52px]">
        <h2 className="pr-8 text-[18px] font-medium tracking-[-0.005em]">{title}</h2>
        <p className="mt-2 text-[13px] text-muted-foreground">{subtitle}</p>
        {/* Short content sits midway down the space left under the subtitle; long content just scrolls. */}
        <div className="my-auto pt-7">{children}</div>
      </div>
      <footer className="flex h-[60px] shrink-0 items-center justify-end gap-2 border-t px-[18px]">
        {back && (
          <button type="button" className={SECONDARY} onClick={back} data-testid="team-brain-back">
            Back
          </button>
        )}
        {next && (
          <button ref={nextRef} type="button" className={PRIMARY} onClick={next.onClick} onKeyDown={ignoreRepeat} disabled={next.disabled} data-testid={next.testId ?? 'team-brain-next'}>
            {next.label}
          </button>
        )}
      </footer>
    </>
  )
}
