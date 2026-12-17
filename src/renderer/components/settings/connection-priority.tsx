import { useState } from 'react'
import { GripVertical, X } from 'lucide-react'
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core'
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { CSS } from '@dnd-kit/utilities'
import { modelChoices, requiresPaidConsent } from '@shared/lib/llm-provider/model-priority'
import { ConnectionName } from './provider-select'
import { ModelPickerPopover } from './settings-model-select'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select'
import { useConnectionMutation } from '@renderer/hooks/use-llm-connections'
import type { ConnectionInfo, SavedRoute } from '@shared/lib/llm-provider/connection-schema'
import { SettingRow, SettingsCard, SettingsSection } from './setting-row'

interface Props {
  connections: ConnectionInfo[]
  routes: SavedRoute[]
  userId: string | null
  canManageShared: boolean
}

export function ConnectionPriority({ connections, routes, userId, canManageShared }: Props) {
  const [model, setModel] = useState('')
  const [personal, setPersonal] = useState(!canManageShared)
  const visible = connections.filter(c => c.isConfigured && (c.userId === null || (personal && c.userId === userId)))
  const owner = personal ? userId : null
  const saved = routes.filter(r => r.userId === owner)
  const available = new Map<string, ConnectionInfo[]>()
  for (const c of visible) {
    for (const item of c.catalog) {
      const accounts = available.get(item.id) ?? []
      accounts.push(c)
      available.set(item.id, accounts)
    }
  }
  const catalog = modelChoices(visible).catalog.filter(item => {
    const accounts = available.get(item.id) ?? []
    return saved.some(r => r.model === item.id) || (accounts.length > 1 && accounts.some(c => c.userId === owner))
  })
  for (const route of saved) {
    if (!available.has(route.model)) catalog.push({ id: route.model, label: route.model, supportedEfforts: [] })
  }
  if ((!userId && !canManageShared) || (!catalog.length && !(userId && canManageShared))) return null
  const selected = catalog.find(item => item.id === model) ?? catalog.find(item => item.id === saved[0]?.model) ?? catalog[0]
  const route = saved.find(r => r.model === selected?.id)
  const order = route?.connections ?? []
  return <SettingsSection title="Connection priority">
    <SettingsCard>
      {userId && canManageShared && <SettingRow name="Scope" right={
        <Select value={personal ? 'personal' : 'shared'} onValueChange={v => { setPersonal(v === 'personal'); setModel('') }}>
          <SelectTrigger aria-label="Scope"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="shared">Workspace</SelectItem><SelectItem value="personal">Personal</SelectItem></SelectContent>
        </Select>
      } />}
      {selected ? <>
        <SettingRow name="Model" right={<ModelPickerPopover catalog={catalog} model={selected.id} onPick={setModel} offerLatest={false} variant="row" />} />
        <PriorityEditor key={JSON.stringify([selected.id, personal, order])} model={selected.id} personal={personal}
          order={order} approved={route?.paidFallbackIds ?? []} choices={available.get(selected.id) ?? []} />
      </> : <p className="p-3 text-xs text-muted-foreground">No models have multiple connections.</p>}
    </SettingsCard>
  </SettingsSection>
}

function PriorityEditor({ model, personal, order, choices, approved }: {
  model: string; personal: boolean; order: string[]; choices: ConnectionInfo[]; approved: string[]
}) {
  const [ids, setIds] = useState(order)
  const save = useConnectionMutation()
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }))
  const find = (id: string) => choices.find(c => c.id === id)
  const [confirm, setConfirm] = useState(false)
  const paid = ids.slice(1).filter(id => {
    const choice = find(id)
    return choice && requiresPaidConsent(choice.provider) && !approved.includes(id)
  })
  const submit = () => save.mutate({
    path: '/priority/model', method: 'PUT', body: { model, connections: ids, personal, confirmedPaidIds: paid },
  })
  const options = choices.filter(c => !ids.includes(c.id) && (ids.length || !personal || c.userId))
  const changed = JSON.stringify(order) !== JSON.stringify(ids)
  const valid = (next: string[]) => (!personal || !next.length || !!find(next[0])?.userId) &&
    next.every(id => find(id))
  return <fieldset disabled={save.isPending} className="min-w-0 space-y-2 p-3 text-xs">
    <div className="flex items-center justify-between">
      <span className="font-medium">Provider order</span>
      <Button type="button" size="sm" disabled={(!changed && !paid.length) || !valid(ids)}
        onClick={() => paid.length ? setConfirm(true) : submit()}>{save.isPending ? 'Saving…' : 'Save'}</Button>
    </div>
    <AlertDialog open={confirm} onOpenChange={setConfirm}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Use paid accounts for {model}?</AlertDialogTitle>
          <AlertDialogDescription>
            If an earlier account runs out of quota, requests can charge {paid.map(id => find(id)?.name).join(', ')}.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={submit}>Confirm and save</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis]}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id) return
        const next = arrayMove(ids, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)))
        if (valid(next)) setIds(next)
      }}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        {ids.map((id, index) => <PriorityRow key={id} id={id} index={index} connection={find(id)}
          disabled={save.isPending || ids.length < 2}
          remove={() => setIds(ids.filter(item => item !== id))} />)}
      </SortableContext>
    </DndContext>
    {options.length > 0 && ids.length < 8 && <Select value="" onValueChange={id => setIds([...ids, id])}>
      <SelectTrigger aria-label="Add provider"><SelectValue placeholder={ids.length ? 'Add fallback' : 'Choose first provider'} /></SelectTrigger>
      <SelectContent>{options.map(c => <SelectItem key={c.id} value={c.id}><ConnectionName connection={c} label={c.name} /></SelectItem>)}</SelectContent>
    </Select>}
    {!valid(ids) && <p role="alert">Remove unavailable accounts{personal ? ' and put a personal account first' : ''}.</p>}
    {save.error && <p role="alert">{save.error.message}</p>}
  </fieldset>
}

function PriorityRow({ id, index, connection, disabled, remove }: {
  id: string; index: number; connection?: ConnectionInfo; disabled: boolean; remove: () => void
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id, disabled })
  const label = connection?.name ?? 'Unavailable'
  return <div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }}
    className={`relative flex items-center gap-2 rounded-item bg-background py-1 ${isDragging ? 'z-10 shadow-md' : ''}`}>
    <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} aria-label={`Move ${label}`} disabled={disabled}
      className="touch-none cursor-grab rounded-item p-1 text-muted-foreground hover:bg-accent active:cursor-grabbing disabled:invisible">
      <GripVertical className="size-4" />
    </button>
    <span className="tabular-nums text-muted-foreground">{index + 1}</span>
    {connection ? <ConnectionName connection={connection} label={label} className="flex-1" /> : <span className="flex-1">{label}</span>}
    {connection && requiresPaidConsent(connection.provider) && <span className="text-muted-foreground">Paid</span>}
    <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${label}`} onClick={remove}><X className="size-3.5" /></Button>
  </div>
}
