import { useState } from 'react'
import { PageControls, RelatedSessions, type SortOrder } from '@renderer/components/sessions/related-sessions'
import { SortPopover } from '@renderer/components/sessions/sort-popover'
import { SectionHeader } from '@renderer/components/ui/section-header'
import { MoreVertical, RotateCcw } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@renderer/components/ui/collapsible'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@renderer/components/ui/context-menu'
import { Tabs, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'

type RelatedSessionItem = Parameters<typeof RelatedSessions>[0]['sessions'][number]

/** A run that was skipped before it started, newest first. */
export interface SkippedRun {
  id: string
  skippedAt: string
  body: string
}

type RunFilter = 'runs' | 'skipped'

interface RunHistorySectionProps {
  sessions: RelatedSessionItem[]
  /** When any, a Runs / Skipped filter shows these skipped runs. */
  skipped?: SkippedRun[]
  /** Starts a skipped run after all; without it skipped rows have no menu. */
  onRerunSkipped?: (runId: string) => void
  agentSlug: string
  formatDate: (date: string) => string
  formatSubtext?: (date: string) => string
  emptyMessage: string
  title?: string
  pageSize?: number
}

export function RunHistorySection({
  sessions,
  skipped,
  onRerunSkipped,
  agentSlug,
  formatDate,
  formatSubtext,
  emptyMessage,
  title = 'Run History',
  pageSize = 15,
}: RunHistorySectionProps) {
  const [sortOrder, setSortOrder] = useState<SortOrder>('newest')
  const [filter, setFilter] = useState<RunFilter>('runs')
  const skippedRuns = skipped ?? []
  const showSkipped = skippedRuns.length > 0 && filter === 'skipped'
  // The header stays the same on both filters, so the controls never move.
  const hasAnyRun = sessions.length > 0 || skippedRuns.length > 0

  const filterTabs = skippedRuns.length > 0 && (
    <Tabs value={filter} onValueChange={(value) => setFilter(value as RunFilter)}>
      <TabsList aria-label="Filter runs" className="h-6 p-0.5">
        <TabsTrigger value="runs" data-testid="run-history-filter-runs" className="h-5 px-2 py-0 text-xs">
          Runs
        </TabsTrigger>
        <TabsTrigger value="skipped" data-testid="run-history-filter-skipped" className="h-5 px-2 py-0 text-xs">
          Skipped
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )

  return (
    <div className="pb-6">
      <SectionHeader
        title={title}
        actions={(filterTabs || hasAnyRun) ? (
          <>
            {filterTabs}
            {hasAnyRun && <SortPopover value={sortOrder} onChange={setSortOrder} ariaLabel="Sort runs" />}
          </>
        ) : undefined}
      />
      {showSkipped ? (
        <SkippedRunList runs={skippedRuns} onRerun={onRerunSkipped} sortOrder={sortOrder} formatDate={formatDate} formatSubtext={formatSubtext} pageSize={pageSize} />
      ) : sessions.length > 0 ? (
        <RelatedSessions
          sessions={sessions}
          formatDate={formatDate}
          formatSubtext={formatSubtext}
          agentSlug={agentSlug}
          showIcon={false}
          showHeader={false}
          sortOrder={sortOrder}
          dateAsTitle
          pageSize={pageSize}
        />
      ) : (
        <EmptyRuns message={emptyMessage} />
      )}
    </div>
  )
}

function EmptyRuns({ message }: { message: string }) {
  return (
    <div className="rounded-card border border-dashed p-4 mt-3 text-sm text-muted-foreground">
      {message}
    </div>
  )
}

function SkippedRunList({ runs, onRerun, sortOrder, formatDate, formatSubtext, pageSize }: {
  runs: SkippedRun[]
  onRerun?: (runId: string) => void
  sortOrder: SortOrder
  formatDate: (date: string) => string
  formatSubtext?: (date: string) => string
  pageSize: number
}) {
  const [page, setPage] = useState(0)

  // The API sends newest first.
  const sorted = sortOrder === 'newest' ? runs : [...runs].reverse()
  const totalPages = Math.ceil(sorted.length / pageSize)
  const currentPage = Math.min(page, totalPages - 1)

  return (
    <div>
      <div className="divide-y divide-border/50">
        {sorted.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((run) => (
          <SkippedRunRow key={run.id} run={run} onRerun={onRerun} formatDate={formatDate} formatSubtext={formatSubtext} />
        ))}
      </div>
      <PageControls page={currentPage} totalPages={totalPages} onPageChange={setPage} />
    </div>
  )
}

function SkippedRunRow({ run, formatDate, formatSubtext, onRerun }: {
  run: SkippedRun
  formatDate: (date: string) => string
  formatSubtext?: (date: string) => string
  onRerun?: (runId: string) => void
}) {
  const line = (
    <div className="group relative">
      <CollapsibleTrigger className="w-full flex items-center gap-3 py-3 px-1 hover:bg-muted/50 transition-colors text-left cursor-pointer">
        <div className="flex-1 min-w-0 text-xs truncate flex items-center gap-2">
          <span>{formatDate(run.skippedAt)}</span>
          {formatSubtext && (
            <span className="text-xs font-normal text-muted-foreground">{formatSubtext(run.skippedAt)}</span>
          )}
        </div>
      </CollapsibleTrigger>
      {onRerun && (
        <div className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 touch:opacity-100 transition-opacity">
          {/* Opens the same menu a right-click on the row does, like a run row's button. */}
          <Button
            type="button"
            size="icon"
            variant="outline"
            className="h-6 w-6"
            aria-label="Actions for skipped run"
            data-testid={`skipped-run-menu-${run.id}`}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              e.currentTarget.dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom + 4 }),
              )
            }}
          >
            <MoreVertical className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  )

  return (
    <Collapsible data-testid={`skipped-run-${run.id}`}>
      {onRerun ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>{line}</ContextMenuTrigger>
          <ContextMenuContent className="w-56 rounded-popover p-2">
            <ContextMenuItem data-testid="rerun-skipped-item" onSelect={() => onRerun(run.id)}>
              <RotateCcw className="h-4 w-4 mr-2" />
              Rerun
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      ) : line}
      <CollapsibleContent className="pb-3 px-1">
        <pre className="max-h-80 overflow-auto rounded-item bg-muted p-3 text-xs whitespace-pre-wrap break-all">{run.body}</pre>
      </CollapsibleContent>
    </Collapsible>
  )
}
