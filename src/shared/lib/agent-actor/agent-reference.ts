import { agentRegistry } from './registry'
import type { AgentActor, AgentOperations, AgentRecord, AgentReference, FileOps } from './types'

const resolveFiles = Symbol('resolve agent files for a host copy')
type ReferenceFiles = FileOps & { [resolveFiles]?: () => FileOps }

/** A host copy needs the actual destination to choose a local copy or a stream over the transport. */
export function filesForHostCopy(files: ReferenceFiles): FileOps {
  return files[resolveFiles]?.() ?? files
}

/** A group of methods. Looking up or passing a method is cheap. Calling it reaches the actor. */
function lazyGroup<T extends object>(owner: () => T, groups: Partial<T> = {}): T {
  return new Proxy(groups as T, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key)
      if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined
      return (...args: unknown[]) => {
        const group = owner()
        return Reflect.apply(Reflect.get(group, key) as (...args: unknown[]) => unknown, group, args)
      }
    },
  })
}

/** Only the record's fields are enumerable, so spreading or serializing an agent carries plain data. */
class AgentMethods implements AgentOperations {
  #lockOwner?: AgentActor['locks']

  constructor(readonly slug: string) {}

  private actor(): AgentActor { return agentRegistry.get(this.slug) }

  get ready() { return () => this.actor().ready() }
  get live() { return () => this.actor().live() }
  get listing() { return () => this.actor().listing() }
  get delete() { return () => this.actor().delete() }

  get container() { return lazyGroup(() => this.actor().container) }
  get sessions() { return lazyGroup(() => this.actor().sessions) }
  get messages() { return lazyGroup(() => this.actor().messages) }
  get usage() { return lazyGroup(() => this.actor().usage) }
  get files(): FileOps {
    const resolve = () => this.actor().files
    return lazyGroup<ReferenceFiles>(resolve, { [resolveFiles]: resolve })
  }
  get memories() { return lazyGroup(() => this.actor().memories) }
  get config() { return lazyGroup(() => this.actor().config) }
  get locks() {
    // Release a token on the actor that granted it, even if deletion has since evicted that actor.
    return lazyGroup(() => this.#lockOwner ??= this.actor().locks)
  }
  get widgets() { return lazyGroup(() => this.actor().widgets) }
  get mcpSessions() { return lazyGroup(() => this.actor().mcpSessions) }
  get volumeUploads() { return lazyGroup(() => this.actor().volumeUploads) }
  get inputs(): AgentActor['inputs'] {
    const inputs = () => this.actor().inputs
    return lazyGroup(inputs, {
      reviews: lazyGroup(() => inputs().reviews),
      computerUse: lazyGroup(() => inputs().computerUse),
      accountReauth: lazyGroup(() => inputs().accountReauth),
      mcpReauth: lazyGroup(() => inputs().mcpReauth),
    })
  }
}

export function agentReference(record: AgentRecord): AgentReference {
  return Object.assign(new AgentMethods(record.slug), record)
}
