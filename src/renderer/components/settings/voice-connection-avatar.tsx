import { useState } from 'react'
import { Button } from '@renderer/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select'
import { useSaveVoiceConnection, useVoiceAvatars } from '@renderer/hooks/use-voice-connections'
import type { VoiceAvatarCatalog, VoiceAvatarSelection } from '@shared/lib/voice/connection-types'
import type { VoiceProvider } from '@shared/lib/voice/provider-types'
import { SettingField } from './setting-row'

interface AvatarProps {
  id: VoiceProvider
  selection: VoiceAvatarSelection | null
  disabled: boolean
}

export function VoiceConnectionAvatar(props: AvatarProps) {
  const catalog = useVoiceAvatars(props.id)
  if (catalog.isPending) return <p className="text-xs text-muted-foreground">Loading avatars…</p>
  if (catalog.isError) return (
    <div className="flex items-center gap-2 text-xs text-destructive" role="alert">
      {catalog.error.message}
      <Button size="sm" variant="soft" onClick={() => catalog.refetch()}>Retry</Button>
    </div>
  )
  return <AvatarFields {...props} catalog={catalog.data} />
}

function AvatarFields({ id, selection, disabled, catalog: { faces, voices } }: AvatarProps & { catalog: VoiceAvatarCatalog }) {
  const save = useSaveVoiceConnection()
  const [draft, setDraft] = useState<VoiceAvatarSelection>()
  const { faceId = '', voiceId } = draft ?? selection ?? {}
  const changed = faceId !== selection?.faceId || voiceId !== selection?.voiceId
  const busy = disabled || save.isPending
  return (
    <>
      <SettingField name="Avatar" htmlFor={id + '-avatar'} right={
        <Select variant="row" value={faceId} onValueChange={faceId => setDraft({ faceId, voiceId })} disabled={busy}>
          <SelectTrigger id={id + '-avatar'}><SelectValue placeholder="Choose avatar" /></SelectTrigger>
          <SelectContent>
            {faceId && !faces.some(face => face.id === faceId) && <SelectItem value={faceId} disabled>{faceId} (unavailable)</SelectItem>}
            {faces.map(face => <SelectItem key={face.id} value={face.id}>{face.name}</SelectItem>)}
          </SelectContent>
        </Select>
      } />
      <SettingField name="Voice" htmlFor={id + '-voice'} right={
        <Select variant="row" value={voiceId || 'default'} onValueChange={value => setDraft({ faceId, voiceId: value === 'default' ? undefined : value })} disabled={busy}>
          <SelectTrigger id={id + '-voice'}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="default">Avatar default</SelectItem>
            {voiceId && !voices.some(voice => voice.id === voiceId) && <SelectItem value={voiceId} disabled>{voiceId} (unavailable)</SelectItem>}
            {voices.map(voice => <SelectItem key={voice.id} value={voice.id}>{voice.name}</SelectItem>)}
          </SelectContent>
        </Select>
      } />
      <div className="flex items-center justify-end gap-2">
        {!faces.length && <span className="text-xs text-muted-foreground">No avatars are ready in this account.</span>}
        {save.isSuccess && !changed && <span className="text-xs text-muted-foreground" role="status">Saved</span>}
        {save.error && changed && <span className="text-xs text-destructive" role="alert">{save.error.message}</span>}
        <Button size="sm" disabled={!faceId || !changed || busy} onClick={() => save.mutate({ id, save: { avatar: { faceId, voiceId } } })}>
          {save.isPending ? 'Saving…' : 'Save avatar'}
        </Button>
      </div>
    </>
  )
}
