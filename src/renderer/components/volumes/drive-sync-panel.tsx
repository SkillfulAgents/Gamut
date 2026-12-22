import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ZodError } from 'zod'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, ArrowLeft, ArrowLeftRight, ChevronRight, Cloud, FolderSync, Info, Laptop, SlidersHorizontal, TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { useAnalyticsTracking } from '@renderer/context/analytics-context'
import { useUser } from '@renderer/context/user-context'
import { RECOVERY, syncLimits, syncExclusions, type SyncPlan } from '@shared/lib/volumes/drive-sync'
import { SyncError, actionable, applySync, chooseDirectory, getSource, pairing, preview, resetInvalidPairing, withPairLock, type Direction, type Pairing, type Source } from './browser-folder-sync'

export function DriveSyncPanel({ id }: { id: string }) {
  const { user } = useUser()
  const client = useQueryClient()
  const queryKey = ['drive-sync', id, user?.id]
  const marker = JSON.stringify(queryKey)
  const { data, error, refetch } = useQuery({
    queryKey,
    // The hint only skips work. Google identity still determines the actual pairing.
    queryFn: () => localStorage.getItem(marker) ? getSource(id) : null,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  })
  // A drive co-owner can manage the definition without owning the Google account.
  if (error instanceof SyncError && error.status === 404) return null
  if (error && !data) return <div className="text-xs text-muted-foreground">
    Folder sync is unavailable. <Button size="xs" variant="link" onClick={() => refetch()}>Retry</Button>
  </div>
  if (data === undefined) return null
  return <FolderPair key={data?.key ?? marker} id={id} source={data} remember={source => {
    if (source) localStorage.setItem(marker, '1')
    else localStorage.removeItem(marker)
    client.setQueryData(queryKey, source)
  }} />
}

interface PendingSync { direction: Direction; pair: Pairing; plan: SyncPlan }
interface Progress { signal: AbortSignal; progress: (message: string) => void }

