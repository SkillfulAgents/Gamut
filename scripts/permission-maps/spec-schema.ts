/**
 * The staged form of one account type's permission map, before it is written
 * into src/shared/lib/proxy/scope-maps.ts and scope-metadata.ts.
 *
 * A spec is research output: every key and endpoint carries the documentation
 * it came from, and its probes are the requests it must classify. The
 * validator (validate-spec.ts) checks a spec against the real matcher; the
 * assembler (assemble.ts) writes the accepted specs into the source files.
 * Specs live in scripts/.permission-specs/<slug>.json, which git ignores.
 */
import { z } from 'zod'

export const SCOPE_LABELS = ['read', 'write', 'destructive'] as const
export const SPEC_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', '*'] as const

const url = z.string().url()

export const permissionKeySchema = z.object({
  /** The policy key. A real OAuth scope verbatim, or a Gamut key such as `campaigns.read`. */
  key: z.string().min(1),
  /** End-user-facing: what an agent holding this key can do. */
  description: z.string().min(4).max(200),
  label: z.enum(SCOPE_LABELS),
  /** `oauth`: the provider's own scope name. `gamut`: a key Gamut defines because the provider's authorization is coarser. */
  kind: z.enum(['oauth', 'gamut']),
  /** Documentation the key and its label were taken from. */
  source: url.optional(),
})

export const endpointSchema = z.object({
  method: z.enum(SPEC_METHODS),
  /** Path from the host root, `*` for one variable segment (or part of one). No query string. */
  pathPattern: z.string().startsWith('/'),
  /** Keys any one of which governs this call. The resolver applies the most permissive. */
  sufficientScopes: z.array(z.string().min(1)).min(1),
  /** What the call does, as a review prompt's headline. GraphQL: `Query: field - ...` / `Mutation: field - ...`. */
  description: z.string().min(4).max(200),
  source: url.optional(),
})

export const probeSchema = z.object({
  method: z.string().min(1),
  /** A concrete request path, as an agent would send it. */
  path: z.string().startsWith('/'),
  host: z.string().optional(),
  /** Request body, for GraphQL root-field matching. */
  body: z.string().optional(),
  /** The keys the matcher must return, in any order. Empty: the request must not match. */
  expectScopes: z.array(z.string()),
  /** True when the call must be ambiguous (equally specific endpoints disagree). */
  expectAmbiguous: z.boolean().optional(),
  note: z.string().optional(),
})

export const permissionSpecSchema = z.object({
  provider: z.string().min(1),
  apiHost: z.string().min(1),
  basePath: z.string(),
  scopeFallbacks: z.array(z.string()).optional(),
  keyModel: z.enum(['oauth', 'gamut', 'mixed']),
  sources: z.object({
    scopes: z.array(url).min(1),
    api: z.array(url).min(1),
  }),
  scopes: z.array(permissionKeySchema).min(1),
  endpoints: z.array(endpointSchema).min(1),
  probes: z.array(probeSchema).min(1),
  /** Decisions a reviewer needs: why a key model, what was left out and why. */
  notes: z.string().optional(),
})

export type PermissionSpec = z.infer<typeof permissionSpecSchema>
export type PermissionKey = z.infer<typeof permissionKeySchema>
export type SpecEndpoint = z.infer<typeof endpointSchema>
export type SpecProbe = z.infer<typeof probeSchema>
