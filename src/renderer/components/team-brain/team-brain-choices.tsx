import { CalendarDays, Clock, FolderPlus, FolderSearch, Sunrise, type LucideIcon } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { TEAM_BRAIN_SCHEDULES, type TeamBrainLocationId, type TeamBrainOrigin, type TeamBrainSchedule } from '@shared/lib/config/team-brain-schema'
import { SCHEDULE_LABELS } from '@renderer/lib/team-brain/team-brain-format'
import { RECOMMENDED_LOCATION, TEAM_BRAIN_LOCATIONS, type TeamBrainLocation } from './team-brain-locations'

/**
 * The rigid set-up questions, whether there is a Team Brain already, where it
 * lives and how often it syncs, as choice cards.
 */

/** A choice card: hairline border, brand border when chosen. */
export const CHOICE =
  'relative rounded-lg border bg-background text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
export const CHOICE_ON = 'border-brand ring-1 ring-brand'
export const CHOICE_OFF = 'hover:border-foreground/25'

const SCHEDULE_ICONS: Record<TeamBrainSchedule, LucideIcon> = {
  hourly: Clock,
  daily: Sunrise,
  weekly: CalendarDays,
}

/** The trade-off each schedule makes, out of three: fresher context costs more syncs. */
const SCHEDULE_TRADEOFF: Record<TeamBrainSchedule, { freshness: number; cost: number }> = {
  hourly: { freshness: 3, cost: 3 },
  daily: { freshness: 2, cost: 2 },
  weekly: { freshness: 1, cost: 1 },
}

function Meter({ label, level }: { label: string; level: number }) {
  return (
    <span className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
      {label}
      <span className="flex gap-0.5" aria-label={`${level} of 3`}>
        {[1, 2, 3].map((n) => (
          <span key={n} className={cn('h-1.5 w-3 rounded-full', n <= level ? 'bg-foreground/60' : 'bg-foreground/10')} />
        ))}
      </span>
    </span>
  )
}

/** A radio dot: an empty ring, or a brand ring with a dot when chosen. */
export function RadioDot({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] bg-background',
        checked ? 'border-brand' : 'border-foreground/30',
      )}
    >
      {checked && <span className="size-2.5 rounded-full bg-brand duration-200 animate-in fade-in zoom-in-50 motion-reduce:animate-none" />}
    </span>
  )
}

export function Recommended() {
  return <span className="shrink-0 rounded-[5px] bg-brand/10 px-1.5 py-0.5 text-[11px] font-medium text-brand">Recommended</span>
}

/** Yes first: the cards answer "does your company already keep its knowledge somewhere?". */
const ORIGIN_ORDER: readonly TeamBrainOrigin[] = ['existing', 'new']

const ORIGINS: Record<TeamBrainOrigin, { Icon: LucideIcon; title: string; detail: string }> = {
  existing: {
    Icon: FolderSearch,
    title: 'Yes, use that folder',
    detail: 'Select the folder where your company keeps its docs and notes. Team Brain reads it and adds what it learns there.',
  },
  new: {
    Icon: FolderPlus,
    title: 'No, create a new Team Brain',
    detail: 'A new folder is made for it. You name the folder and choose where it goes. You can connect the apps your team works in later in set-up.',
  },
}

/**
 * Set-up's first question, asked about the company's knowledge and not about "a Team Brain", which someone setting one
 * up for the first time has no way to answer: use the folder they keep it in, or make a new one.
 */
