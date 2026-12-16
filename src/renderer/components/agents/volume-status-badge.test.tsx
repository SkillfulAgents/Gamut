// @vitest-environment jsdom

import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { VolumeStatusBadge } from './volume-status-badge'

describe('VolumeStatusBadge', () => {
  it("says where a missing drive's recovery copy is", async () => {
    const detail = 'The GitHub repository or branch is unavailable.\n1 file saved before this drive moved to git may not be on GitHub. They are in /data/volumes/v1/copy.'
    render(<VolumeStatusBadge health="missing" attention={{ badge: { label: 'Sync paused', tone: 'warning' }, detail, unsynced: 0 }} />)
    await userEvent.hover(screen.getByText('Missing'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('They are in /data/volumes/v1/copy.')
  })
})
