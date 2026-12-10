import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { Button } from '@renderer/components/ui/button'
import { Label } from '@renderer/components/ui/label'
import { Textarea } from '@renderer/components/ui/textarea'
import { useUpdateSettings } from '@renderer/hooks/use-settings'
import { SettingsCard, SettingsSection } from './setting-row'

const hostname = z.hostname()

function isSitePattern(site: string) {
  const host = site.replace(/^\*\./, '').toLowerCase()
  const bracketedAddress = site.startsWith('[') && site.endsWith(']')
  if (!bracketedAddress && !hostname.safeParse(host).success) return false
  // The matcher compares URL hostnames literally. An alias like 127.1 would
  // never match the 127.0.0.1 that the URL parser returns for that address.
  try {
    return new URL(`https://${host}`).hostname === host
  } catch {
    return false
  }
}

function readSites(text: string) {
  return [...new Set(text.split('\n').map(line => line.trim()).filter(Boolean))]
}

function useSiteList(sites: string[] | undefined) {
  const saved = sites?.join('\n') ?? ''
  const previousSaved = useRef(saved)
  const [draft, setDraft] = useState<string>()
  // Release a draft once the settings read confirms it. A refresh can update
  // either list independently while the other still has unsaved edits.
  useEffect(() => {
    const previous = previousSaved.current
    previousSaved.current = saved
    setDraft(current => {
      if (current === undefined) return undefined
      const edited = readSites(current).join('\n')
      return edited === saved || edited === previous ? undefined : current
    })
  }, [saved])

  const value = draft ?? saved
  const entries = readSites(value)
  const changed = draft !== undefined && entries.join('\n') !== saved
  const invalid = changed ? entries.find(site => !isSitePattern(site)) : undefined
  return { value, entries, changed, invalid, edit: (text: string) => setDraft(text === saved ? undefined : text) }
}

function SiteListField({ id, label, hint, list, disabled }: {
  id: string
  label: string
  hint: string
  list: ReturnType<typeof useSiteList>
  disabled: boolean
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Textarea
        id={id}
        rows={3}
        className="resize-y bg-background font-mono md:text-xs"
        autoCapitalize="none"
        spellCheck={false}
        disabled={disabled}
        value={list.value}
        onChange={event => list.edit(event.target.value)}
        aria-invalid={!!list.invalid}
        aria-describedby={`web-site-format ${id}-hint${list.invalid ? ` ${id}-error` : ''}`}
      />
      <p id={`${id}-hint`} className="text-[11px] text-muted-foreground">{hint}</p>
      {list.invalid && <p id={`${id}-error`} role="alert" className="break-words text-xs text-destructive">
        Enter a hostname such as example.com or *.example.com in place of “{list.invalid}”.
      </p>}
    </div>
  )
}

export function WebSiteRules({ allowedSites, blockedSites, disabled }: {
  allowedSites?: string[]
  blockedSites?: string[]
  disabled: boolean
}) {
  const allowed = useSiteList(allowedSites)
  const blocked = useSiteList(blockedSites)
  const update = useUpdateSettings()
  const locked = disabled || update.isPending
  const changed = allowed.changed || blocked.changed
  const save = () => update.mutate({
    ...(allowed.changed && { webAllowedSites: allowed.entries }),
    ...(blocked.changed && { webBlockedSites: blocked.entries }),
  })

  return (
    <SettingsSection title="Site rules">
      <SettingsCard>
        <div className="space-y-3 px-4 py-3">
          <p className="text-xs text-muted-foreground">
            These rules apply to searches and page reads handled by a web provider. Native web tools skip these rules.
          </p>
          <p id="web-site-format" className="text-[11px] text-muted-foreground">
            Enter one hostname per line. Use <code>example.com</code> for the domain itself and <code>*.example.com</code> for its subdomains.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <SiteListField id="web-allowed-sites" label="Allowed sites" list={allowed} disabled={locked}
              hint="Leave empty to allow all sites except blocked ones." />
            <SiteListField id="web-blocked-sites" label="Blocked sites" list={blocked} disabled={locked}
              hint="Blocked sites take precedence over allowed sites." />
          </div>
          <div className="flex items-center justify-end gap-3">
            {update.isError && <p role="alert" className="text-xs text-destructive">{update.error?.error || 'Could not save site rules. Try again.'}</p>}
            {update.isSuccess && !changed && <span role="status" className="text-xs text-muted-foreground">Saved</span>}
            <Button type="button" size="sm" disabled={locked || !changed || !!allowed.invalid || !!blocked.invalid} onClick={save}>
              {update.isPending ? 'Saving…' : 'Save site rules'}
            </Button>
          </div>
        </div>
      </SettingsCard>
    </SettingsSection>
  )
}
