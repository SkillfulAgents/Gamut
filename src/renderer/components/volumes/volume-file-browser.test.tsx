// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { VolumeFileBrowser } from './volume-file-browser'

const { fetchVolumeFolder } = vi.hoisted(() => ({ fetchVolumeFolder: vi.fn(async () => ({ entries: [] })) }))
vi.mock('@renderer/hooks/use-folder-entries', () => ({ fetchVolumeFolder }))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('VolumeFileBrowser', () => {
  it('lists the drive', async () => {
    render(<QueryClientProvider client={new QueryClient()}><VolumeFileBrowser volumeId="vol1" /></QueryClientProvider>)
    await waitFor(() => expect(fetchVolumeFolder).toHaveBeenCalledWith('vol1', ''))
  })
})
