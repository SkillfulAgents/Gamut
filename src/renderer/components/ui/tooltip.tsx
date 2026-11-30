import * as React from "react"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"

import { cn } from "@shared/lib/utils"

const TooltipProvider = TooltipPrimitive.Provider

type TooltipProps = React.ComponentProps<typeof TooltipPrimitive.Root> & {
  /**
   * A tap on the trigger opens the tooltip, and another closes it. A touch screen has no hover, so a tooltip that
   * carries something the page does not say elsewhere (a settings row's help) needs this to be read there at all.
   * Mouse and keyboard keep the usual hover and focus.
   */
  openOnTap?: boolean
}

/** What a tap on the trigger needs from its tooltip: whether it was open as the tap began, and a way to set it. */
interface TapToggle {
  onPointerDown: (event: React.PointerEvent) => void
  onClick: (event: React.MouseEvent) => void
}

const TapToggleContext = React.createContext<TapToggle | null>(null)

function Tooltip({ openOnTap = false, ...props }: TooltipProps) {
  return openOnTap ? <TapTooltip {...props} /> : <TooltipPrimitive.Root {...props} />
}

function TapTooltip({ open: openProp, defaultOpen = false, onOpenChange, ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const open = openProp ?? uncontrolledOpen
  const setOpen = React.useCallback((next: boolean) => {
    if (openProp === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [openProp, onOpenChange])

  // Radix closes an open tooltip as the pointer goes down and again on click, so the tap reads the state from
  // before either: open then means this tap closes it.
  const tapRef = React.useRef<{ touch: boolean; wasOpen: boolean }>({ touch: false, wasOpen: false })
  const tap = React.useMemo<TapToggle>(() => ({
    onPointerDown: (event) => {
      tapRef.current = { touch: event.pointerType === 'touch', wasOpen: open }
    },
    onClick: (event) => {
      if (!tapRef.current.touch) return
      tapRef.current.touch = false
      // Keeps Radix's own click handler, which would close it, from running.
      event.preventDefault()
      setOpen(!tapRef.current.wasOpen)
    },
  }), [open, setOpen])

  return (
    <TapToggleContext.Provider value={tap}>
      <TooltipPrimitive.Root {...props} open={open} onOpenChange={setOpen} />
    </TapToggleContext.Provider>
  )
}

const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(({ onPointerDown, onClick, ...props }, ref) => {
  const tap = React.useContext(TapToggleContext)
  return (
    <TooltipPrimitive.Trigger
      ref={ref}
      onPointerDown={tap ? (event) => { onPointerDown?.(event); tap.onPointerDown(event) } : onPointerDown}
      onClick={tap ? (event) => { onClick?.(event); if (!event.defaultPrevented) tap.onClick(event) } : onClick}
      {...props}
    />
  )
})
TooltipTrigger.displayName = TooltipPrimitive.Trigger.displayName

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        "z-50 overflow-hidden rounded-item bg-primary px-3 py-1.5 text-xs text-primary-foreground animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-[--radix-tooltip-content-transform-origin]",
        className
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