function FolderPair({ id, source, remember }: { id: string; source: Source | null; remember: (source: Source | null) => void }) {
  const { track } = useAnalyticsTracking()
  const client = useQueryClient()
  const [pair, setPair] = useState<Pairing | null>(null)
  const [invalidPair, setInvalidPair] = useState(false)
  const [busy, setBusy] = useState(!!source)
  const [pending, setPending] = useState<PendingSync>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState<ReactNode>()
  const [rules, setRules] = useState('')
  const [controller, setController] = useState<AbortController>()
  const activeTransfer = useRef<AbortController | null>(null)
  useEffect(() => () => activeTransfer.current?.abort(), [])
  useEffect(() => {
    if (!source?.canUpload) {
      setPending(undefined)
      activeTransfer.current?.abort()
    }
  }, [source?.canUpload])
  const [progress, setProgress] = useState('')
  const pairKey = source?.pairKey

  useEffect(() => {
    if (!pairKey) return
    let active = true
    pairing(pairKey).then(value => {
      if (active) {
        setPair(value)
        setRules(value?.exclusions?.join(', ') ?? '')
      }
    }).catch(cause => {
      if (!active) return
      setInvalidPair(cause instanceof ZodError)
      setError(cause instanceof ZodError
        ? 'Unreadable pairing. Reset to forget its history and keep all files.'
        : 'Cannot open the saved pairing. Check this browser’s site storage.')
    }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [pairKey])

  async function run(work: () => Promise<void>) {
    setBusy(true)
    setPending(undefined)
    setError('')
    setStatus('')
    try { await work() } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) {
        setError(cause instanceof Error ? cause.message : 'Sync interrupted. Try again.')
      }
    } finally { setBusy(false) }
  }

  const transfer = (work: (options: Progress) => Promise<void>) => run(async () => {
    const active = new AbortController()
    activeTransfer.current = active
    setController(active)
    try { await work({ signal: active.signal, progress: setProgress }) }
    catch (cause) {
      track('drive_sync_interrupted', { canceled: active.signal.aborted })
      if (!active.signal.aborted) throw cause
      setStatus('Stopped. Completed changes are kept. Retry to check unfinished transfers.')
    } finally {
      activeTransfer.current = null
      setController(undefined)
      setProgress('')
    }
  })
  const start = (direction: Direction) => transfer(async options => {
    if (!pair || !source) return
    const parsed = syncExclusions.safeParse(rules.split(',').map(value => value.trim()).filter(Boolean))
    if (!parsed.success) throw new Error('Use at most 100 exclusions of up to 256 characters each.')
    let current = pair
    if (JSON.stringify(parsed.data) !== JSON.stringify(pair.exclusions ?? [])) {
      current = { ...pair, exclusions: parsed.data, revision: crypto.randomUUID() }
      await withPairLock(source, pair, () => pairing(source.pairKey, current))
      setPair(current)
    }
    const plan = await preview(source, current, direction, options)
    options.signal.throwIfAborted()
    const job = { direction, pair: current, plan }
    if (plan.some(row => row.action === 'Download' || row.confirmEmpty)) setPending(job)
    else await finish(job, options)
  })
  const reset = () => run(async () => {
    if (!source) return
    await resetInvalidPairing(source.pairKey)
    setInvalidPair(false)
    setStatus('Pairing reset. All files were kept.')
  })
  const connect = () => run(async () => {
    const next = await chooseDirectory()
    const current = source ?? await getSource(id)
    // Site storage can be cleared independently of IndexedDB. Reopen the
    // existing pairing instead of overwriting it if its hint disappeared.
    if (!source && await pairing(current.pairKey).catch(() => true)) {
      remember(current)
      return
    }
    await withPairLock(current, null, () => pairing(current.pairKey, next))
    remember(current)
    setPair(next)
  })
  const disconnect = () => run(async () => {
    if (!source) return
    await withPairLock(source, pair, () => pairing(source.pairKey, null))
    remember(null)
    setPair(null)
    setRules('')
    setStatus('Disconnected. All files were kept.')
  })
  async function finish({ direction, pair, plan }: PendingSync, options: Progress, confirmed = false) {
    if (!source) return
    const changes = plan.filter(actionable)
    const transfers = changes.filter(row => row.action === 'Download' || row.action === 'Upload')
    const skipped = plan.filter(row => !actionable(row) && row.action !== 'Unchanged')
    try {
      const failures = changes.length ? await applySync(source, pair, changes, setPair, { ...options, confirmed }) : []
      const failed = new Set(failures.map(f => f.name))
      const completed = transfers.filter(row => !failed.has(row.name))
      track('drive_sync_completed', {
        direction, completed: completed.length, failed: failures.length, skipped: skipped.length,
        preCloseFailures: failures.filter(failure => failure.preClose).length,
      })
      if (failures.length) setError(`${failures.length} failed. ${failures[0].name} — ${failures[0].reason}`)
      setStatus(<>
        {completed.length > 0 && <p>{direction === 'Pull' ? 'Pulled' : 'Pushed'} {counted(completed.length, 'file')}.</p>}
        {!transfers.length && !skipped.length && !failures.length && 'No changes to sync.'}
        {skipped.length > 0 && <ChangeList rows={skipped} />}
        {failures.length > 1 && <details>
          <summary className="cursor-pointer">Show all failures</summary>
          <ul className="max-h-44 overflow-y-auto">{failures.map(f => <li key={f.name}><bdi>{f.name}</bdi> — {f.reason}</li>)}</ul>
        </details>}
      </>)
    } catch (cause) {
      if (!options.signal.aborted) setStatus('Completed changes are kept. Check for incomplete files before retrying.')
      throw cause
    } finally {
      if (direction === 'Push' && transfers.length) await client.invalidateQueries({ queryKey: ['volume-files', id] })
    }
  }

  return <section className="rounded-xl border bg-background px-3 py-2 space-y-2 text-xs" aria-label="Folder sync">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <div className="flex items-center gap-1.5 text-sm font-medium">
        <FolderSync className="size-4" /> Folder sync
        <Tooltip openOnTap delayDuration={150}>
          <TooltipTrigger asChild>
            <Button size="xs" variant="ghost" className="size-6 p-0 text-muted-foreground [&_svg]:size-3.5" aria-label="About folder sync">
              <Info />
            </Button>
          </TooltipTrigger>
          <TooltipContent collisionPadding={12} className="max-w-[min(20rem,calc(100vw-2rem))] space-y-2 py-2.5 leading-relaxed">
            {source && <p className="break-words">Google Drive · {source.folder} ({source.account})</p>}
            <p>Up to {syncLimits.files} per side, {syncLimits.fileSize} each and {syncLimits.total} total. Includes {syncLimits.depth}. Google Docs, Sheets and Slides are skipped.</p>
            <p>Pull updates this folder after confirmation. Files saved in the last 3 seconds are skipped. Deletions and conflicts are never applied.</p>
            <p>Previous versions are saved in {RECOVERY} up to {syncLimits.total} per pairing.</p>
            {source?.canUpload && <p>Push sends all eligible edits to Drive immediately. Check for secrets. Binary files are not scanned.</p>}
          </TooltipContent>
        </Tooltip>
      </div>
      <div className="flex items-center gap-1">
        {source && pair && <Popover>
          <PopoverTrigger asChild>
            <Button size="xs" variant="ghost" className="size-7 p-0 text-muted-foreground" aria-label="Folder sync settings" disabled={busy}><SlidersHorizontal /></Button>
          </PopoverTrigger>
          <PopoverContent align="end" collisionPadding={12} className="max-w-[calc(100vw-2rem)] space-y-3 text-xs">
            <div className="break-words">
              <p>Project · {pair.directory.name}</p>
              <p>Backups · {RECOVERY} / {pair.recoveryId}</p>
              <p>Drive · {source.folder} ({source.account})</p>
              {pair.lastSync && <p className="text-muted-foreground">Last sync {new Date(pair.lastSync).toLocaleString()}</p>}
            </div>
            <label className="block font-medium">Exclude files and folders
              <input className="my-1 w-full rounded border bg-background p-2 font-normal" value={rules} placeholder="personal, src/tmp, *.log"
                disabled={busy} onChange={event => { setRules(event.target.value); setStatus(''); setError('') }} />
            </label>
            <p className="text-muted-foreground">Separate names, paths or extensions with commas. Saved when you push or pull.</p>
            <Button variant="outline" size="xs" disabled={busy} onClick={disconnect}>Disconnect folder</Button>
          </PopoverContent>
        </Popover>}
        {invalidPair ? <Button variant="outline" size="xs" disabled={busy} onClick={reset}>Reset pairing</Button>
          : !pair ? <Button variant="soft" size="xs" disabled={busy} onClick={connect}>Sync with this computer</Button>
          : controller ? <Button variant="soft" size="xs" onClick={() => controller.abort()}>Cancel</Button>
          : <>
            {source?.canUpload && <Button size="xs" variant="outline" disabled={busy} onClick={() => start('Push')}>
              <ArrowUp className="size-3.5" />Push
            </Button>}
            <Button size="xs" variant="soft" disabled={busy} onClick={() => start('Pull')}>
              <ArrowDown className="size-3.5" />Pull
            </Button>
          </>}
      </div>
    </div>
    {source && pair && <div className="flex items-center gap-1.5 text-muted-foreground">
      <Laptop className="size-3.5 shrink-0" /><bdi className="truncate">{pair.directory.name}</bdi>
      {source?.canUpload ? <ArrowLeftRight className="size-3 shrink-0" /> : <ArrowLeft className="size-3 shrink-0" />}
      <Cloud className="size-3.5 shrink-0" /><bdi className="truncate">{source.folder}</bdi>
      {!source?.canUpload && <span className="ml-auto shrink-0">Download only</span>}
    </div>}
    {pending && <SyncConfirmation job={pending} cancel={() => setPending(undefined)}
      confirm={() => transfer(options => finish(pending, options, true))} />}
    {controller && <p role="status" className="break-all text-muted-foreground">{progress || 'Preparing…'}</p>}
    {error && <p role="alert" className="text-destructive break-words">{error}</p>}
    {status && <div role="status" className="break-words text-muted-foreground">{status}</div>}
  </section>
}

