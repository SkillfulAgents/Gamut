import { useEffect, useRef } from 'react'

/** The adapter handles remote audio separately so speaker mute works during video changes. */
export function VoiceVideo({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const video = ref.current!
    video.srcObject = stream
    return () => { video.srcObject = null }
  }, [stream])
  return <video ref={ref} autoPlay playsInline muted className="size-full rounded-xl object-cover" data-testid="voice-mode-video" />
}
