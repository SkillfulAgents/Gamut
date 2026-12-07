import { useRef, type ReactNode } from 'react'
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
import { usePendingGoogleAccess, type PendingGoogleAccess } from '@renderer/lib/google-access-consent'
import { GOOGLE_DATA_HELP_URL, PRIVACY_POLICY_URL } from '@renderer/lib/google-access-notice'

/**
 * The notice every Google login waits behind (`afterGoogleAccessConsent`).
 * Mounted once, at the app's root. Only Agree starts the login; Cancel, the X,
 * Escape and a click outside all decline. Google's policy: it never closes by
 * itself and is never skipped, so there is no "don't show again".
 */
export function GoogleAccessDialog() {
  const pending = usePendingGoogleAccess()
  // Kept through the closing animation, when nothing is pending any more.
  const shownRef = useRef<PendingGoogleAccess | null>(null)
  // No trigger for Radix to return focus to: the button clicked is anywhere in the app.
  const openerRef = useRef<HTMLElement | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  if (pending && pending !== shownRef.current) {
    shownRef.current = pending
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  const notice = shownRef.current?.notice
  if (!notice) return null

  return (
    <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) pending?.decline() }}>
      <DialogContent
        ref={contentRef}
        className="max-w-md overflow-y-auto focus:outline-none"
        data-testid="google-access-dialog"
        // The dialog itself takes focus, so a stray Enter cannot agree.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          contentRef.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          openerRef.current?.focus()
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
              You’ll sign in and confirm permissions on Google’s page.
              <span className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
                <OutboundLink href={PRIVACY_POLICY_URL}>Privacy policy</OutboundLink>
                <OutboundLink href={GOOGLE_DATA_HELP_URL}>How to disconnect and delete your data</OutboundLink>
              </span>
            </Section>
          </div>
        </DialogDescription>

        <DialogFooter className="gap-2 sm:space-x-0">
          <Button variant="outline" onClick={() => pending?.decline()}>Cancel</Button>
          <Button onClick={() => pending?.agree()} data-testid="google-access-agree">Agree and continue to Google</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
