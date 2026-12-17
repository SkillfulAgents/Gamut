import { requiresPaidConsent } from '@shared/lib/llm-provider/model-priority'
import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { Check, ChevronDown, GripVertical } from 'lucide-react'
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core'
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { CSS } from '@dnd-kit/utilities'
import { ConnectionName, ProviderSelect, connectionLabel } from './provider-select'
import { ProviderUsage } from './provider-usage'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Separator } from '@renderer/components/ui/separator'
import { useConnectionMutation } from '@renderer/hooks/use-llm-connections'
import type { ConnectionInfo, SavedRoute } from '@shared/lib/llm-provider/connection-schema'

export function ModelProviderMenu({ connections, value, model, routes, onChange, disabled }: {
  connections: ConnectionInfo[]; value?: string; model: string; routes?: SavedRoute[]; onChange: (id: string) => void; disabled?: boolean
}) {
  const current = connections.find(c => c.id === value)
  if (connections.length < 2 || !current?.canManage) {
    return <ProviderSelect connections={connections} value={value} onChange={onChange} disabled={disabled} />
  }
  return <SortableProviders connections={connections} current={current} model={model} routes={routes} onChange={onChange} disabled={disabled} />
}

function SortableProviders({ connections, current, model, routes, onChange, disabled }: {
  connections: ConnectionInfo[]; current: ConnectionInfo; model: string; routes?: SavedRoute[]; onChange: (id: string) => void; disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const choices = connections.filter(c => c.isConfigured && (c.userId === null || c.userId === current.userId))
  const saved = routes?.find(route => route.model === model && route.userId === current.userId)
  const first = saved?.connections[0] ?? current.id
  const order = saved && saved.connections.length > 1 ? saved.connections
    : [first, ...choices.filter(c => c.id !== first).map(c => c.id)]
  const select = (id: string) => {
    if (id !== current.id) onChange(id)
    setOpen(false)
  }
  return <>
    <Separator className="my-1.5 bg-border" />
    <div className="mx-2 flex items-center justify-between gap-2 text-xs">
      <span className="text-muted-foreground">Provider</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" aria-label="Connection" disabled={disabled} className="flex min-w-0 items-center gap-1 rounded-item px-1 py-1 hover:bg-accent">
            <ConnectionName connection={current} label={connectionLabel(current)} /><ChevronDown className="size-3.5 shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="max-h-[var(--radix-popover-content-available-height)] w-72 overflow-y-auto p-1"
          onOpenAutoFocus={event => event.preventDefault()}>
          <ProviderList connections={connections} current={current} select={select} onChange={onChange} model={model}
            order={order} saved={saved} choices={choices} disabled={!!disabled} />
        </PopoverContent>
      </Popover>
    </div>
  </>
}

function ProviderList({ connections, current, select, onChange, model, order, saved, choices, disabled }: {
  connections: ConnectionInfo[]; current: ConnectionInfo; select: (id: string) => void; onChange: (id: string) => void
  model: string; order: string[]; saved?: SavedRoute; choices: ConnectionInfo[]; disabled: boolean
}) {
  const save = useConnectionMutation()
  const canReorder = order.length > 1 && order.every(id => choices.some(c => c.id === id))
  const reorder = (ids: string[]) => {
    if (current.userId && !choices.find(c => c.id === ids[0])?.userId) {
      toast.error('Put a personal account first.')
      return
    }
    // Ordering available accounts must never enroll them in fallback.
    const connections = saved && saved.connections.length > 1 ? ids : ids.slice(0, 1)
    for (const id of connections.slice(1)) {
      const choice = choices.find(c => c.id === id)
      if (choice && requiresPaidConsent(choice.provider) && !saved?.paidFallbackIds?.includes(id)) {
        toast.error('Confirm this paid account in Settings → Model Providers first.')
        return
      }
    }
    save.mutate({ path: '/priority/model', method: 'PUT', body: { model, personal: !!current.userId, connections } }, {
      onSuccess: () => { if (ids[0] !== current.id) onChange(ids[0]) },
      onError: error => toast.error(error.message),
    })
  }
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }))
  const list = useRef<HTMLDivElement>(null)
  const [heights, setHeights] = useState<number[]>()
  const ordered = order.flatMap(id => connections.find(c => c.id === id) ?? [])
  const rows = [...ordered, ...connections.filter(c => !order.includes(c.id))]
  return <div ref={list} className="group/providers" data-dragging={heights ? '' : undefined}>
    <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis]}
      onDragStart={() => setHeights(Array.from(list.current?.querySelectorAll<HTMLElement>('[data-provider-row]') ?? [], row => row.offsetHeight))}
      onDragCancel={() => setHeights(undefined)}
      onDragEnd={({ active, over }) => {
        setHeights(undefined)
        const from = order.indexOf(String(active.id))
        const to = order.indexOf(String(over?.id))
        if (from >= 0 && to >= 0 && from !== to) reorder(arrayMove(order, from, to))
      }}>
      <SortableContext items={order} strategy={verticalListSortingStrategy}>
        {rows.map((connection, index) => <ProviderRow key={connection.id} connection={connection} current={current.id === connection.id}
          select={select} disabled={save.isPending || disabled} height={heights?.[index]} sortable={canReorder && order.includes(connection.id)} />)}
      </SortableContext>
    </DndContext>
  </div>
}

function ProviderRow({ connection, current, select, disabled, height, sortable }: {
  connection: ConnectionInfo; current: boolean; select: (id: string) => void; disabled: boolean; height?: number; sortable: boolean
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: connection.id, disabled: disabled || !sortable,
  })
  const label = connectionLabel(connection)
  return <div ref={setNodeRef} data-provider-row style={{ height, transform: CSS.Translate.toString(transform), transition }}
    className={`relative flex items-start overflow-hidden rounded-item bg-popover px-1 text-xs hover:bg-accent focus-within:bg-accent ${isDragging ? 'z-10 shadow-md' : ''}`}>
    <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} aria-label={`Move ${label}`}
      disabled={disabled || !sortable} className="mt-1 touch-none cursor-grab rounded-item p-1.5 text-muted-foreground hover:text-foreground active:cursor-grabbing disabled:invisible">
      <GripVertical className="size-3.5" />
    </button>
    <button type="button" disabled={disabled} aria-pressed={current} onClick={() => select(connection.id)} className="min-w-0 flex-1 py-2.5 pr-2 text-left">
      <span className="flex items-center justify-between gap-2">
        <ConnectionName connection={connection} label={label} />
        {current && <Check className="size-3.5 shrink-0" />}
      </span>
      <span className="hidden group-hover/providers:block group-has-[:focus-visible]/providers:block group-data-[dragging]/providers:block">
        <ProviderUsage connection={connection} compact />
      </span>
    </button>
  </div>
}
