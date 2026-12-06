// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MAX_OFFICE_BYTES, MAX_ZIP_BYTES } from '@renderer/lib/file-types'
import { FileDeliveryRow } from './file-delivery-row'

const openFile = vi.fn()

vi.mock('@renderer/context/agent-file-opener-context', () => ({
  useAgentFileOpener: () => ({ openFile }),
}))

vi.mock('@renderer/lib/env', () => ({
  getApiBaseUrl: () => 'http://api.test',
}))

describe('FileDeliveryRow', () => {
  beforeEach(() => {
    openFile.mockClear()
  })

  it('renders the filename, description, and size', () => {
    render(
      <FileDeliveryRow
        filePath="/workspace/output/report.pdf"
        agentSlug="test-agent"
        description="Quarterly report"
        sizeBytes={12_800}
      />
    )
    expect(screen.getByTestId('file-delivery-row')).toHaveTextContent('report.pdf')
    expect(screen.getByTestId('file-delivery-meta')).toHaveTextContent('Quarterly report · 12.5 KB')
  })

  it('falls back to the workspace-relative path when there is no description', () => {
    render(<FileDeliveryRow filePath="/workspace/output/data.csv" agentSlug="test-agent" sizeBytes={256} />)
    expect(screen.getByTestId('file-delivery-meta')).toHaveTextContent('output/data.csv · 256 B')
  })

  it('shows only the size when the path adds nothing to the name', () => {
    render(<FileDeliveryRow filePath="/workspace/notes.txt" agentSlug="test-agent" sizeBytes={10} />)
    expect(screen.getByTestId('file-delivery-meta')).toHaveTextContent('10 B')
  })

  it('omits the metadata line when nothing is known', () => {
    render(<FileDeliveryRow filePath="/workspace/notes.txt" agentSlug="test-agent" />)
    expect(screen.queryByTestId('file-delivery-meta')).not.toBeInTheDocument()
  })

  // The drawer can render these, so the row points at it instead of offering a
  // download the user would have to open from disk.
  it.each(['report.md', 'data.csv', 'chart.png', 'clip.mp4', 'report.pdf', 'notes.txt', 'app.ts', 'bundle.zip'])(
    'points %s at the preview drawer',
    (name) => {
      render(<FileDeliveryRow filePath={`/workspace/output/${name}`} agentSlug="test-agent" />)
      expect(screen.getByTestId('file-delivery-row')).toHaveAttribute('data-file-action', 'preview')
      expect(screen.queryByRole('link')).not.toBeInTheDocument()
    }
  )

  // Nothing to show for these, so downloading is the only useful action.
  it.each(['sheet.xls', 'deck.ppt', 'Inter.ttf', 'part.stl'])(
    'offers a download for %s',
    (name) => {
      render(<FileDeliveryRow filePath={`/workspace/output/${name}`} agentSlug="test-agent" />)
      expect(screen.getByTestId('file-delivery-row')).toHaveAttribute('data-file-action', 'download')
      expect(screen.getByRole('link', { name: `Download ${name}` })).toHaveAttribute(
        'href',
        `http://api.test/api/agents/test-agent/files/output/${name}`
      )
    }
  )

  it.each([
    ['bundle.ZIP', MAX_ZIP_BYTES],
    ['plan.XLSX', MAX_OFFICE_BYTES],
    ['slides.PpTx', MAX_OFFICE_BYTES],
    ['brief.DoCx', MAX_OFFICE_BYTES],
  ] as const)('offers a direct download for %s above its preview limit', (name, limit) => {
    const row = (sizeBytes?: number) => <FileDeliveryRow filePath={`/workspace/${name}`} agentSlug="test-agent" sizeBytes={sizeBytes} />
    const { rerender } = render(row(limit + 1))
    expect(screen.getByTestId('file-delivery-row')).toHaveAttribute('data-file-action', 'download')
    const link = screen.getByRole('link', { name: `Download ${name}` })
    expect(link).toHaveAttribute('href', `http://api.test/api/agents/test-agent/files/${name}`)
    fireEvent.click(link)
    expect(openFile).not.toHaveBeenCalled()

    for (const size of [limit - 1, limit, undefined]) {
      rerender(row(size))
      expect(screen.getByTestId('file-delivery-row')).toHaveAttribute('data-file-action', 'preview')
    }
  })

  it('keeps other spreadsheet formats on their own renderer limits', () => {
    render(<FileDeliveryRow filePath="/workspace/report.csv" agentSlug="test-agent" sizeBytes={MAX_OFFICE_BYTES + 1} />)
    expect(screen.getByTestId('file-delivery-row')).toHaveAttribute('data-file-action', 'preview')
  })

  it('opens the file preview on click, but not from the download link', () => {
    render(<FileDeliveryRow filePath="/workspace/output/sheet.xls" agentSlug="test-agent" description="Numbers" />)
    fireEvent.click(screen.getByTestId('file-delivery-row'))
    expect(openFile).toHaveBeenCalledWith('/workspace/output/sheet.xls', 'test-agent', 'Numbers')

    openFile.mockClear()
    fireEvent.click(screen.getByRole('link'))
    expect(openFile).not.toHaveBeenCalled()
  })

  it('opens the preview from the keyboard', () => {
    render(<FileDeliveryRow filePath="/workspace/output/report.pdf" agentSlug="test-agent" />)
    fireEvent.keyDown(screen.getByTestId('file-delivery-row'), { key: 'Enter' })
    expect(openFile).toHaveBeenCalledTimes(1)
  })

  it('leaves Enter on the download link to the link', () => {
    render(<FileDeliveryRow filePath="/workspace/output/sheet.xls" agentSlug="test-agent" />)
    const link = screen.getByRole('link')
    // The row's handler sees this event bubble up; it must not claim it, or the
    // anchor's own activation is cancelled and the preview opens instead.
    fireEvent.keyDown(link, { key: 'Enter', bubbles: true })
    expect(openFile).not.toHaveBeenCalled()
  })
})
