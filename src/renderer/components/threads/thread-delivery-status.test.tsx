// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ThreadDeliveryStatus } from './thread-delivery-status'

afterEach(cleanup)

it('holds a failed follow-up until the original request brings in the agent', () => {
  const retry = vi.fn()
  const reply = { invocationStatus: 'failed' as const, followUp: true }
  const view = render(<ThreadDeliveryStatus reply={reply} joined={false} retry={retry} />)
  expect(view.getByRole('status').textContent).toContain('Wait for the agent to join')
  expect(view.queryByRole('button')).toBeNull()
  view.rerender(<ThreadDeliveryStatus reply={reply} joined retry={retry} />)
  fireEvent.click(view.getByRole('button', { name: 'Retry' }))
  expect(retry).toHaveBeenCalledOnce()
})

it('lets only the sender check a pending initial request before a child exists', () => {
  const retry = vi.fn()
  const reply = { invocationStatus: 'pending' as const }
  const view = render(<ThreadDeliveryStatus reply={reply} joined={false} />)
  expect(view.queryByRole('button')).toBeNull()
  view.rerender(<ThreadDeliveryStatus reply={reply} joined={false} retry={retry} />)
  fireEvent.click(view.getByRole('button', { name: 'Check delivery' }))
  expect(retry).toHaveBeenCalledOnce()
})

it('warns that an unconfirmed request may have run and offers only a receipt check', () => {
  const retry = vi.fn()
  const view = render(<ThreadDeliveryStatus reply={{ invocationStatus: 'uncertain' }} joined={false} retry={retry} />)
  expect(view.getByRole('status').textContent).toContain('may have acted')
  expect(view.queryByRole('button', { name: 'Retry' })).toBeNull()
  fireEvent.click(view.getByRole('button', { name: 'Check delivery' }))
  expect(retry).toHaveBeenCalledOnce()
})
