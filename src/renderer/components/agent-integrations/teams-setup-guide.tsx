import { useEffect, useId, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, MonitorPlay, Pause, Play, RotateCcw } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { installGuideSteps, TeamsInstallScene } from './teams-install-scene'
import { portalGuideSteps, TeamsPortalScene } from './teams-portal-scenes'
import './teams-setup-guide.css'

type Guide = keyof typeof portalGuideSteps | 'install'

const titles: Record<Guide, string> = {
  'bot-id': 'Bot ID walkthrough',
  secret: 'Client secret walkthrough',
  tenant: 'Tenant ID walkthrough',
  https: 'HTTPS endpoint walkthrough',
  socket: 'Socket mode walkthrough',
  install: 'Teams installation walkthrough',
}

const control = 'inline-flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline disabled:opacity-30'

function Walkthrough({ kind }: { kind: Guide }) {
  const steps = kind === 'install' ? installGuideSteps : portalGuideSteps[kind]
  const [frame, setFrame] = useState(0)
  const [playing, setPlaying] = useState(() => !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const last = frame === steps.length - 1
  const running = playing && !last

  useEffect(() => {
    if (!running) return
    const timer = window.setTimeout(() => setFrame(frame + 1), 3600)
    const stop = () => setPlaying(false)
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    window.addEventListener('blur', stop)
    document.addEventListener('visibilitychange', stop)
    motion?.addEventListener('change', stop)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', stop)
      document.removeEventListener('visibilitychange', stop)
      motion?.removeEventListener('change', stop)
    }
  }, [running, frame])

  const move = (to: number) => {
    setPlaying(false)
    setFrame(to)
  }
  const playbackLabel = running ? 'Pause guide' : last ? 'Replay guide' : 'Play guide'
  return <div className="overflow-hidden rounded-md border bg-background" role="group" aria-label={titles[kind]}>
    <div key={frame} className="duration-200 animate-in fade-in motion-reduce:animate-none">
      {kind === 'install' ? <TeamsInstallScene frame={frame} /> : <TeamsPortalScene kind={kind} frame={frame} />}
    </div>
    <div className="flex items-center justify-between gap-2 border-t px-2 py-1">
      <span className="text-xs tabular-nums text-muted-foreground">Step {frame + 1} of {steps.length}</span>
      <div className="flex items-center gap-0.5">
        <button type="button" className={control} aria-label="Previous guide step" title="Previous step" disabled={frame === 0} onClick={() => move(frame - 1)}><ChevronLeft size={15} /></button>
        <button type="button" className={control} aria-label={playbackLabel} title={playbackLabel} onClick={() => {
          if (last) setFrame(0)
          setPlaying(!running)
        }}>{running ? <Pause size={14} /> : last ? <RotateCcw size={14} /> : <Play size={14} />}</button>
        <button type="button" className={control} aria-label="Next guide step" title="Next step" disabled={last} onClick={() => move(frame + 1)}><ChevronRight size={15} /></button>
      </div>
    </div>
    <p className="px-2 pb-2 text-xs leading-relaxed" aria-live={running ? 'off' : 'polite'}>{steps[frame]}</p>
  </div>
}

export function TeamsSetupGuide({ kind }: { kind: Guide }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  return <div>
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
      className="inline-flex items-center gap-1.5 rounded-sm text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline">
      <MonitorPlay size={15} aria-hidden="true" />{titles[kind]}<ChevronDown aria-hidden="true" size={12} className={cn(open && 'rotate-180')} />
    </button>
    <div id={id} hidden={!open} className="pt-2">{open && <Walkthrough key={kind} kind={kind} />}</div>
  </div>
}
