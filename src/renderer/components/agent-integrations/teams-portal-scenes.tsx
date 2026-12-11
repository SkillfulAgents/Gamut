import type { ReactNode } from 'react'
import { Bot, ChevronRight, Copy, Ellipsis, Plus } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'

export const portalGuideSteps = {
  'bot-id': ['Click Bots in the breadcrumb above Configure.', 'Copy the Bot Id next to your bot’s name. Entra calls this the Application (client) ID.'],
  secret: ['Open Client secrets in your bot’s sidebar.', 'Select New client secret.', 'Copy the new secret’s value.'],
  tenant: ['Under Entra ID, open Overview.', 'Copy the Tenant ID.'],
  https: ['Select HTTPS endpoint under Configure.', 'Paste the messaging endpoint from Gamut.', 'Select Save.'],
  socket: ['Select Socket mode under Configure.', 'Select Save.'],
} as const

type PortalGuide = keyof typeof portalGuideSteps
const sidebar = 'shrink-0 border-r border-black/10 bg-[#f5f5f5] dark:border-white/10 dark:bg-[#292929]'
const valueStyle = 'inline-flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 font-mono'
const spot = 'teams-guide-target bg-[#eeedfb] text-[#42428e] dark:bg-[#343454] dark:text-[#eeeeff]'

function Breadcrumb({ list, highlight }: { list: boolean; highlight: boolean }) {
  return <div className="flex h-6 shrink-0 items-center gap-1 border-b border-black/10 bg-[#f0f0f0] px-2 dark:border-white/10 dark:bg-[#303030]">
    Tools <ChevronRight size={10} /><span className={cn('px-1', highlight && spot)}>Bots</span>
    {!list && <><ChevronRight size={10} />Example agent</>}
  </div>
}

function BotSidebar({ secrets, highlight }: { secrets: boolean; highlight: boolean }) {
  return <div className={cn(sidebar, 'w-[32%] max-w-36')}>
    <div className="flex items-center gap-1 px-2 py-2 font-semibold"><Bot size={12} /> Example agent</div>
    {['Configure', 'Channels', 'Meeting event subscriptions', 'Client secrets'].map(label => (
      <div key={label} className={cn('truncate border-l-2 border-transparent py-0.5 pr-1 pl-2',
        label === (secrets ? 'Client secrets' : 'Configure') && 'border-l-[#5b5fc7] bg-black/5 dark:bg-white/10')}>
        <span className={cn(highlight && label === 'Client secrets' && spot)}>{label}</span>
      </div>
    ))}
  </div>
}

function BotList() {
  const grid = 'grid grid-cols-[1.1fr_1.4fr_auto] items-center gap-2 border-b border-black/10 px-1.5 py-1.5 dark:border-white/10'
  return <div className="px-3 py-1.5">
    <p className="text-xs font-semibold">Teams-managed bots</p>
    <span className="my-1.5 inline-flex items-center gap-1 font-semibold"><Plus size={10} />New bot</span>
    <div className={cn(grid, 'font-semibold')}><span>Bot Name</span><span>Bot Id</span><span>Actions</span></div>
    <div className={grid}>
      <span className="truncate">Example agent</span>
      <span className={cn(valueStyle, spot, 'w-fit')}>••••••••-••••-…</span><Ellipsis size={12} />
    </div>
  </div>
}

