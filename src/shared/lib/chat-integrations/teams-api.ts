import { Client } from '@microsoft/teams.api/dist/index.js'
import { z } from 'zod'
import { IntegrationPolicyError } from '../agent-integrations/errors'
import { fetchTeamsFile, isTeamsFileUrl, isTeamsInlineImageUrl, isTeamsServiceHost } from './teams-files'
import type { TeamsConfig } from './config-schema'
import { TeamsFactorySender } from './teams-factory-blueprint'
import type { TeamsFactoryInstance } from './teams-factory-lifecycle'

const accessTokenResponse = z.object({
  token_type: z.literal('Bearer'),
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
})
const outboundActivity = z.object({ type: z.enum(['message', 'typing']) }).loose()

/** Only Microsoft's commercial Teams connector receives the bot's service credentials. */
function teamsServiceUrl(value: string): string {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
    || !isTeamsServiceHost(url.hostname)) {
    throw new Error('Unrecognized Microsoft Teams service URL')
  }
  return url.href.replace(/\/+$/, '')
}

export class TeamsRequestError extends Error {
  constructor(readonly status?: number) {
    super(status ? `Microsoft Teams request failed (HTTP ${status})` : 'Microsoft Teams could not be reached')
  }
}

function pathId(id: string): string {
  if (!id || id === '.' || id === '..') throw new Error('Invalid Teams resource identifier')
  return encodeURIComponent(id)
}

export class TeamsApi {
  private token?: { value: string; expiresAt: number }
  private refreshing?: Promise<string>

  private readonly sender?: TeamsFactorySender
  constructor(private readonly config: Pick<TeamsConfig, 'tenantId' | 'appId' | 'clientSecret' | 'factory'>, private readonly instance?: TeamsFactoryInstance) {
    if (config.factory) this.sender = new TeamsFactorySender(config.factory)
  }

  async fetchInlineImage(url: string): Promise<Response> {
    if (!isTeamsInlineImageUrl(url)) throw new Error('Invalid Teams inline image attachment URL')
    return fetch(url, {
      headers: { Authorization: `Bearer ${await this.getToken()}` },
      redirect: 'error', signal: AbortSignal.timeout(30_000),
    })
  }

