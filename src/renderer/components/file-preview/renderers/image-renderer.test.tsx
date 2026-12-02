// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ImageRenderer } from './image-renderer'

vi.mock('@renderer/hooks/use-voice-input', () => ({
  useVoiceInput: () => ({ isRecording: false, isConnecting: false, isFinalizing: false, isSupported: true, error: null, clearError: () => {}, startRecording: async () => {}, stopRecording: async () => undefined }),
  useIsVoiceConfigured: () => true,
}))
vi.mock('@renderer/components/ui/voice-input-button', () => ({ VoiceInputButton: () => null, VoiceInputError: () => null }))
vi.mock('@renderer/context/file-preview-context', () => ({
  useFilePreview: () => ({ commentsFor: () => [], addComment: vi.fn(), commentsEnabled: true }),
}))

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** A loaded 400 x 200 image in a pane with 600px of room. */
function renderLoadedImage() {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(632)
  render(<ImageRenderer url="/chart.png" filePath="/workspace/chart.png" agentSlug="test-agent" />)
  const image = screen.getByRole('img')
  Object.defineProperties(image, { naturalWidth: { value: 400 }, naturalHeight: { value: 200 } })
  fireEvent.load(image)
  return image
}

describe('ImageRenderer', () => {
  it('opens the comment box on the first click, at the clicked point', () => {
    render(<ImageRenderer url="/shot.png" filePath="/workspace/shot.png" agentSlug="test-agent" />)
    const image = screen.getByRole('img')
    image.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100)

    fireEvent.click(image, { clientX: 50, clientY: 25 })

    expect(screen.getByPlaceholderText('Add your comment...')).toBeVisible()
    expect(screen.getByText('At position (25%, 25%)')).toBeVisible()
  })

  it('replaces a failed image and its spinner with an unavailable message', () => {
    const { container } = render(<ImageRenderer url="/broken.heic" filePath="/workspace/broken.heic" agentSlug="test-agent" />)

    fireEvent.error(screen.getByRole('img'))

    expect(screen.getByText('Image preview unavailable')).toBeVisible()
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  it.each(['png', 'heic'])('retries a failed %s preview when the same file gets a new URL', (extension) => {
    const filePath = `/workspace/photo.${extension}`
    const { container, rerender } = render(
      <ImageRenderer url={`/photo.${extension}?v=1`} filePath={filePath} agentSlug="test-agent" />,
    )
    fireEvent.error(screen.getByRole('img'))
    expect(screen.getByText('Image preview unavailable')).toBeVisible()

    rerender(<ImageRenderer url={`/photo.${extension}?v=2`} filePath={filePath} agentSlug="test-agent" />)

    expect(screen.queryByText('Image preview unavailable')).not.toBeInTheDocument()
    expect(screen.getByRole('img')).toHaveAttribute('src', `/photo.${extension}?v=2`)
    expect(container.querySelector('.animate-spin')).not.toBeNull()
    fireEvent.load(screen.getByRole('img'))
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  it('shows loading again when a previously loaded preview gets a new URL', () => {
    const { container, rerender } = render(
      <ImageRenderer url="/photo.png?v=1" filePath="/workspace/photo.png" agentSlug="test-agent" />,
    )
    fireEvent.load(screen.getByRole('img'))
    expect(container.querySelector('.animate-spin')).toBeNull()

    rerender(<ImageRenderer url="/photo.png?v=2" filePath="/workspace/photo.png" agentSlug="test-agent" />)

    expect(container.querySelector('.animate-spin')).not.toBeNull()
  })

  it('closes an open box on Escape pressed outside it', () => {
    render(<ImageRenderer url="/shot.png" filePath="/workspace/shot.png" agentSlug="test-agent" />)
    fireEvent.click(screen.getByRole('img'))
    expect(screen.getByPlaceholderText('Add your comment...')).toBeVisible()

    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByPlaceholderText('Add your comment...')).not.toBeInTheDocument()
  })

  it('zooms from the zoom buttons and fits back to its own size', () => {
    const image = renderLoadedImage()
    expect(image).toHaveStyle({ width: '400px' })

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(image).toHaveStyle({ width: '500px' })
    expect(screen.getByRole('button', { name: 'Fit to view' })).toHaveTextContent('125%')

    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(image).toHaveStyle({ width: '300px' })

    fireEvent.click(screen.getByRole('button', { name: 'Fit to view' }))
    expect(image).toHaveStyle({ width: '400px' })
  })

  it('zooms on Ctrl + wheel and leaves a plain wheel to scrolling', () => {
    const image = renderLoadedImage()

    expect(fireEvent.wheel(image, { deltaY: -100 })).toBe(true)
    expect(screen.getByRole('button', { name: 'Fit to view' })).toHaveTextContent('100%')

    expect(fireEvent.wheel(image, { deltaY: -100, ctrlKey: true })).toBe(false)
    expect(screen.getByRole('button', { name: 'Fit to view' })).toHaveTextContent('128%')
  })

  it('shows no zoom while the image is loading or after it failed', () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(632)
    render(<ImageRenderer url="/broken.png" filePath="/workspace/broken.png" agentSlug="test-agent" />)
    expect(screen.queryByTestId('zoom-controls')).not.toBeInTheDocument()

    fireEvent.error(screen.getByRole('img'))
    expect(screen.queryByTestId('zoom-controls')).not.toBeInTheDocument()
  })
})