function DeliveryPanel({ kind, frame }: { kind?: 'https' | 'socket'; frame: number }) {
  const socket = kind === 'socket'
  const saving = kind && frame === portalGuideSteps[kind].length - 1
  return <div className="flex h-full flex-col">
    <div className="min-h-0 flex-1 px-2.5 pt-1.5">
      <p className="text-xs font-semibold">Configure</p>
      <p className="mt-1 mb-0.5 font-semibold">Delivery method</p>
      {['Socket mode', 'HTTPS endpoint'].map((label, index) => {
        const selected = index === (socket ? 0 : 1)
        return <div key={label} className="flex items-center py-0.5">
          <span className={cn('inline-flex items-center gap-1.5 px-1', kind && selected && frame === 0 && spot)}>
            <span className="grid size-2.5 place-items-center rounded-full border border-current">
              {selected && <span className="size-1 rounded-full bg-[#5b5fc7] dark:bg-[#aaaaf7]" />}
            </span>{label}
            {index === 0 && <span className="rounded-full bg-[#5b5fc7] px-1 text-[8px] leading-3 text-white">New</span>}
          </span>
        </div>
      })}
      <div className={cn('mt-0.5 ml-5 h-4 truncate rounded-sm border border-black/20 px-1 font-mono dark:border-white/20', socket && 'bg-black/5 opacity-50 dark:bg-white/5', kind === 'https' && frame === 1 && spot)}>
        {kind === 'https' && frame > 0 && 'https://…'}
      </div>
    </div>
    <div className="flex items-center gap-2 border-t border-black/10 px-2.5 py-1 dark:border-white/10">
      <span className={cn('rounded-sm px-2 py-px', kind ? 'bg-[#5b5fc7] text-white' : 'bg-black/5 text-gray-500 dark:bg-white/10', saving && 'teams-guide-target')}>Save</span>
      <span className="opacity-65">Discard</span>
    </div>
  </div>
}

function SecretPanel({ frame }: { frame: number }) {
  return <div className="space-y-2 p-2.5">
    <p className="text-xs font-semibold">Client secrets</p>
    <span className={cn('inline-flex items-center gap-1 px-1', frame === 1 && spot)}><Plus size={11} />New client secret</span>
    {frame === 2 && <div className="w-fit max-w-full rounded border border-black/10 p-2 dark:border-white/10">
      <p className="mb-1 font-semibold">Client secret</p>
      <span className={cn(valueStyle, spot)}>•••••••••••• <Copy size={10} /></span>
    </div>}
  </div>
}

function EntraOverview({ frame }: { frame: number }) {
  return <>
    <div className="flex h-6 shrink-0 items-center border-b border-black/10 bg-[#f3f4f5] px-2 font-semibold dark:border-white/10 dark:bg-[#303030]">Microsoft Entra admin center</div>
    <div className="flex min-h-0 flex-1">
      <div className={cn(sidebar, 'w-[32%] max-w-36 px-2 py-2')}>
        <p className="mb-1.5 font-semibold">Entra ID</p>
        <span className={cn('ml-1 inline-block px-1', frame === 0 && spot)}>Overview</span>
      </div>
      <div className="min-w-0 flex-1 p-2.5">
        <p className="text-xs font-semibold">Overview</p>
        <p className="mt-2 mb-1 font-semibold">Basic information</p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>Tenant ID</span><span className={cn(valueStyle, frame === 1 && spot)}>••••••••-••••-… <Copy size={10} /></span>
        </div>
      </div>
    </div>
  </>
}

export function TeamsPortalScene({ kind, frame }: { kind: PortalGuide; frame: number }) {
  let screen: ReactNode
  if (kind === 'tenant') {
    screen = <EntraOverview frame={frame} />
  } else {
    const list = kind === 'bot-id' && frame === 1
    const secrets = kind === 'secret' && frame > 0
    screen = <>
      <Breadcrumb list={list} highlight={kind === 'bot-id' && frame === 0} />
      {list ? <BotList /> : <div className="flex min-h-0 flex-1">
        <BotSidebar secrets={secrets} highlight={kind === 'secret' && frame === 0} />
        <div className="min-w-0 flex-1">
          {secrets ? <SecretPanel frame={frame} /> : <DeliveryPanel kind={kind === 'https' || kind === 'socket' ? kind : undefined} frame={frame} />}
        </div>
      </div>}
    </>
  }
  return <div aria-hidden="true" className="pointer-events-none flex h-[156px] w-full select-none flex-col overflow-hidden bg-white text-[10px] leading-[1.4] text-[#242424] dark:bg-[#1f1f1f] dark:text-[#f3f2f1]" style={{ fontFamily: '"Segoe UI", system-ui, sans-serif' }}>
    {screen}
  </div>
}
