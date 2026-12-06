import { useContext, useEffect, useRef, useState } from 'react'
import { Folder, Plus, Search } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { folderNameError } from '@shared/lib/volumes/volume-folders-schema'
import { useVolumeFolders } from '@renderer/hooks/use-volume-folders'
import { uniqueFolderName } from '@renderer/lib/agent-folders'
import { Button } from '@renderer/components/ui/button'
import { GamutLogo, gamutDrives } from '@renderer/components/volumes/platform-volume-setup'
import { VolumeSetupFolderContext, VolumeSetupFooter, VolumeSetupHeader } from '@renderer/components/volumes/volume-setup-layout'
import type { VolumeSetupProps } from '@renderer/components/volumes/volume-setup'
import { CHOICE, CHOICE_OFF, CHOICE_ON, RadioDot } from './team-brain-choices'

/** Past this many drives the box gets a filter. */
const FILTER_AFTER = 6
const NEW = 'new'
/** No drive has this id: nothing is chosen. */
const NONE = ''

/**
 * Team Brain's Gamut drive screen: a new drive, named and chosen, first; the org's drives below it. It says which drive
 * to use or what to call a new one, and set-up makes the drive once it has claimed the set-up and made its agent.
 *
 * Set-up's first question decides what it opens on. After "create a new Team Brain" the new drive is chosen, as above.
 * After "the company already keeps its knowledge somewhere" it is the org's drives alone, none chosen for them; an org
 * with no drive yet still gets the new one, the only way on.
 */
