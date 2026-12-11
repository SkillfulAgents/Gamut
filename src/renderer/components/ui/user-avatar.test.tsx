// @vitest-environment jsdom
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { UserAvatar, userInitials } from './user-avatar'
import { DEFAULT_PERSON_COLOR } from '@shared/lib/person-color'
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => 'http://localhost:47891/cloud/test-key' }))

describe('UserAvatar', () => {
  it('uses the cloud API prefix for stored photos and recovers from a failed photo when the URL changes', () => {
    const user = { id: 'u1', name: 'Ada Lovelace', image: '/api/profile/images/00000000-0000-4000-8000-000000000001.png' }
    const { container, rerender } = render(<UserAvatar user={user} />)
    expect(container.querySelector('img')?.src).toContain('/cloud/test-key/api/profile/images/')
    fireEvent.error(container.querySelector('img')!)
    expect(screen.getByRole('img', { name: 'Ada Lovelace' })).toHaveTextContent('AL')
    rerender(<UserAvatar user={{ ...user, image: 'https://example.com/new.png' }} />)
    expect(container.querySelector('img')?.src).toBe('https://example.com/new.png')
  })

  it('draws the stored color, whatever the id, and never works one out', () => {
    const background = (user: Parameters<typeof UserAvatar>[0]['user']) =>
      (render(<UserAvatar user={user} />).container.firstChild as HTMLElement).style.background
    const pink = background({ id: 'u1', name: 'Ada', avatarColor: 'tonal-pink' })
    // The same person under another key (the @ menu once passed `user:<id>`).
    expect(background({ id: 'user:u1', name: 'Ada', avatarColor: 'tonal-pink' })).toBe(pink)
    expect(background({ id: 'u1', name: 'Ada', avatarColor: 'tonal-teal' })).not.toBe(pink)
  })

  it('draws someone with no stored color, or one it does not know, in the default whatever their id or name', () => {
    const background = (user: Parameters<typeof UserAvatar>[0]['user']) =>
      (render(<UserAvatar user={user} />).container.firstChild as HTMLElement).style.background
    const fallback = background({ id: 'u1', name: 'Ada', avatarColor: DEFAULT_PERSON_COLOR })
    expect(background({ id: 'u1', name: 'Ada' })).toBe(fallback)
    expect(background({ id: 'another-id', name: 'Grace' })).toBe(fallback)
    expect(background({ id: 'u1', name: 'Ada', avatarColor: 'not-a-color' })).toBe(fallback)
  })

  it('uses a stable color across name changes and safe initials for incomplete profiles', () => {
    const { container, rerender } = render(<UserAvatar user={{ id: 'u1', name: 'Ada' }} />)
    const background = (container.firstChild as HTMLElement).style.background
    rerender(<UserAvatar user={{ id: 'u1', name: 'Grace' }} />)
    expect((container.firstChild as HTMLElement).style.background).toBe(background)
    expect(userInitials({ name: '  Ada   Byron Lovelace ' })).toBe('AL')
    expect(userInitials({ email: 'ada@example.com' })).toBe('AD')
    expect(userInitials({})).toBe('?')
  })
})
