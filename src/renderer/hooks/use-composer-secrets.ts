import { useCallback, useEffect, useMemo, useState } from 'react'
import { inspectComposerDraft } from '@renderer/components/messages/composer-chips'
import { secretMarker } from '@renderer/components/messages/secret-chip'
import type { PotentialSecret } from '@renderer/lib/secret-detection'

export function useComposerSecrets(message: string, setMessage: (update: (current: string) => string) => void) {
  const [dismissedSecretValues, setDismissedSecretValues] = useState<Set<string>>(() => new Set())
  const { plainText, potentialSecrets: detected } = useMemo(() => inspectComposerDraft(message), [message])

  // A dismissal lasts while that exact value remains in the draft. Removing it
  // and pasting/typing it again is treated as a fresh safety signal.
  useEffect(() => {
    setDismissedSecretValues((current) => {
      const next = new Set([...current].filter((value) => detected.some(candidate => candidate.value === value)))
      if (next.size === current.size) return current
      return next
    })
  }, [detected])

  const potentialSecrets = useMemo(
    () => detected.filter((candidate) => !dismissedSecretValues.has(candidate.value)),
    [detected, dismissedSecretValues]
  )

  const dismissPotentialSecret = useCallback((candidate: PotentialSecret) => {
    setDismissedSecretValues((current) => {
      const next = new Set(current)
      next.add(candidate.value)
      return next
    })
  }, [])

  const securePotentialSecret = useCallback((
    candidate: PotentialSecret,
    savedSecret: { key: string; envVar: string }
  ) => {
    setMessage((current) => {
      if (current.slice(candidate.start, candidate.end) !== (candidate.chipMarker ?? candidate.value)) return current
      return `${current.slice(0, candidate.start)}${secretMarker(savedSecret)}${current.slice(candidate.end)}`
    })
  }, [setMessage])

  return { plainText, potentialSecrets, dismissPotentialSecret, securePotentialSecret }
}
