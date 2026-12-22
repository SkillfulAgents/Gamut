import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ZodError } from 'zod'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, ArrowLeft, ArrowLeftRight, ChevronRight, Cloud, RefreshCw, FolderSync, Info, Laptop, SlidersHorizontal, TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { FileTypeIcon } from '@renderer/components/ui/file-type-icon'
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
import { SyncError, selectedChanges, applySync, chooseDirectory, getSource, pairing, preview, resetInvalidPairing, withPairLock, type Direction, type Pairing, type Source } from './browser-folder-sync'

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

const isTransfer = (row: SyncPlan[number]) => row.action === 'Upload' || row.action === 'Download'
const visible = (row: SyncPlan[number]) => row.action !== 'Match' && row.action !== 'Forget' && row.action !== 'Unchanged'

interface PendingSync { direction: Direction; pair: Pairing; changes: SyncPlan; remaining: SyncPlan }
interface Progress { signal: AbortSignal; progress: (message: string) => void }

function FolderPair({ id, source, remember }: { id: string; source: Source | null; remember: (source: Source | null) => void }) {
  const { track } = useAnalyticsTracking()
  const client = useQueryClient()
  const [pair, setPair] = useState<Pairing | null>(null)
  const [invalidPair, setInvalidPair] = useState(false)
  const [busy, setBusy] = useState(!!source)
  const [snapshot, setSnapshot] = useState<SyncPlan>()
  const outgoing = snapshot?.filter(row => row.action === 'Upload').length
  const incoming = snapshot?.filter(row => row.action === 'Download').length
  const [pending, setPending] = useState<PendingSync>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState<ReactNode>()
  const [rules, setRules] = useState('')
  const [controller, setController] = useState<AbortController>()
  const activeTransfer = useRef<AbortController | null>(null)
  useEffect(() => () => activeTransfer.current?.abort(), [])
  useEffect(() => {
    setSnapshot(undefined)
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
    setSnapshot(undefined)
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
  const start = (direction: Direction | 'Check') => transfer(async options => {
    if (!pair || !source) return
    const parsed = syncExclusions.safeParse(rules.split(',').map(value => value.trim()).filter(Boolean))
    if (!parsed.success) throw new Error('Use at most 100 exclusions of up to 256 characters each.')
    let current = pair
    if (JSON.stringify(parsed.data) !== JSON.stringify(pair.exclusions ?? [])) {
      current = { ...pair, exclusions: parsed.data, revision: crypto.randomUUID() }
      if (direction !== 'Check') {
        await withPairLock(source, pair, () => pairing(source.pairKey, current))
        setPair(current)
      }
    }
    const plan = await preview(source, current, direction, options)
    options.signal.throwIfAborted()
    const rows = plan.filter(visible)
    if (direction === 'Check') {
      setSnapshot(rows)
      if (!rows.length) setStatus('No changes to sync.')
      return
    }
    const changes = selectedChanges(plan, direction)
    const selected = new Set(changes)
    const job = { direction, pair: current, changes, remaining: rows.filter(row => !selected.has(row)) }
    if (changes.some(row => isTransfer(row) && (direction === 'Sync' || row.action === 'Download' || row.confirmEmpty))) {
      setSnapshot(rows)
      setPending(job)
    } else await finish(job, options)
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
  async function finish({ direction, pair, changes, remaining }: PendingSync, options: Progress, confirmed = false) {
    if (!source) return
    const transfers = changes.filter(isTransfer)
    try {
      const failures = changes.length ? await applySync(source, pair, changes, setPair, { ...options, confirmed }) : []
      const failed = new Set(failures.map(f => f.name))
      const completed = transfers.filter(row => !failed.has(row.name))
      track('drive_sync_completed', {
        direction, completed: completed.length, failed: failures.length, skipped: remaining.filter(row => !isTransfer(row)).length,
        preCloseFailures: failures.filter(failure => failure.preClose).length,
      })
      if (failures.length) setError(`${failures.length} failed. ${failures[0].name} — ${failures[0].reason}`)
      // A failed transfer may already have committed. Don't guess its current state.
      if (!failures.length) setSnapshot(remaining)
      if (!transfers.length && !remaining.length) setStatus('No changes to sync.')
      if (completed.length || failures.length > 1) setStatus(<>
        {completed.length > 0 && <p>{direction === 'Pull' ? 'Pulled' : direction === 'Push' ? 'Pushed' : 'Synced'} {counted(completed.length, 'file')}.</p>}
        {failures.length > 1 && <details>
          <summary className="cursor-pointer">Show all failures</summary>
          <ul className="max-h-44 overflow-y-auto">{failures.map(f => <li key={f.name}><bdi>{f.name}</bdi> — {f.reason}</li>)}</ul>
        </details>}
      </>)
    } catch (cause) {
      if (!options.signal.aborted) setStatus('Completed changes are kept. Check for incomplete files before retrying.')
      throw cause
    } finally {
      if (transfers.some(row => row.action === 'Upload')) await client.invalidateQueries({ queryKey: ['volume-files', id] })
    }
  }

  return <section className="[container-type:inline-size] rounded-xl border bg-background px-3 py-2 space-y-1.5 text-xs" aria-label="Folder sync">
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
            <p>Check for changes compares both folders without moving files. Counts show the last check. Every transfer starts with a fresh check.</p>
            <p>Pull updates this folder after confirmation. Files saved in the last 3 seconds are skipped. Deletions and conflicts are never applied.</p>
            <p>Previous versions are saved in {RECOVERY} up to {syncLimits.total} per pairing.</p>
            {source?.canUpload && <p>Push sends all eligible edits to Drive immediately. Check for secrets. Binary files are not scanned.</p>}
          </TooltipContent>
        </Tooltip>
      </div>
      <div className="flex items-center gap-0.5">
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
                disabled={busy} onChange={event => { setRules(event.target.value); setSnapshot(undefined); setStatus(''); setError('') }} />
            </label>
            <p className="text-muted-foreground">Separate names, paths or extensions with commas. Saved on Push, Pull or Sync all.</p>
            <Button variant="outline" size="xs" disabled={busy} onClick={disconnect}>Disconnect folder</Button>
          </PopoverContent>
        </Popover>}
        {invalidPair ? <Button variant="outline" size="xs" disabled={busy} onClick={reset}>Reset pairing</Button>
          : !pair ? <Button variant="soft" size="xs" disabled={busy} onClick={connect}>Sync with this computer</Button>
          : controller ? <Button variant="soft" size="xs" onClick={() => controller.abort()}>Cancel</Button>
          : <>
            <Tooltip delayDuration={150}>
              <TooltipTrigger asChild>
                <Button size="xs" variant="ghost" className="size-7 p-0 text-muted-foreground" aria-label="Check for changes"
                  disabled={busy} onClick={() => start('Check')}><RefreshCw /></Button>
              </TooltipTrigger>
              <TooltipContent>Check for changes without transferring files</TooltipContent>
            </Tooltip>
            {source?.canUpload && <TransferButton direction="Push" count={outgoing} disabled={busy} start={start} />}
            <TransferButton direction="Pull" count={incoming} disabled={busy} start={start} />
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
    {snapshot && snapshot.length > 0 && <ChangeList rows={snapshot}
      syncAll={source?.canUpload && outgoing && incoming ? () => start('Sync') : undefined} />}
  </section>
}

function TransferButton({ direction, count, disabled, start }: {
  direction: 'Push' | 'Pull'; count?: number; disabled: boolean; start: (direction: Direction) => void
}) {
  const Icon = direction === 'Push' ? ArrowUp : ArrowDown
  return <Button size="xs" variant={direction === 'Push' ? 'outline' : 'soft'} className="ml-1 px-2"
    aria-label={direction} aria-description={count === undefined ? undefined : `${count} files at last check`}
    title={direction === 'Push' ? 'Push local changes to Drive' : 'Pull changes from Drive'}
    disabled={disabled} onClick={() => start(direction)}>
    <Icon /><span className="[@container(max-width:349px)]:hidden">{direction}</span>
    {count !== undefined && <span className="tabular-nums text-muted-foreground">{count}</span>}
  </Button>
}

function SyncConfirmation({ job, confirm, cancel }: { job: PendingSync; confirm: () => void; cancel: () => void }) {
  const { direction, pair } = job
  const transfers = job.changes.filter(isTransfer)
  const downloads = transfers.filter(row => row.action === 'Download').length
  const uploads = transfers.length - downloads
  const pulling = downloads > 0
  const syncing = direction === 'Sync'
  const updates = transfers.filter(row => row.file && row.hash).length
  const empty = transfers.filter(row => row.confirmEmpty)
  const changes = [counted(updates, 'update'), counted(transfers.length - updates, 'new file')].filter(Boolean).join(' and ')
  return <AlertDialog open onOpenChange={open => { if (!open) cancel() }}>
    <AlertDialogContent className="max-h-[90vh] overflow-y-auto">
      <AlertDialogHeader>
        <AlertDialogTitle>{syncing ? 'Sync with Google Drive?' : pulling ? 'Pull changes from Google Drive?' : 'Push empty files to Google Drive?'}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-3">
            <p>
              {syncing ? <>
                {uploads > 0 && `Push ${counted(uploads, 'file')} to Google Drive. `}
                {pulling && <>Pull {counted(downloads, 'file')} into <bdi>{pair.directory.name}</bdi>.</>}
              </>
                : <>{changes} in <bdi>{pulling ? pair.directory.name : 'Google Drive'}</bdi>.</>}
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
      <ChangeList rows={[...transfers, ...job.remaining.filter(row => !isTransfer(row))]} confirmation />
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction onClick={confirm}>{direction} {counted(transfers.length, 'file')}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
}

function counted(count: number, singular: string, plural = singular + 's') {
  return count && `${count} ${count === 1 ? singular : plural}`
}

function ChangeList({ rows, syncAll, confirmation }: { rows: SyncPlan; syncAll?: () => void; confirmation?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const uploads = rows.filter(row => row.action === 'Upload')
  const downloads = rows.filter(row => row.action === 'Download')
  const blocked = rows.filter(row => !isTransfer(row))
  const count = (action: SyncPlan[number]['action']) => blocked.filter(row => row.action === action).length
  const oversized = blocked.filter(row => row.oversizedBytes).length
  const skipped = count('Skipped') - oversized
  const summary = [
    ...(confirmation ? [counted(uploads.length, 'upload'), counted(downloads.length, 'download')]
      : [counted(uploads.length + downloads.length, 'change')]),
    counted(count('Conflict'), 'conflict'),
    count('Missing') && `${count('Missing')} missing`,
    count('Local only') && `${count('Local only')} local only`,
    count('Recently saved') && `${count('Recently saved')} recently saved`,
    skipped && `${skipped} skipped`,
    oversized && `${oversized} over ${syncLimits.fileSize}`,
  ].filter(Boolean).join(' · ')

  return <div className="min-w-0 text-xs">
    <div className="flex items-center gap-2">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="flex min-h-6 min-w-0 flex-1 items-center gap-1 rounded text-left font-medium text-muted-foreground hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
        <ChevronRight className={`size-3.5 shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`} />
        <span><span className="sr-only">Sync changes · </span>{summary}</span>
      </button>
      {syncAll && <Button size="xs" variant="link" className="h-6 px-1 text-xs" onClick={syncAll}>Sync all</Button>}
    </div>
    {expanded && <ul className="mt-1 max-h-64 overflow-y-auto overscroll-contain border-t pt-1">
      <ChangeGroup title="Outgoing" rows={uploads} icon={ArrowUp} />
      <ChangeGroup title="Incoming" rows={downloads} icon={ArrowDown} />
      <ChangeGroup title="Needs attention" rows={blocked} icon={TriangleAlert}>
        {count('Recently saved') > 0 && <li className="pt-1 text-muted-foreground">Wait a few seconds and pull again.</li>}
        {skipped > 0 && <li className="pt-1 text-muted-foreground">Check skipped files for duplicate names, renames, unsupported formats or possible secrets.</li>}
        {(count('Missing') > 0 || count('Conflict') > 0) && <li className="pt-1 text-muted-foreground">Resolve conflicts and missing files manually.</li>}
      </ChangeGroup>
    </ul>}
  </div>
}

function ChangeGroup({ title, rows, icon: Icon, children }: { title: string; rows: SyncPlan; icon: typeof ArrowUp; children?: ReactNode }) {
  const [open, setOpen] = useState(true)
  if (!rows.length) return null
  return <>
    <li>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex h-7 w-full items-center gap-1.5 rounded px-1 text-left font-medium hover:bg-muted focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
        <ChevronRight className={`size-3 text-muted-foreground ${open ? 'rotate-90' : ''}`} />
        <Icon className="size-3.5 text-muted-foreground" />{title}
        <span className="ml-auto rounded-full bg-muted px-1.5 text-[11px] tabular-nums">{rows.length}</span>
      </button>
    </li>
    {open && rows.map(row => <ChangeRow key={row.name} row={row} />)}
    {open && children}
  </>
}

function ChangeRow({ row }: { row: SyncPlan[number] }) {
  const { name, action, oversizedBytes } = row
  const split = name.lastIndexOf('/')
  const label = name.slice(split + 1)
  const folder = name.slice(0, Math.max(0, split))
  const edited = !!row.hash && !!row.file
  const transfer = isTransfer(row)
  const status = oversizedBytes ? `Over ${syncLimits.fileSize}` : !transfer ? action : edited ? 'Modified' : 'Added'
  return <li title={name} className="rounded pl-5 pr-1.5 hover:bg-muted/60">
    <div className="flex h-6 min-w-0 items-center gap-1.5">
      <FileTypeIcon filename={label} className="text-muted-foreground" />
      <bdi className="truncate">{label}</bdi>
      {folder && <bdi className="min-w-0 max-w-[45%] shrink-[3] truncate text-muted-foreground">{folder}</bdi>}
      <span title={status} className={`ml-auto shrink-0 text-[11px] font-medium ${!transfer
        ? 'text-amber-700 dark:text-amber-400' : edited ? 'text-blue-600 dark:text-blue-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
        {transfer ? <><span aria-hidden="true">{edited ? 'M' : 'A'}</span><span className="sr-only">{status}</span></> : status}
      </span>
    </div>
    {oversizedBytes && <div className="pl-5 text-muted-foreground">{oversizedBytes.toLocaleString('en-US')} bytes</div>}
  </li>
}
