import { useCallback, useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import type { VariantProps } from 'class-variance-authority'
import { RefreshCw } from 'lucide-react'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import { useConnectNotice } from './connect-notice-dialog'
import { LoginWindowCancel } from './login-window-cancel'

export type LoginButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants> & {
    icon?: ReactNode
    label?: ReactNode
    /** Replaces `label` while pending. Falls back to `label`. */
    pendingLabel?: ReactNode
    pending: boolean
    canCancel: boolean
    onCancel: () => void
    /**
     * Where the Cancel link sits: the side that keeps the button itself from
     * moving. `'none'` renders the Button alone and leaves Cancel to the caller.
     */
    cancelSide: 'left' | 'right' | 'none'
    cancelTestId?: string
    /**
     * The catalog service a click logs into; leave out for any other login (an
     * MCP server, the platform). When its catalog entry has a connect notice
     * (Google's), a click opens the notice and `onClick` runs from its Agree.
     * A button for such a service must pass it: without it, no notice shows.
     */
    toolkit?: string
  }

/**
 * Cancel unmounts its own link, so focus would fall to the page. Call `arm`
 * from the Cancel handler; focus moves to `targetRef` once `busy` clears.
 */
export function useFocusAfterCancel<T extends HTMLElement>(busy: boolean) {
  const targetRef = useRef<T>(null)
  const armedRef = useRef(false)
  useEffect(() => {
    if (busy || !armedRef.current) return
    armedRef.current = false
    targetRef.current?.focus()
  }, [busy])
  const arm = useCallback(() => {
    armedRef.current = true
  }, [])
  return { targetRef, arm }
}

/**
 * The button that opens a login window. Presentational: the caller owns the
 * window (`useLoginWindow` or a hook built on it) and passes its state here.
 * While pending the icon becomes the spinner, the label becomes `pendingLabel`,
 * and the button is disabled. Cancel appears beside it once `canCancel` is true.
 * The one thing it owns is the connect notice in front of a `toolkit`'s login.
 */
export function LoginButton({
  icon,
  label,
  pendingLabel,
  pending,
  canCancel,
  onCancel,
  cancelSide,
  cancelTestId,
  toolkit,
  disabled,
  onClick,
  ...props
}: LoginButtonProps) {
  const connectNotice = useConnectNotice()
  // Back to the button once it is enabled again.
  const { targetRef: buttonRef, arm: focusAfterCancel } = useFocusAfterCancel<HTMLButtonElement>(pending || !!disabled)

  const button = (
    <Button
      ref={buttonRef}
      icon={icon}
      loading={pending}
      disabled={disabled}
      {...props}
      onClick={onClick && ((event) => {
        // A click that opened the notice did nothing else, whatever the button sits in.
        if (connectNotice.beforeLogin(toolkit, () => onClick(event))) event.stopPropagation()
      })}
    >
      {pending ? (pendingLabel ?? label) : label}
    </Button>
  )
  const status = (
    <span role="status" className="sr-only">
      {pending && (pendingLabel ?? label)}
      {pending && canCancel && ', Cancel available'}
    </span>
  )

  if (cancelSide === 'none') {
    return (
      <>
        {button}
        {status}
        {connectNotice.dialog}
      </>
    )
  }

  const cancel = (
    <LoginWindowCancel
      visible={canCancel}
      testId={cancelTestId}
      onCancel={() => {
        focusAfterCancel()
        onCancel()
      }}
    />
  )
  return (
    <span className="inline-flex items-center gap-2">
      {cancelSide === 'left' && cancel}
      {button}
      {cancelSide === 'right' && cancel}
      {status}
      {connectNotice.dialog}
    </span>
  )
}

/** A list row's reconnect: its launch plus the login window's state. */
export type RowReconnect = Pick<LoginButtonProps, 'pending' | 'canCancel' | 'onCancel' | 'toolkit'> & { start: () => void }

/** The small Reconnect a list row shows for an account or server that must sign in again. */
export function RowReconnectButton({ reconnect, disabled }: { reconnect: RowReconnect; disabled?: boolean }) {
  return (
    <LoginButton
      size="xs"
      variant="outline"
      className="mx-1 h-6 shrink-0 px-2 text-xs"
      icon={<RefreshCw />}
      label="Reconnect"
      pendingLabel="Reconnecting…"
      pending={reconnect.pending}
      canCancel={reconnect.canCancel}
      onCancel={reconnect.onCancel}
      cancelSide="right"
      toolkit={reconnect.toolkit}
      disabled={disabled}
      onClick={(e) => {
        // The row itself toggles selection on click.
        e.stopPropagation()
        reconnect.start()
      }}
    />
  )
}
