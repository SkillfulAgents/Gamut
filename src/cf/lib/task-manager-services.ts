/**
 * The integrations' live connections and the webhook relay, as any isolate of the org reaches
 * them. Both run in the task manager object with the other background services. A caller
 * elsewhere (an API route in the Worker, an agent's object) sends the one call it needs there,
 * and its request stays where it is.
 *
 * A call crosses as JSON, and so does what it throws: the error classes that callers tell apart
 * arrive as the same class, with their own fields.
 */
import { z } from 'zod'
import type { Env } from '../index'
import { callServiceInTaskManager } from '../objects/cloudflare-task-manager'
import { IntegrationPolicyError } from '@shared/lib/agent-integrations/errors'
import {
  localIntegrationConnections,
  type IntegrationConnections,
  type ToolCaller,
} from '@shared/lib/agent-integrations/integration-connections'
import { IntegrationSetupError } from '@shared/lib/agent-integrations/setup-types'
import { UndeliveredMessageError } from '@shared/lib/chat-integrations/chat-delivery'
import { EmailPolicyError } from '@shared/lib/email-integrations/policy'
import { WebhookRelayUnavailableError } from '@shared/lib/webhook-relay/errors'
import { WebhookEndpointsApiError } from '@shared/lib/webhook-relay/platform-endpoints-client'
import { localWebhookRelayAccess, type WebhookRelayAccess } from '@shared/lib/webhook-relay/relay-access'

type ServiceEnv = Pick<Env, 'TASK_MANAGER' | 'VERSION'>
type ServiceCall = (...args: never[]) => Promise<unknown>

const { findTool, ...connections } = localIntegrationConnections

/** What the task manager object answers, by service and call. */
const SERVICES: Record<string, Record<string, ServiceCall>> = {
  integrations: {
    ...connections,
    // A tool is a function and cannot cross: the caller asks whether it is there, then to run it.
    hasTool: async (integrationId: string, toolName: string, caller: ToolCaller) => (await findTool(integrationId, toolName, caller)) !== null,
    runTool: async (integrationId: string, toolName: string, caller: ToolCaller, input: unknown) => {
      const tool = await findTool(integrationId, toolName, caller)
      if (!tool) throw new Error(`Integration ${integrationId} has no ${toolName} tool on a live connection`)
      return tool.execute(input)
    },
  },
  relay: { ...localWebhookRelayAccess },
}

/** The error classes a caller tells apart: one that crosses arrives as the same class. */
const CARRIED_ERRORS: Record<string, abstract new (...args: never[]) => Error> = {
  IntegrationPolicyError,
  IntegrationSetupError,
  EmailPolicyError,
  UndeliveredMessageError,
  WebhookRelayUnavailableError,
  WebhookEndpointsApiError,
}

interface CrossedError {
  type?: string
  name: string
  message: string
  /** What the class adds to an Error: a reason, a status, the text left unsent. */
  fields: Record<string, unknown>
  /** Where it was thrown, in the task manager object: an error report keeps pointing there. */
  stack?: string
  cause?: { name: string; message: string; stack?: string }
  issues?: z.core.$ZodIssue[]
}

type Answer = { value?: unknown; error?: CrossedError }

function crossError(error: unknown): CrossedError {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error), fields: {} }
  const type = Object.keys(CARRIED_ERRORS).find((name) => error instanceof CARRIED_ERRORS[name])
  return {
    ...(type ? { type } : {}),
    name: error.name,
    message: error.message,
    fields: { ...error },
    stack: error.stack,
    ...(error.cause === undefined ? {} : { cause: crossCause(error.cause) }),
    ...(error instanceof z.ZodError ? { issues: error.issues } : {}),
  }
}

function crossCause(cause: unknown): NonNullable<CrossedError['cause']> {
  return cause instanceof Error ? { name: cause.name, message: cause.message, stack: cause.stack } : { name: 'Error', message: String(cause) }
}

function crossedError(crossed: CrossedError): Error {
  if (crossed.issues) return new z.ZodError(crossed.issues)
  const cause = crossed.cause && Object.assign(new Error(crossed.cause.message), { name: crossed.cause.name }, crossed.cause.stack ? { stack: crossed.cause.stack } : {})
  const error = new Error(crossed.message, cause ? { cause } : undefined)
  if (crossed.type && Object.hasOwn(CARRIED_ERRORS, crossed.type)) Object.setPrototypeOf(error, CARRIED_ERRORS[crossed.type].prototype)
  return Object.assign(error, crossed.fields, { name: crossed.name }, crossed.stack ? { stack: crossed.stack } : {})
}

/** One call, served in the task manager object (TaskManagerDurableObject.callService). */
export async function serveServiceCall(service: string, method: string, argsJson: string): Promise<string> {
  const call = Object.hasOwn(SERVICES, service) && Object.hasOwn(SERVICES[service], method) ? SERVICES[service][method] : undefined
  if (!call) throw new Error(`The task manager object serves no ${service}.${method} call`)
  let answer: Answer
  try {
    answer = { value: await (call as (...args: unknown[]) => Promise<unknown>)(...(JSON.parse(argsJson) as unknown[])) }
  } catch (error) {
    answer = { error: crossError(error) }
  }
  return JSON.stringify(answer)
}

async function callService<T>(env: ServiceEnv, service: string, method: string, args: unknown[]): Promise<T> {
  const answer = JSON.parse(await callServiceInTaskManager(env, service, method, JSON.stringify(args))) as Answer
  if (answer.error) throw crossedError(answer.error)
  return answer.value as T
}

/** `local`'s calls, each sent to the task manager object. */
function inTaskManager<S extends object>(env: ServiceEnv, service: string, local: S): S {
  const sent: Record<string, unknown> = {}
  for (const method of Object.keys(local)) sent[method] = (...args: unknown[]) => callService(env, service, method, args)
  return sent as S
}

export function cloudflareIntegrationConnections(env: ServiceEnv): IntegrationConnections {
  return {
    ...inTaskManager(env, 'integrations', connections),
    async findTool(integrationId, toolName, caller) {
      if (!await callService<boolean>(env, 'integrations', 'hasTool', [integrationId, toolName, caller])) return null
      return { execute: (input) => callService(env, 'integrations', 'runTool', [integrationId, toolName, caller, input]) }
    },
  }
}

export function cloudflareWebhookRelayAccess(env: ServiceEnv): WebhookRelayAccess {
  return inTaskManager(env, 'relay', localWebhookRelayAccess)
}