export function OriginChoices({ value, onChoose }: { value: TeamBrainOrigin | null; onChoose: (origin: TeamBrainOrigin) => void }) {
  return (
    <div role="radiogroup" aria-label="Does your company already keep its knowledge somewhere?" className="grid grid-cols-2 gap-3">
      {ORIGIN_ORDER.map((origin) => {
        const { Icon, title, detail } = ORIGINS[origin]
        const on = origin === value
        return (
          <button
            key={origin}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChoose(origin)}
            data-testid={`team-brain-origin-${origin}`}
            className={cn(CHOICE, on ? CHOICE_ON : CHOICE_OFF, 'flex flex-col gap-5 px-4 py-5')}
          >
            <span className="flex w-full items-start justify-between">
              <Icon className="size-6 text-muted-foreground/70" strokeWidth={1.5} />
              <RadioDot checked={on} />
            </span>
            <span>
              <span className="block text-[14px] font-medium">{title}</span>
              <span className="mt-1.5 block text-[12px]/4 text-muted-foreground">{detail}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * Where Team Brain lives. The recommended home is one large card; every other home this window can use sits below in
 * a compact group. A home this window cannot use is left out, unless it is the set-up's stored choice. Asked where
 * the company's knowledge is already kept, no home is recommended: they are one group, in the homes' own order.
 */
export function LocationChoices({
  value,
  stored,
  recommend = true,
  onChoose,
  disabled,
}: {
  value: TeamBrainLocationId | null
  /** False where the question is which home holds what is there already, and recommending one would answer it. */
  recommend?: boolean
  /** The set-up's saved home, kept on screen even where this window cannot use it. */
  stored?: TeamBrainLocationId | null
  onChoose: (id: TeamBrainLocationId) => void
  disabled?: boolean
}) {
  const shown = TEAM_BRAIN_LOCATIONS.filter((location) => location.isAvailable() || location.id === stored)
  const recommended = recommend ? shown.find((location) => location.id === RECOMMENDED_LOCATION) : undefined
  const others = shown.filter((location) => location !== recommended)
  const choose = (location: TeamBrainLocation) => {
    if (disabled || !location.isAvailable()) return
    onChoose(location.id)
  }
  const card = (location: TeamBrainLocation, large: boolean) => {
    const on = value === location.id
    const available = location.isAvailable()
    return (
      <button
        key={location.id}
        type="button"
        role="radio"
        aria-checked={on}
        disabled={!available || (disabled && !on)}
        title={available ? location.description : location.unavailableReason}
        onClick={() => choose(location)}
        data-testid={`team-brain-location-${location.id}`}
        className={cn(CHOICE, on ? CHOICE_ON : CHOICE_OFF, large ? 'flex w-full items-center gap-4 p-5' : 'flex items-center gap-3 px-3.5 py-3')}
      >
        <location.Icon className={large ? 'size-10 shrink-0' : 'size-5 shrink-0'} />
        <span className="min-w-0 flex-1">
          <span className={large ? 'flex items-center gap-2 text-[15px] font-medium' : 'block text-[13px] font-medium'}>
            {location.name}
            {large && <Recommended />}
          </span>
          {large && <span className="mt-1 block text-[12px]/4 text-muted-foreground">{location.description}</span>}
          {!available && <span className="block text-[12px] text-muted-foreground">Desktop app only</span>}
        </span>
        <RadioDot checked={on} />
      </button>
    )
  }

  return (
    <div role="radiogroup" aria-label="Where it lives">
      {recommended && card(recommended, true)}
      {others.length > 0 && (
        <>
          {recommended && <p className="mb-2 mt-6 text-[12px] font-medium text-muted-foreground">Other storage</p>}
          <div className="grid grid-cols-2 gap-2">{others.map((location) => card(location, false))}</div>
        </>
      )}
    </div>
  )
}

/** How often Team Brain checks its sources: hourly, nightly (recommended) or weekly. */
export function ScheduleChoices({
  value,
  onChoose,
  disabled,
}: {
  value: TeamBrainSchedule | null
  onChoose: (schedule: TeamBrainSchedule) => void
  disabled?: boolean
}) {
  return (
    <div role="radiogroup" aria-label="Schedule" className="grid grid-cols-3 gap-3">
      {TEAM_BRAIN_SCHEDULES.map((option) => {
        const Icon = SCHEDULE_ICONS[option]
        const on = option === value
        return (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={disabled && !on}
            onClick={() => !disabled && onChoose(option)}
            data-testid={`team-brain-schedule-${option}`}
            className={cn(CHOICE, on ? CHOICE_ON : CHOICE_OFF, 'flex flex-col gap-5 px-3 py-5')}
          >
            <span className="flex w-full items-start justify-between">
              <Icon className="size-6 text-muted-foreground/70" strokeWidth={1.5} />
              <RadioDot checked={on} />
            </span>
            <span>
              <span className="flex flex-wrap items-center gap-1 text-[14px] font-medium">
                {SCHEDULE_LABELS[option].title}
                {option === 'daily' && <Recommended />}
              </span>
              <span className="mt-1.5 line-clamp-3 text-[12px]/4 text-muted-foreground">{SCHEDULE_LABELS[option].detail}</span>
            </span>
            <span className="mt-auto block w-full space-y-2 border-t pt-3.5">
              <Meter label="Freshness" level={SCHEDULE_TRADEOFF[option].freshness} />
              <Meter label="Cost" level={SCHEDULE_TRADEOFF[option].cost} />
            </span>
          </button>
        )
      })}
    </div>
  )
}
