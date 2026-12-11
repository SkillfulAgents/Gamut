import { useState, type CSSProperties } from 'react'
import { cn } from '@shared/lib/utils'
import { getUserImage, type UserSummary } from '@shared/lib/user-profile-schema'
import { getApiBaseUrl } from '@renderer/lib/env'
import { DEFAULT_ORBS, hexMix } from '@shared/lib/types/agent-avatar-orbs'
import { PERSON_COLORS, personColorOf } from '@shared/lib/person-color'

// People without a photo take the agent palette's hues, so faces and orbs
// read as one set: each colourway's rim, lifted 20% toward its core at the
// top-left. Which hues a person can have is PERSON_COLORS (Amber and Blush
// are too light for white initials, and White and Black would read as an
// empty or missing avatar).
const fills = new Map(DEFAULT_ORBS
  .filter(orb => (PERSON_COLORS as readonly string[]).includes(orb.name))
  .map(orb => [orb.name, [hexMix(orb.rim, orb.core, 0.2), orb.rim] as const]))

export function userInitials(user: Pick<UserSummary, 'name' | 'email'>): string {
  const words = (user.name?.trim() || user.email?.split('@')[0] || '').split(/\s+/).filter(Boolean)
  return (words.length > 1
    ? `${Array.from(words[0])[0]}${Array.from(words[words.length - 1])[0]}`
    : Array.from(words[0] || '?').slice(0, 2).join('')).toLocaleUpperCase()
}

export function UserAvatar({ user, size = 28, className, style }: {
  user: UserSummary
  size?: number
  className?: string
  /** Merged over the avatar's own (a stack's cut-out mask, say). */
  style?: CSSProperties
}) {
  const image = getUserImage(user)
  const src = image?.startsWith('/api/') ? `${getApiBaseUrl()}${image}` : image
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  // The color is stored with the account and arrives with the person; it is
  // never worked out here. Without one (no account) it is the default.
  const [from, to] = fills.get(personColorOf(user.avatarColor))!
  return (
    <span
      role="img"
      aria-label={user.name || user.email || 'User'}
      className={cn('relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full font-medium text-white select-none', className)}
      // A 10px floor keeps initials legible on roomy avatars, but under 20px it
      // overfills the circle, so the small ones (sidebar faces, mention chips)
      // scale with their size instead.
      style={{ width: size, height: size, fontSize: size < 20 ? size * 0.42 : Math.max(10, size * 0.34), background: `linear-gradient(145deg, ${from}, ${to})`, ...style }}
    >
      {src && src !== failedSrc
        ? <img src={src} alt="" className="h-full w-full object-cover" referrerPolicy="no-referrer" onError={() => setFailedSrc(src)} />
        : userInitials(user)}
    </span>
  )
}
