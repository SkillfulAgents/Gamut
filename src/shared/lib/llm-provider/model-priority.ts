import type { ConnectionInfo, SavedRoute } from './connection-schema'
import type { ModelDefinition } from './model-catalog-schema'

export function requiresPaidConsent(provider: string): boolean {
  return !provider.endsWith('-subscription') && provider !== 'ollama'
}

export function visibleRoutes(routes: SavedRoute[] = [], userId: string | null) {
  return routes.filter(route => route.userId === null || route.userId === userId)
}

// Only exact catalog ids can be shared. A family alias or display label isn't an identity.
export function modelChoices(connections: ConnectionInfo[], routes: SavedRoute[] = [], current?: string) {
  const choices = new Map<string, { model: ModelDefinition; connection: ConnectionInfo }>()
  const first = new Map<string, string>()
  for (const route of routes) {
    if (route.userId || !first.has(route.model)) first.set(route.model, route.connections[0])
  }
  for (const connection of connections) {
    if (!connection.isConfigured && connection.id !== current) continue
    for (const model of connection.catalog) {
      const previous = choices.get(model.id)
      const preferred = first.get(model.id)
      if (!previous || connection.id === preferred || (connection.id === current && previous.connection.id !== preferred)) {
        choices.set(model.id, { model, connection })
      }
    }
  }
  return { catalog: Array.from(choices.values(), item => item.model), connectionFor: (model: string) => choices.get(model)?.connection }
}
