// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ThreadPreview } from './thread-preview'

afterEach(cleanup)

it('keeps a formatted answer legible in a compact thread preview', () => {
  const text = '**Friday Update**\n\n**Shipped:** Search is live.\n**Issues:** Two regressions.'
  const { container } = render(<ThreadPreview text={text} />)
  expect(container.textContent).toBe('Friday Update\nShipped: Search is live.\nIssues: Two regressions.')
  expect(Array.from(container.querySelectorAll('strong'), node => node.textContent)).toEqual([
    'Friday Update', 'Shipped:', 'Issues:',
  ])
})

it('keeps a single click target without loading media or embedding controls', () => {
  const jump = vi.fn()
  const text = '## [Report](https://example.org)\n\n- [x] *Done*\n- ![Chart](chart.png)\n\nUse `user_id`.'
  const { container, getByText } = render(<button onClick={jump}><ThreadPreview text={text} /></button>)
  expect(container.querySelector('a, img, input, h2, ul, p')).toBeNull()
  expect(container.querySelector('em')?.textContent).toBe('Done')
  expect(container.querySelector('code')?.textContent).toBe('user_id')
  expect(container.textContent).toContain('Chart')
  fireEvent.click(getByText('Report'))
  expect(jump).toHaveBeenCalledOnce()
})

it('does not mount a whole long report for the three-line excerpt', () => {
  const { container } = render(<ThreadPreview text={'**Report**\n\n' + 'A paragraph.\n\n'.repeat(1000) + 'Appendix'} />)
  expect(container.querySelector('strong')?.textContent).toBe('Report')
  expect(container.textContent).not.toContain('Appendix')
})