  /** Graph resolves the sharing URL as this Agentic User. OneDrive receives only its own pre-authorized URL. */
  async fetchSharedFile(url: string): Promise<Response> {
    if (!this.sender || !this.instance || !isTeamsFileUrl(url)) throw new Error('Invalid Agent Factory file attachment.')
    await this.instance.assertCanSend()
    const token = await this.sender.token('files')
    const share = 'u!' + Buffer.from(url).toString('base64url')
    const response = await fetch(`https://graph.microsoft.com/v1.0/shares/${share}/driveItem/content`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'manual', signal: AbortSignal.timeout(30_000),
    })
    if (response.status === 403) {
      await response.body?.cancel()
      throw new IntegrationPolicyError('Microsoft Graph denied this agent access to the file link supplied by Teams. This can happen even when OneDrive shows the agent has access.')
    }
    if (response.status !== 302) return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) throw new Error('Microsoft Graph returned no file download location.')
    return fetchTeamsFile(location)
  }

  async checkCredentials(): Promise<void> {
    await this.getToken()
  }

  private async getToken(): Promise<string> {
    if (this.sender) {
      if (!this.instance) throw new Error('The Agentic User must belong to an installed Teams integration.')
      await this.instance.assertCanSend()
      return this.sender.token()
    }
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value
    this.refreshing ??= this.requestToken().finally(() => { this.refreshing = undefined })
    return this.refreshing
  }

  private async requestToken(): Promise<string> {
    const { tenantId, appId, clientSecret } = this.config
    if (!clientSecret) throw new Error('The bot registration has no client secret.')
    const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({
        grant_type: 'client_credentials', client_id: appId, client_secret: clientSecret,
        scope: 'https://api.botframework.com/.default',
      }),
    })
    if (!response.ok) throw new Error(`Microsoft token request failed (HTTP ${response.status})`)
    const parsed = accessTokenResponse.safeParse(await response.json())
    if (!parsed.success) throw new Error('Microsoft returned an invalid bot token response')
    this.token = { value: parsed.data.access_token, expiresAt: Date.now() + (parsed.data.expires_in - 60) * 1000 }
    return this.token.value
  }

  private client(serviceUrl: string, signal?: AbortSignal) {
    return new Client(teamsServiceUrl(serviceUrl), {
      token: () => this.getToken(),
      timeout: 15_000,
      middlewares: [{
        async invoke({ config }, next) {
          config.maxRedirects = 0
          if (signal) config.signal = signal
          try {
            return await next()
          } catch (error) {
            // SDK errors carry the request, including the bot's Authorization header.
            const failure = z.object({ response: z.object({ status: z.number() }) }).safeParse(error)
            throw new TeamsRequestError(failure.success ? failure.data.response.status : undefined)
          }
        },
      }],
    })
  }

  async listChannels(serviceUrl: string, teamId: string) {
    const channels = await this.client(serviceUrl).teams.getConversations(pathId(teamId))
    return z.array(z.object({ id: z.string().min(1), name: z.string().nullish() })).parse(channels)
  }

  /** No incoming activity exists for a directory invitation. Teams' public proactive endpoint resolves the personal chat. */
  async openPersonalChat(remoteId: string): Promise<{ serviceUrl: string; conversationId: string }> {
    const fallback = 'https://smba.trafficmanager.net/teams'
    const conversation = await this.client(fallback).conversations.create({
      isGroup: false, tenantId: this.config.tenantId,
      bot: { id: `28:${this.config.appId}` }, members: [{ id: remoteId, role: 'user' }],
      channelData: { tenant: { id: this.config.tenantId } },
    })
    if (!conversation?.id) throw new Error('Teams returned no personal chat ID.')
    return { serviceUrl: teamsServiceUrl(conversation.serviceUrl || fallback), conversationId: conversation.id }
  }

  private activity(conversationId: string, activity: Record<string, unknown>) {
    return outboundActivity.parse({
      ...activity,
      from: this.config.factory ? { id: this.config.factory.blueprintId, role: 'bot' } : { id: `28:${this.config.appId}` },
      conversation: { id: conversationId, tenantId: this.config.tenantId },
    })
  }

  async sendActivity(serviceUrl: string, conversationId: string, activity: Record<string, unknown>, replyToId?: string, signal?: AbortSignal): Promise<string> {
    const client = this.client(serviceUrl, signal).conversations
    const body = this.activity(conversationId, activity)
    const posted = replyToId
      ? await client.replyToActivity(pathId(conversationId), replyToId, body)
      : await client.createActivity(pathId(conversationId), body)
    if (body.type === 'typing') return posted?.id ?? ''
    if (!posted?.id) throw new Error('Microsoft Teams returned no message ID')
    return posted.id
  }

  async startChannelPost(serviceUrl: string, channelId: string, activity: Record<string, unknown>): Promise<string> {
    try {
      return await this.sendActivity(serviceUrl, channelId, activity)
    } catch (error) {
      // Classic channels can require the conversation-creation endpoint for a new root post.
      // Only fall back after a definitive rejection; resending after an uncertain failure could double-post.
      if (!(error instanceof TeamsRequestError) || ![400, 404, 405].includes(error.status ?? 0)) throw error
      const posted = await this.client(serviceUrl).conversations.create({ isGroup: true, tenantId: this.config.tenantId,
        channelData: { channel: { id: channelId } }, activity: this.activity(channelId, activity) })
      if (!posted?.activityId) throw new Error('Microsoft Teams returned no channel message ID')
      return posted.activityId
    }
  }

  async sendThreadActivity(serviceUrl: string, scopeId: string, threadRoot: string, conversationId: string,
    scopeType: 'personal' | 'channel' | 'groupChat', activity: Record<string, unknown>): Promise<string> {
    try {
      const posted = await this.client(serviceUrl).conversations.createReplyChainActivity(scopeId, threadRoot, this.activity(scopeId, activity))
      if (!posted?.id) throw new Error('Microsoft Teams returned no thread message ID')
      return posted.id
    } catch (error) {
      // Classic channels address the thread through the original activity's wire conversation id.
      if (scopeType !== 'channel' || !(error instanceof TeamsRequestError) || error.status !== 404) throw error
      return this.sendActivity(serviceUrl, conversationId, activity, threadRoot)
    }
  }

  async updateActivity(serviceUrl: string, conversationId: string, activityId: string, activity: Record<string, unknown>): Promise<void> {
    await this.client(serviceUrl).conversations.updateActivity(pathId(conversationId), pathId(activityId), this.activity(conversationId, activity))
  }

  async deleteActivity(serviceUrl: string, conversationId: string, activityId: string): Promise<void> {
    await this.client(serviceUrl).conversations.deleteActivity(pathId(conversationId), pathId(activityId))
  }

  async setReaction(serviceUrl: string, conversationId: string, activityId: string, name: string, add: boolean): Promise<void> {
    const client = this.client(serviceUrl).conversations
    if (add) await client.addReaction(pathId(conversationId), pathId(activityId), pathId(name))
    else await client.deleteReaction(pathId(conversationId), pathId(activityId), pathId(name))
  }
}