export function TeamBrainDriveScreen({ initialDetails, onSubmit, onBack, onCancel, isSaving, error, clearError }: VolumeSetupProps) {
  const mode = useContext(VolumeSetupFolderContext)
  const listing = useVolumeFolders(gamutDrives, {}, true)
  const drives = listing.data?.folders ?? []
  const [name, setName] = useState<string | null>(null)
  const [pick, setChosen] = useState<string | null>(null)
  const offersNew = mode !== 'existing' || drives.length === 0
  // Until one is picked: the new drive where it is offered, otherwise none.
  const chosen = pick ?? (offersNew ? NEW : NONE)
  const [query, setQuery] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const retryRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const draft = name ?? uniqueFolderName(drives, 'Team Brain')
  const loaded = listing.isSuccess

  const focusName = () => {
    const input = nameRef.current
    input?.focus()
    input?.setSelectionRange(input.value.length, input.value.length)
  }
  // The set-up dialog keeps focus on its own controls: put the caret at the end of the name once the screen is there.
  useEffect(() => { if (loaded && offersNew) focusName() }, [loaded, offersNew])

  // A failed read is retried from where focus lands.
  useEffect(() => { if (listing.isError) retryRef.current?.focus() }, [listing.isError])

  // A refused name is fixed where it was typed.
  useEffect(() => { if (error && chosen === NEW && !isSaving) focusName() }, [error, chosen, isSaving])

  const reset = () => { setProblem(null); clearError() }
  const q = query.trim().toLowerCase()
  const shown = q ? drives.filter(drive => drive.name.toLowerCase().includes(q)) : drives
  // A name the org already has means that drive: the button offers it, and saving uses it instead of asking for a copy.
  const listed = chosen === NEW ? drives.find(drive => drive.name === draft.trim()) : undefined
  const target = listed?.id ?? chosen
  // A pick the filter hides is not used: what Enter or the button saves is always on screen.
  const usable = target === NEW || shown.some(drive => drive.id === target)

  const submit = () => {
    if (isSaving || !loaded || !usable) return
    if (target !== NEW) return void onSubmit({ volumeId: target }, initialDetails)
    const invalid = folderNameError(draft)
    if (invalid) { setProblem(invalid); focusName(); return }
    // Kept as typed: once set-up has made the drive, a retry finds it listed under this name and uses it.
    setName(draft.trim())
    void onSubmit({ create: draft.trim() }, initialDetails)
  }

  const message = problem ?? error
  const newOn = target === NEW

  return <>
    <VolumeSetupHeader title={mode === 'new' ? 'Create a Gamut drive' : 'Choose a Gamut drive'} description={offersNew ? 'Create a drive your org shares, or use one it has.' : 'Use a drive your org shares.'} Logo={GamutLogo} steps={['Source', 'Details']} step={1} />
    {/* A held Enter is one press: its repeats never save again, not even after a save fails. */}
    <form className="space-y-4" onSubmit={event => { event.preventDefault(); submit() }} onKeyDownCapture={event => { if (event.key === 'Enter' && event.repeat) { event.preventDefault(); event.stopPropagation() } }}>
      {listing.isLoading && <div className="space-y-2" aria-busy="true" aria-label="Loading your Gamut drives">
        {[0, 1, 2].map(i => <div key={i} className="h-11 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />)}
      </div>}
      {listing.isError && <div role="alert" className="space-y-2 text-sm">
        <p className="text-destructive">{listing.error.message}</p>
        <Button ref={retryRef} type="button" variant="outline" size="sm" aria-disabled={listing.isFetching} onClick={() => { if (!listing.isFetching) void listing.refetch() }}>Try again</Button>
      </div>}
      {loaded && <div role="radiogroup" aria-label="Gamut drives" className="duration-200 animate-in fade-in motion-reduce:animate-none">
        {/* A label, so a press anywhere on the row lands in its name, and focusing the name chooses the row. */}
        {offersNew && <label className={cn(CHOICE, newOn ? CHOICE_ON : CHOICE_OFF, 'flex w-full cursor-text items-center gap-3 px-3.5 py-2')} data-testid="team-brain-new-drive">
          <Plus className={cn('size-4 shrink-0', newOn ? 'text-brand' : 'text-muted-foreground')} aria-hidden="true" />
          <input ref={nameRef} aria-label="New drive name" value={draft} readOnly={isSaving} maxLength={255} aria-invalid={!!problem}
            onFocus={() => { if (chosen !== NEW) { setChosen(NEW); reset() } }} onChange={event => { setName(event.target.value); setChosen(NEW); reset() }}
            className="h-8 min-w-0 flex-1 bg-transparent text-[13px] font-medium outline-none" />
          <span className="shrink-0 rounded-[5px] bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">New</span>
          <RadioDot checked={newOn} />
        </label>}
        {/* A refused new drive says why right under its name, where it is fixed. */}
        {message && newOn && <p role="alert" className="mt-2 px-1 text-sm text-destructive duration-200 animate-in fade-in slide-in-from-top-1 motion-reduce:animate-none">{message}</p>}
        {drives.length > 0 && <>
          {offersNew && <p className="mb-2 mt-6 text-[12px] font-medium text-muted-foreground">Or use an existing drive</p>}
          <div className="overflow-hidden rounded-lg border">
            {drives.length > FILTER_AFTER && <div className="flex items-center gap-2 border-b px-3">
              <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input aria-label="Filter drives" placeholder={`Filter ${drives.length} drives`} value={query} disabled={isSaving}
                onChange={event => setQuery(event.target.value)}
                // Enter here never saves. With one match it picks that drive and moves there, so a second Enter uses it.
                onKeyDown={event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  if (shown.length !== 1) return
                  setChosen(shown[0].id); reset()
                  listRef.current?.querySelector<HTMLElement>('[role="radio"]')?.focus()
                }} className="h-10 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground" />
            </div>}
            {/* Keeps its height while filtering, so the screen does not jump as you type. */}
            <div ref={listRef} className={cn('overflow-y-auto p-1', drives.length > FILTER_AFTER ? 'h-[220px]' : 'max-h-[220px]')}>
              {shown.map(drive => {
                const on = target === drive.id
                // Not disabled while saving, so focus stays where the save started.
                return <button key={drive.id} type="button" role="radio" aria-checked={on} aria-disabled={isSaving} onClick={() => { if (!isSaving) { setChosen(drive.id); reset() } }}
                  // Enter on the picked row uses it, as Enter on the name creates. On another row it picks, as a click does.
                  onKeyDown={event => { if (event.key === 'Enter' && on) { event.preventDefault(); submit() } }}
                  className={cn('flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors', on ? 'bg-brand/10' : 'hover:bg-muted')}>
                  <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="flex-1 truncate text-[13px] font-medium">{drive.name}</span>
                  <RadioDot checked={on} />
                </button>
              })}
              {shown.length === 0 && <p className="px-2.5 py-2 text-[13px] text-muted-foreground">No drives match “{query}”.</p>}
            </div>
          </div>
        </>}
      </div>}
      {message && !newOn && <p role="alert" className="text-sm text-destructive duration-200 animate-in fade-in slide-in-from-top-1 motion-reduce:animate-none">{message}</p>}
      <VolumeSetupFooter onBack={onBack} onCancel={onCancel} isSaving={isSaving} disabled={!loaded || !usable || (newOn && !draft.trim())}
        submitLabel={isSaving ? 'Setting up…' : newOn ? 'Create drive' : 'Use drive'} />
    </form>
  </>
}