function SyncConfirmation({ job, confirm, cancel }: { job: PendingSync; confirm: () => void; cancel: () => void }) {
  const { direction, plan, pair } = job
  const pulling = direction === 'Pull'
  const transfers = plan.filter(row => row.action === (pulling ? 'Download' : 'Upload'))
  const updates = transfers.filter(row => row.file && row.hash).length
  const empty = transfers.filter(row => row.confirmEmpty)
  const changes = [counted(updates, 'update'), counted(transfers.length - updates, 'new file')].filter(Boolean).join(' and ')
  return <AlertDialog open onOpenChange={open => { if (!open) cancel() }}>
    <AlertDialogContent className="max-h-[90vh] overflow-y-auto">
      <AlertDialogHeader>
        <AlertDialogTitle>{pulling ? 'Pull changes from Google Drive?' : 'Push empty files to Google Drive?'}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-3">
            <p>
              {changes} in <bdi>{pulling ? pair.directory.name : 'Google Drive'}</bdi>.
              {updates > 0 && ' Previous versions will be backed up automatically.'}
            </p>
            {pulling && <Alert role="note"
              className="border-amber-500/30 bg-amber-500/10 p-3 text-left text-amber-950 dark:text-amber-200 [&>svg]:text-amber-700 dark:[&>svg]:text-amber-400">
              <TriangleAlert aria-hidden="true" className="size-4" />
              <AlertTitle className="mb-0 font-semibold leading-5">Risk of data loss</AlertTitle>
              <AlertDescription>
                Save and close your files. Pause agents and sync tools. Edits made during a pull can be lost even with backups.
              </AlertDescription>
            </Alert>}
          </div>
        </AlertDialogDescription>
      </AlertDialogHeader>
      {empty.length > 0 && <div className="text-sm text-destructive">
        The following files will be empty after this change.
        <ul className="max-h-32 overflow-y-auto">{empty.map(row => <li className="break-all" key={row.name}><bdi>{row.name}</bdi></li>)}</ul>
      </div>}
      <ChangeList rows={plan.filter(row => row.action !== 'Unchanged' && row.action !== 'Match' && row.action !== 'Forget')} />
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction onClick={confirm}>{direction} {counted(transfers.length, 'file')}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
}

