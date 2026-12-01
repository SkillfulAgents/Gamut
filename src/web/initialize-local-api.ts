import { initializeLocalAppState } from '@shared/lib/app-state'
import { containerHost as containers, initializeAgentActors } from '@shared/lib/agent-actor'
import { LocalAgentActor } from '@shared/lib/agent-actor/local-agent-actor'
import { localHostPort as host } from '@shared/lib/host/local-host-port'
import { installServerKeyManager } from '@shared/lib/keys/install-server-key-manager'
import { initializeBackgroundWork } from '@shared/lib/background-work'
import { LocalTaskManager } from '@shared/lib/background-work/local-task-manager'
import { registerBackgroundWork } from '@shared/lib/startup'

/** Install the local API's dependencies after opening the database, before serving requests. */
export async function initializeLocalApi(): Promise<void> {
  await initializeLocalAppState()
  initializeAgentActors((slug) => new LocalAgentActor(slug, { containers, host }))
  await installServerKeyManager()
  await initializeBackgroundWork(new LocalTaskManager())
  registerBackgroundWork()
}
