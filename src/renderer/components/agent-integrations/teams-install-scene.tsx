import { ArrowLeft, ArrowUpToLine, Bell, Bot, CalendarDays, Ellipsis, FileArchive, MessageCircle, Phone, Plus, SquarePlus, Search, Settings, Share, Upload, X } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'

export const installGuideSteps = [
  'Open Store (Apps in some clients) using the square plus on the left.',
  'Click the gear on the right to open Manage your apps.',
  'Choose Upload an app. Check More options (…) if it’s hidden.',
  'Choose Upload a custom app. If you only see org options, follow “Installing through a Teams admin” below.',
  'Select the ZIP you downloaded from Gamut. Leave it zipped.',
  'On the app details screen, select Add beneath the agent’s name. Then open its chat or choose a chat or channel.',
]

const target = 'teams-guide-target'
const purpleAction = 'inline-flex items-center gap-1 rounded-sm bg-[#5b5fc7] px-2 py-0.5 font-semibold text-white'

export function TeamsInstallScene({ frame }: { frame: number }) {
  return (
    <div aria-hidden="true" className="pointer-events-none flex h-[156px] w-full select-none flex-col overflow-hidden bg-white text-[10px] leading-tight text-[#242424] dark:bg-[#202020] dark:text-[#ededed]" style={{ fontFamily: '"Segoe UI", system-ui, sans-serif' }}>
      <div className="flex h-5 shrink-0 items-center justify-center border-b border-black/10 bg-[#ebebeb] dark:border-white/10 dark:bg-[#292929]">
        <span className="flex h-3.5 w-1/2 items-center gap-1 rounded-sm bg-white px-1.5 text-[8px] text-[#616161] dark:bg-[#383838] dark:text-[#ccc]"><Search size={9} /> Search</span>
      </div>
      <div className="relative flex min-h-0 flex-1">
        <div className="flex w-8 shrink-0 flex-col items-center gap-2 border-r border-black/10 bg-[#f0f0f0] py-2 text-[#585858] dark:border-white/10 dark:bg-[#292929] dark:text-[#c8c8c8]">
          <Bell size={13} /><MessageCircle size={13} /><CalendarDays size={13} /><Phone size={13} />
          <span className={cn('flex flex-col items-center gap-0.5 text-[8px]', frame === 0 && target)}><SquarePlus size={15} />Store</span>
        </div>
        {frame === 0 ? (
          <div className="flex flex-1">
            <div className="w-1/2 border-r border-black/10 bg-[#fafafa] p-2 dark:border-white/10 dark:bg-[#292929]">
              <strong className="text-xs">Chat</strong>
              <div className="mt-2 flex gap-1 text-[8px]"><span className="rounded-full border px-1.5 py-0.5">Unread</span><span className="rounded-full border px-1.5 py-0.5">Channels</span></div>
            </div>
          </div>
        ) : frame === 1 ? (
          <div className="min-w-0 flex-1">
            <div className="flex h-8 items-center gap-2 border-b border-black/10 px-2 dark:border-white/10">
              <strong className="border-b-2 border-[#6264a7] py-1">Home</strong><span>Featured</span><span>Categories</span><span>Devices</span>
              <span className={cn('ml-auto p-0.5', target)}><Settings size={14} /></span>
            </div>
            <div className="p-2"><div className="flex items-center gap-1 rounded-sm border px-1.5 py-1 text-[#616161] dark:text-[#ccc]"><Search size={10} /> Search</div><strong className="mt-3 block">Popular on Teams</strong></div>
          </div>
        ) : (
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 border-b border-black/10 px-2 py-2 dark:border-white/10">
              <ArrowLeft size={10} /><span className="rounded-sm bg-[#5b5fc7] p-0.5 text-white"><Settings size={10} /></span><strong>Manage your apps</strong>
              <span className="border-b-2 border-[#6264a7]">Apps</span><span>Subscriptions</span>
            </div>
            <div className="flex items-center gap-2 border-b border-black/10 px-2 py-1.5 dark:border-white/10">
              <span className="inline-flex items-center gap-1 rounded-sm border px-1"><Plus size={10} />Get more apps</span>
              <span className={cn('inline-flex items-center gap-1 px-1', frame === 2 && target)}><ArrowUpToLine size={10} />Upload an app</span><Ellipsis size={12} />
            </div>
          </div>
        )}
        {frame >= 3 && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/25 px-4">
            <div className="w-full max-w-[265px] rounded-md border border-black/10 bg-white px-3 py-2.5 shadow-md dark:border-white/10 dark:bg-[#292929]">
              {frame === 3 ? (
                <>
                  <div className="mb-2 flex items-center justify-between"><strong className="text-xs">Upload an app</strong><X size={11} /></div>
                  <div className={cn('flex items-center gap-1.5 px-1 py-0.5', target)}><Upload size={12} />Upload a custom app</div>
                  <div className="mt-1.5 px-1 py-0.5">Upload an app to your org’s app catalog</div><div className="px-1 py-0.5">Submit an app to your org</div>
                </>
              ) : frame === 4 ? (
                <>
                  <strong className="text-xs">Downloads</strong>
                  <div className={cn('mt-3 flex items-center gap-2 bg-[#eeeffa] p-2 dark:bg-[#363555]', target)}><FileArchive size={16} />example-agent-teams.zip</div>
                </>
              ) : (
                <div className="flex gap-2.5">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[#eeedff] text-[#5652ac]"><Bot size={21} /></span>
                  <div className="min-w-0 flex-1"><strong className="text-sm">Example agent</strong><div>Gamut</div>
                    <div className="mt-2 flex items-center gap-2"><span className={cn(purpleAction, target)}>Add</span><Share size={12} /></div>
                  </div><X size={11} />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