function ChangeList({ rows }: { rows: SyncPlan }) {
  const [expanded, setExpanded] = useState(false)
  const groups = Map.groupBy(rows, row => row.action)
  const count = (action: SyncPlan[number]['action']) => groups.get(action)?.length ?? 0
  const oversized = rows.filter(row => row.oversizedBytes).length
  const skipped = count('Skipped') - oversized
  const summary = [
    count('Recently saved') && `${count('Recently saved')} recently saved`,
    count('Drive only') && `${count('Drive only')} on Drive`,
    counted(count('Download'), 'download'),
    counted(count('Upload'), 'upload'),
    counted(count('Conflict'), 'conflict'),
    count('Missing') && `${count('Missing')} missing`,
    count('Local only') && `${count('Local only')} local only`,
    skipped && `${skipped} skipped`,
    oversized && `${oversized} over ${syncLimits.fileSize}`,
  ].filter(Boolean).join(' · ')

  return <div className="text-xs">
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="flex min-h-7 items-center gap-1 rounded text-left font-medium hover:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring">
      <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-90' : ''}`} />
      <span><span className="sr-only">Sync changes · </span>{summary}</span>
    </button>
    <div hidden={!expanded}>
      <ul className="mt-1 max-h-44 overflow-y-auto divide-y">
        {rows.map(row => <li key={row.name} className="py-1.5">
          <div className="flex items-center justify-between gap-2">
            <bdi className="break-all">{row.name}</bdi>
            <span className="flex items-center gap-1 shrink-0 text-muted-foreground">
              {row.action === 'Download' && <ArrowDown className="size-3" />}
              {row.action === 'Upload' && <ArrowUp className="size-3" />}
              {row.action}{row.oversizedBytes && ` · over ${syncLimits.fileSize}`}
            </span>
          </div>
          {row.oversizedBytes && <p className="text-muted-foreground">{row.oversizedBytes.toLocaleString('en-US')} bytes</p>}
        </li>)}
      </ul>
      {count('Recently saved') > 0 && <p>Wait a few seconds and pull again.</p>}
      {skipped > 0 && <p className="text-muted-foreground">Check skipped files for duplicate names, renames, unsupported formats or possible secrets.</p>}
      {(count('Missing') > 0 || count('Conflict') > 0) && <p className="text-muted-foreground">Resolve conflicts and missing files manually. Both versions are preserved.</p>}
    </div>
  </div>
}

function counted(count: number, singular: string, plural = singular + 's') {
  return count && `${count} ${count === 1 ? singular : plural}`
}
