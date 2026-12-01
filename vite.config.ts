import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import devServer from '@hono/vite-dev-server'
import { VitePWA } from 'vite-plugin-pwa'
import path from 'path'
import { readFileSync } from 'fs'
import { monacoAliases, monacoOptimizerPlugin } from './scripts/lib/monaco-vite'
import { SERVER_FACTS_REVISION_PLACEHOLDER } from './src/shared/lib/facts/facts-schema'

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'))
const analyticsConfig = JSON.parse(readFileSync(path.resolve(__dirname, 'src/shared/lib/analytics/config.json'), 'utf-8'))
const viteCacheDir = process.env.VITE_CACHE_DIR ? path.resolve(__dirname, process.env.VITE_CACHE_DIR) : undefined

// Office files come from the API. Fetch their optional rendering engine when a file opens.
const officeAssets = new Set<string>()

export default defineConfig({
  cacheDir: viteCacheDir,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __AUTH_MODE__: JSON.stringify(process.env.AUTH_MODE === 'true'),
    __E2E_MOCK__: JSON.stringify(process.env.E2E_MOCK === 'true'),
    __WEB__: JSON.stringify(true), // web bundle → browser/path history (Hono SPA fallback)
    __AMPLITUDE_API_KEY__: JSON.stringify(process.env.AMPLITUDE_API_KEY || analyticsConfig.defaultAmplitudeKey),
    __RENDER_TRACKING__: JSON.stringify(process.env.RENDER_TRACKING === 'true'),
    'globalThis.__PLATFORM_BASE_URL__': JSON.stringify(process.env.PLATFORM_BASE_URL || ''),
    'globalThis.__PLATFORM_PROXY_URL__': JSON.stringify(process.env.PLATFORM_PROXY_URL || ''),
    'globalThis.__PLATFORM_AUTH_ISSUER_URL__': JSON.stringify(process.env.PLATFORM_AUTH_ISSUER_URL || ''),
  },
  plugins: [
    react(),
    {
      name: 'office-preview-assets',
      apply: 'build',
      generateBundle(_options, bundle) {
        officeAssets.clear()
        for (const [name, entry] of Object.entries(bundle)) {
          const sources = entry.type === 'chunk' ? entry.moduleIds : entry.originalFileNames
          if (sources.length && sources.every(id => id.includes('/@silurus/ooxml/'))) officeAssets.add(name)
        }
      },
    },
    // Web-only precaching service worker (this config never builds the Electron
    // renderer — that's electron.vite.config.ts). After first paint the SW pulls
    // the app shell and its hashed UI assets in the background, so:
    //  - lazy route chunks are already local when a surface is first visited
    //    (instant navigation; unvisited surfaces survive flaky/offline networks)
    //  - each deploy activates as one atomic asset set — a stale open tab keeps
    //    being served its own version's chunks instead of 404ing mid-deploy
    // Registration is hand-rolled in main.tsx (gated __WEB__ + PROD), NOT
    // injected here, so the gate is visible in app code. No runtime caching is
    // configured: /api/* (including SSE) is never touched by the SW.
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      manifest: false, // keep the hand-authored public/manifest.webmanifest
      workbox: {
        // Both explicit (registerType alone does NOT set clientsClaim in
        // vite-plugin-pwa 1.x): a new deploy's SW activates immediately and
        // takes over open pages, and the very first visit is controlled as
        // soon as install finishes — without claim, offline navigateFallback
        // wouldn't apply until a second visit.
        skipWaiting: true,
        clientsClaim: true,
        // Everything the UI is made of; hdr-*.mp4 stay network-only (decorative).
        globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest,woff2}'],
        // Offline deep links get the app shell; /api, /auth (SSO launcher), /mcp,
        // the MCP OAuth discovery documents (/.well-known) and the consent page
        // (/oauth, served with frame-ancestors 'none') must hit the network.
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/auth\//, /^\/mcp(?:$|[/?])/, /^\/\.well-known\//, /^\/oauth(?:\/|$)/i],
        // Vendor chunk exceeds workbox's 2MB default before compression.
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        inlineWorkboxRuntime: true, // single sw.js file, nothing extra at the dist root
        sourcemap: false,
        // The HTML entry carries the server's facts, which the build can't
        // know, so its revision leaves room for the server to add them
        // (src/web/web-build.ts). Otherwise a deploy that changes only the
        // facts would leave every installed worker serving the old ones.
        manifestTransforms: [
          (entries) => ({
            manifest: entries.filter(entry => !officeAssets.has(entry.url)).map((entry) =>
              entry.url === 'index.html'
                ? { ...entry, revision: `${entry.revision}-${SERVER_FACTS_REVISION_PLACEHOLDER}` }
                : entry,
            ),
          }),
        ],
      },
    }),
    {
      // Before the API plugin, so its middleware runs first: the dev server is
      // an entry point like the web server and Electron main, and opening the
      // database, then initializing AppState, then installing key custody,
      // then task dispatch, are its first boot steps. /api requests wait for
      // them. Re-checked per request because an edit under src/shared/lib/db
      // (or keys) makes Vite re-instantiate that module with nothing open
      // (AppState and task dispatch keep their instances on globalThis, so
      // they survive one).
      name: 'server-lifecycle',
      configureServer(server) {
        const dbModule = path.resolve(__dirname, 'src/shared/lib/db/index.ts')
        const appStateModule = path.resolve(__dirname, 'src/shared/lib/app-state/index.ts')
        const keysModule = path.resolve(__dirname, 'src/shared/lib/keys/install-server-key-manager.ts')
        const backgroundWorkModule = path.resolve(__dirname, 'src/shared/lib/background-work/index.ts')
        const localTaskManagerModule = path.resolve(__dirname, 'src/shared/lib/background-work/local-task-manager.ts')
        const startupModule = path.resolve(__dirname, 'src/shared/lib/startup.ts')
        const registryModule = path.resolve(__dirname, 'src/shared/lib/agent-actor/registry.ts')
        const localAgentsModule = path.resolve(__dirname, 'src/shared/lib/agent-actor/local-agent-registry.ts')
        const ensureBooted = async () => {
          const { isDatabaseOpen, openDatabase } = await server.ssrLoadModule(dbModule)
          if (!isDatabaseOpen()) {
            await openDatabase()
          }
          const { isAppStateInitialized, initializeLocalAppState } = await server.ssrLoadModule(appStateModule)
          // Checked and installed in one step: a local AppState installs synchronously.
          if (!isAppStateInitialized()) {
            await initializeLocalAppState()
          }
          // Then the agents, as the web server does. Checked against the code that
          // makes the actors, not only for a registry: an edit can re-evaluate the
          // registry module, which leaves it with none, or only the actors' code,
          // which would leave the registry making them from the old code. Either
          // way the current code makes them from here on. The agents' state
          // outlives the edit, and each agent that had any gets its actor again at
          // once, so what it holds is seen without waiting for a use.
          const { agentRegistry, isAgentRegistryInitialized, reinstallAgentRegistry } = await server.ssrLoadModule(registryModule)
          const { agentStatesSurvivingReloads, createLocalAgentActor } = await server.ssrLoadModule(localAgentsModule)
          if (!isAgentRegistryInitialized(createLocalAgentActor)) {
            reinstallAgentRegistry(createLocalAgentActor)
            for (const slug of agentStatesSurvivingReloads.keys()) agentRegistry.get(slug)
          }
          // Then key custody, as the web server does: the vault seals through it.
          // Concurrent requests share one install (ensureKeyManager).
          const { installServerKeyManager } = await server.ssrLoadModule(keysModule)
          await installServerKeyManager()
          // Then task dispatch, as the web server does: a request can schedule work.
          const { isBackgroundWorkInitialized, initializeBackgroundWork } = await server.ssrLoadModule(backgroundWorkModule)
          const { LocalTaskManager } = await server.ssrLoadModule(localTaskManagerModule)
          // Checked and installed in one step: it is installed before the call returns.
          if (!isBackgroundWorkInitialized()) {
            await initializeBackgroundWork(new LocalTaskManager())
          }
          const { registerBackgroundWork } = await server.ssrLoadModule(startupModule)
          registerBackgroundWork()
        }
        // The dev server's half of web-build.ts's consent-page headers.
        server.middlewares.use((req, res, next) => {
          if (/^\/oauth(?:\/|$|\?)/i.test(req.url ?? '')) {
            res.setHeader('Content-Security-Policy', "frame-ancestors 'none'")
            res.setHeader('X-Frame-Options', 'DENY')
          }
          next()
        })
        server.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith('/api') && !/^\/mcp(?:$|[/?])/.test(req.url ?? '') && !req.url?.startsWith('/.well-known/')) return next()
          ensureBooted().then(
            () => next(),
            (error) => {
              res.statusCode = 500
              res.end(`The server failed to boot: ${error instanceof Error ? error.message : String(error)}`)
            },
          )
        })
        // Sync process.env.PORT to the actual bound port so that
        // getAppPort() returns the right value even when Vite auto-assigns.
        server.httpServer?.on('listening', () => {
          const addr = server.httpServer?.address()
          if (addr && typeof addr === 'object') {
            process.env.PORT = String(addr.port)
          }
        })
        if (server.httpServer) {
          ensureBooted()
            .then(() => server.ssrLoadModule(startupModule))
            .then(({ setupServerHandlers, afterBindInitialize }) => {
              setupServerHandlers(server.httpServer as any)
              void afterBindInitialize()
            })
            .catch((error) => {
              console.error('Failed to boot the dev server:', error)
            })
        }
        server.httpServer?.on('close', async () => {
          const { shutdownServices } = await server.ssrLoadModule(startupModule)
          await shutdownServices()
          console.log('All services stopped.')
        })
      },
    },
    {
      // The dev server's half of src/web/web-build.ts: the HTML entry carries
      // the server's facts. Dev only, so a build never bakes in the facts of
      // the machine that built it; production inlines them as it serves.
      name: 'server-facts',
      apply: 'serve',
      async transformIndexHtml(html, ctx) {
        if (!ctx.server) return html
        const { getServerFacts, withServerFacts } = await ctx.server.ssrLoadModule(
          path.resolve(__dirname, 'src/shared/lib/facts/server-facts.ts'),
        )
        return withServerFacts(html, getServerFacts())
      },
    },
    devServer({
      entry: 'src/api/index.ts',
      // Only handle /api/* routes, the MCP endpoint (/mcp, outside /api) and
      // its OAuth discovery documents (/.well-known/*, at the root as RFC 8414
      // and RFC 9728 place them).
      exclude: [/^(?!\/api|\/mcp(?:$|[/?])|\/\.well-known\/).*/],
    }),
  ],
  resolve: {
    alias: {
      ...monacoAliases,
      '@': path.resolve(__dirname, './src'),
      '@shared': path.resolve(__dirname, './src/shared'),
      '@renderer': path.resolve(__dirname, './src/renderer'),
    },
  },
  root: './src/renderer',
  optimizeDeps: { exclude: ['@silurus/ooxml'], esbuildOptions: { plugins: [monacoOptimizerPlugin] } },
  // outDir sits OUTSIDE the Vite root, so Vite does not clean it by default —
  // consecutive builds would accumulate old hashed chunks, and the SW precache
  // manifest globs the output dir, so stale generations would be precached as
  // dead weight. (Docker builds were immune — fresh workspace — but local
  // `npm run preview` and the PWA E2E suite were not.)
  build: { outDir: '../../dist/renderer', emptyOutDir: true },
  server: {
    port: parseInt(process.env.PORT || '47891', 10),
    host: '0.0.0.0',
    allowedHosts: [
      'host.docker.internal',
      'host.containers.internal',
      ...((process.env.TRUSTED_ORIGINS || '').split(',').map(o => { try { return new URL(o.trim()).hostname } catch { return '' } }).filter(Boolean)),
    ],
  },
})
