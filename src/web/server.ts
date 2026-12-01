import { Hono } from 'hono'
import { existsSync } from 'fs'
import api from '../api'
import { mountWebBuild } from './web-build'
import { mountCompression } from './compression'
import { openDatabase } from '@shared/lib/db'
import { initializeLocalApi } from './initialize-local-api'
import { attachErrorReportingIdentity, flushErrorReporting, initErrorReporting } from '@shared/lib/error-reporting'
import { createServerProvider } from '@shared/lib/error-reporting/sentry-provider'
import { afterBindInitialize, shutdownServices, setupServerHandlers } from '@shared/lib/startup'
import { markBoot } from '@shared/lib/boot-timing'
import { bindServerWithRetry, type BoundServer } from '@shared/lib/server-bind'

const app = new Hono()

// Ahead of everything it wraps: JSON and the web build's text assets go out
// gzipped when the client accepts it.
mountCompression(app)

// Mount API routes
app.route('/', api)

// Only serve static files in production (when dist/renderer exists)
// In development, Vite dev server handles the frontend
if (existsSync('./dist/renderer')) {
  mountWebBuild(app, './dist/renderer')
}

let server: BoundServer['server'] | undefined

// Graceful shutdown handling
let isShuttingDown = false

async function gracefulShutdown(signal: string) {
  if (isShuttingDown) return
  isShuttingDown = true

  console.log(`\nReceived ${signal}, shutting down gracefully...`)

  // Stop all background services and containers
  try {
    await shutdownServices()
    console.log('All services stopped.')
  } catch (error) {
    console.error('Error stopping services:', error)
  }

  // The signal came during boot: there is no server to close, and start()
  // stops before it binds one. Leave now, or the process would stay up until
  // the forced exit below while whoever sent the signal waits on it.
  if (!server) {
    console.log('Stopped before the server was bound.')
    process.exit(0)
    return
  }

  // Close the server
  server.close(() => {
    console.log('Server closed.')
    process.exit(0)
  })
  // close() waits for keep-alive / streaming sockets; drop them so it can call back.
  ;(server as { closeAllConnections?: () => void }).closeAllConnections?.()

  // Force exit after timeout
  setTimeout(() => {
    console.error('Forced shutdown after timeout')
    process.exit(1)
  }, 10000)
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))

async function start() {
  markBoot('modulesLoaded')

  // Error reporting before the database: a failed open or migration is the
  // first thing that can end this process, and its fatal report needs a
  // provider to reach. Same rule as afterBindInitialize (production only,
  // where a second init is a no-op).
  if (process.env.NODE_ENV === 'production') {
    initErrorReporting(createServerProvider({ environment: 'web' }))
  }

  // Then the database: nothing below runs without the schema being current,
  // and a migration failure must fail the boot rather than the first request.
  // Settings and the other host records live in it: give error reports the
  // tenant identity now that it can be read.
  await openDatabase()
  await attachErrorReportingIdentity()
  await initializeLocalApi()

  // A shutdown signal during boot has already stopped the services: binding
  // now would serve without them. gracefulShutdown ends the process.
  if (isShuttingDown) return

  const defaultPort = parseInt(process.env.PORT || '47891', 10)

  // Bind atomically, retrying on a port race (no probe-then-bind TOCTOU gap; an
  // EADDRINUSE retries the next port instead of crashing the process via an
  // unhandled 'error' event).
  const bound = await bindServerWithRetry(app.fetch, { startPort: defaultPort })
  server = bound.server
  process.env.PORT = String(bound.port)
  console.log(`API server running on http://localhost:${bound.port}`)

  setupServerHandlers(server)
  // Degraded on failure: health already passed; don't flap healthy → crash.
  await afterBindInitialize({ degradedOnFailure: true })
}

start().catch(async (error) => {
  console.error('Failed to start server:', error)
  // The fatal report was captured where the failure happened; give the
  // transport a moment to send it before the process goes.
  await flushErrorReporting(2_000)
  process.exit(1)
})
