// Runs in the agent's Cloudflare Container, started by cf-workspace-start.sh: serves cf-workspace-service.mjs on the port AgentDurableObject
// (src/cf/objects/cloudflare-agent.ts) calls, for /workspace and the store at http://workspace.internal.
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createWorkspaceService } from './cf-workspace-service.mjs'
import { endMounting, mountWorkspaceFiles } from './cold-files.mjs'

const PORT = 8090

const WORKSPACE = '/workspace'
const STORE = 'http://workspace.internal'

const service = createWorkspaceService({
  workspace: WORKSPACE,
  store: STORE,
  mountWorkspace: () => mountWorkspaceFiles({ workspace: WORKSPACE, store: STORE }),
  launch: () => {
    // From here on nothing can have /workspace mounted (cold-files.mjs).
    endMounting()
    return spawn('gamut-start', [], { cwd: '/app', stdio: 'inherit' })
  },
  exit: (code) => process.exit(code),
})

http.createServer(service.handle).listen(PORT)
service.warm()

// Cloudflare's SIGTERM reaches here through tini (gamut-start). Unhandled, it would end this
// process at once, before the agent it runs had stopped.
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => service.stop(signal))
