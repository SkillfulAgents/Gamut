import { useCallback, useRef, useState, type ReactNode } from 'react'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { ServiceIcon } from '@renderer/components/ui/service-icon'
import { getConnectNotice, type ShownConnectNotice } from '@renderer/lib/connect-notice'

/**
 * For whatever starts a connected-account login (`LoginButton`, the status
 * badge's Reconnect, an install arrival): `beforeLogin(toolkit, start)` runs
 * `start` at once when the service's catalog entry has no connect notice.
 * When it has one, it returns true and opens `dialog`, which the caller
 * renders; `start` then runs only from Agree, inside that click, so a window
 * it opens is not blocked. The dialog unmounts with its caller, so Agree
 * cannot start a login for a screen that is gone.
 */
export function useConnectNotice() {
  // Kept after an answer, closed, so the dialog can animate out.
  const [asked, setAsked] = useState<{ notice: ShownConnectNotice; start: () => void; open: boolean } | null>(null)

  const beforeLogin = useCallback((toolkit: string | undefined, start: () => void): boolean => {
    const notice = toolkit ? getConnectNotice({ toolkit }) : null
    if (!notice) {
      start()
      return false
    }
    setAsked({ notice, start, open: true })
    return true
  }, [])

  const dialog = asked && (
    <ConnectNoticeDialog
      notice={asked.notice}
      open={asked.open}
      onDecline={() => setAsked({ ...asked, open: false })}
      onAgree={() => {
        setAsked({ ...asked, open: false })
        asked.start()
      }}
    />
  )
  return { beforeLogin, dialog }
}

interface ConnectNoticeDialogProps {
  notice: ShownConnectNotice
  open: boolean
  onAgree: () => void
  onDecline: () => void
}

/**
 * The notice a login waits behind when its catalog entry has one. It renders
 * the catalog's `ConnectNotice` as given, with no per-service code. Only Agree
 * starts the login; Cancel, the X, Escape and a click outside all decline.
 * Google's policy: it never closes by itself and is never skipped, so there is
 * no "don't show again".
 */
function ConnectNoticeDialog({ notice, open, onAgree, onDecline }: ConnectNoticeDialogProps) {
  const contentRef = useRef<HTMLDivElement>(null)
  // No DialogTrigger for Radix to return focus to: the opener is whatever was pressed.
  const openerRef = useRef<Element | null>(null)
  return (
    // React events leave a portal through its React parents, and the button
    // that owns this dialog often sits in a row that opens on click.
    <span role="presentation" className="contents" onClick={(event) => event.stopPropagation()}>
      <Dialog open={open} onOpenChange={(next) => { if (!next) onDecline() }}>
        <DialogContent
          ref={contentRef}
          className="max-w-md overflow-y-auto focus:outline-none"
          data-testid="connect-notice-dialog"
          // The dialog itself takes focus, so a stray Enter cannot agree.
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            openerRef.current = document.activeElement
            contentRef.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (openerRef.current instanceof HTMLElement) openerRef.current.focus()
          }}
        >
          <DialogHeader className="items-center space-y-3 pt-2 sm:text-center">
            <div className="flex items-center gap-3" aria-hidden="true">
              <LogoTile>
                <img src={`${import.meta.env.BASE_URL}icon-192.png`} alt="" className="size-9 object-contain" />
              </LogoTile>
              <span className="flex gap-1">
                {[0, 1, 2].map((dot) => <span key={dot} className="size-1.5 rounded-full bg-muted-foreground/30" />)}
              </span>
              <LogoTile>
                <ServiceIcon key={notice.iconSlug} slug={notice.iconSlug} className="size-7" />
              </LogoTile>
            </div>
            <DialogTitle className="leading-snug">Connect {notice.name}</DialogTitle>
          </DialogHeader>

          <DialogDescription asChild>
            <div className="divide-y rounded-card border px-4">
              <Section title="What Gamut can access">{notice.access}</Section>
              <Section title="Who it’s shared with">{notice.sharing}</Section>
              <Section title="You’re in control">
                {notice.terms && (
                  <span className="mb-1.5 block">
                    {notice.terms.map((part, index) => typeof part === 'string'
                      ? part
                      : <OutboundLink key={index} href={part.href}>{part.text}</OutboundLink>)}
                  </span>
                )}
                You’ll sign in and confirm permissions on {notice.signInWith}’s page.
                <span className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
                  {notice.links.map((link) => <OutboundLink key={link.href} href={link.href}>{link.text}</OutboundLink>)}
                </span>
              </Section>
            </div>
          </DialogDescription>

          <DialogFooter className="gap-2 sm:space-x-0">
            <Button variant="outline" onClick={onDecline}>Cancel</Button>
            <Button onClick={onAgree} data-testid="connect-notice-agree">Agree and continue to {notice.signInWith}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}

function LogoTile({ children }: { children: ReactNode }) {
  return (
    <span className="flex size-12 items-center justify-center rounded-card border bg-white dark:bg-zinc-200">
      {children}
    </span>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="py-3">
      <h3 className="font-medium text-foreground">{title}</h3>
      <p className="mt-0.5">{children}</p>
    </section>
  )
}

/** `target="_blank"` opens a tab on the web and the person's browser on the desktop. */
function OutboundLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-2 hover:no-underline">
      {children}
    </a>
  )
}
