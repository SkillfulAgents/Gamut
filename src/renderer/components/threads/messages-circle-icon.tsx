import { createLucideIcon } from 'lucide-react'

/**
 * Side chats: lucide's `messages-circle`, two round bubbles. Lucide ships
 * it in 1.92; this app is on 1.40, so its paths are copied here (ISC, Lucide
 * Icons and Contributors). Swap for the library export once lucide-react is
 * bumped past it.
 */
export const MessagesCircleIcon = createLucideIcon('messages-circle', [
  ['path', { d: 'M19.95 10.05a7 7 0 0 1 1.412 7.872 1 1 0 0 0-.058.787l.675 2.089a1 1 0 0 1-1.236 1.168l-2.155-.631a1 1 0 0 0-.745.06 7 7 0 0 1-7.793-1.445', key: 'mc-back' }],
  ['path', { d: 'M2.696 12.708a1 1 0 0 0-.058-.785 7 7 0 1 1 3.518 3.473 1 1 0 0 0-.744-.061l-2.155.63a1 1 0 0 1-1.236-1.167z', key: 'mc-front' }],
])
