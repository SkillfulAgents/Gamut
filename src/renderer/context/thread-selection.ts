import { createContext, useContext } from 'react'
import type { ThreadModel } from './thread-context'

// Keep composer chips independent of the tray registry and its editor imports.
export const ThreadContext = createContext<ThreadModel | null>(null)
export const useOptionalThread = () => useContext(ThreadContext)
