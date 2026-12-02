import { CHAT_DIRECTORY_CAPABILITIES } from './definitions'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { agents, readWorkspaceFile } from '../agent-actor'
import { UploadTooLargeError } from '../utils/chunked-upload'
import { captureException } from '../error-reporting'
import { isAuthMode } from '../auth/mode'
import { resolveInternetAppBaseUrl, withSessionUrl, type AppLinkContext } from '../agent-integrations/app-link'
import { relayAcceptResult } from '../agent-integrations/relay-transport'
import type { IntegrationRelayAttachment } from '../agent-integrations/transport'
import type { AgentIntegrationRecord, IntegrationInputEvent, IntegrationInputResult, IntegrationOutput, IntegrationSessionContext } from '../agent-integrations/types'
import { isChatAllowed } from '../services/chat-integration-access-service'
import { webhookEnvelopeSchema } from '../services/webhook-endpoint-schema'
import type { UserRequestEvent } from '../tools/types'
import { guessMimeType } from '../utils/mime'
import { publicWorkspaceFileUrl } from '../utils/workspace-file-url'
import type { RelayAcceptResult } from '../webhook-relay/types'
import { ChatAgentIntegration, type ChatClassifyContext, type OutgoingMessage, type SendFileOptions } from './chat-agent-integration'
import type { TeamsConfig } from './config-schema'
import { describeUnsupportedRequest, splitChatMessage } from './utils'
import { incomingMessageSchema } from './message-schema'
import { TeamsApi, TeamsRequestError } from './teams-api'
import { confirmExternalAgentApp } from '../team-directory/provisioning'
import { TeamsFactoryInstance } from './teams-factory-lifecycle'
import { factoryAddress, teamsFactoryRelays } from './teams-factory-relay'
import { factoryLifecycleSchema } from './teams-factory-schema'
import { clearCompletedChannel } from '../agent-integrations/finished-setup'
import { toPublicAgentIntegration } from '../agent-integrations/serialization'
import { createTeamsSocket } from './teams-socket'
import { teamsInlineImage } from './teams-inline-image'
import { NoImageError } from './chat-visuals'
import {
  matchesTeamsInstallation, sameTeamsApp, teamsActivitySchema, teamsChatScope, teamsExternalId, teamsIncomingMessage,
  teamsParentChatId, teamsScopeId, type TeamsActivity,
} from './teams-activity'
import {
  adaptiveCard, adaptiveContentType, adaptiveReply, executeAction, fileConsentAction,
  teamsCardContext, teamsFileEvent, teamsQuestionAnswers, teamsQuestionCard, teamsReviewCard, type TeamsCard,
} from './teams-card-schema'
import { readTeamsReview, signTeamsReview } from './teams-review-action'
import { TeamsCardStore } from './teams-card-store'
import { TeamsConversationStore } from './teams-conversation-store'
import { teamsReferenceSchema } from './teams-reference-schema'
import { fetchTeamsFile, isTeamsFileUrl, isTeamsInlineImageUrl, uploadTeamsFile } from './teams-files'

const textActivity = (text: string) => ({ type: 'message', textFormat: 'markdown', text })
const cardActivity = (content: unknown, summary: string) => ({ type: 'message', summary, attachments: [{ contentType: adaptiveContentType, content }] })
const routedMessage = incomingMessageSchema.extend({ reference: teamsReferenceSchema.optional() })
const maxText = 8000
// Teams displays a typing activity for about five seconds.
const TYPING_REFRESH_MS = 4_000
const fileDigest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
type InvokeResponse = { status: number; body?: unknown }
type SavedCard = NonNullable<Awaited<ReturnType<TeamsCardStore['get']>>>
type TypingPulse = { controller: AbortController; finishedAt?: number }

function matchesCardConversation(a: TeamsActivity, chatId: string, activityId?: string | null) {
  const scopeType = a.conversation.conversationType
  const scopeId = teamsScopeId(a)
  if ((teamsParentChatId(chatId) ?? chatId) !== teamsExternalId(scopeType, scopeId)) return false
  const chain = a.channelData?.replyChain?.id || a.conversation.id.split(';messageid=')[1]
  return !chain || chain === activityId || teamsExternalId(scopeType, scopeId, chain) === chatId
}

export class TeamsConnector extends ChatAgentIntegration {
  readonly provider = 'teams' as const
  readonly api: TeamsApi
  private readonly factory?: TeamsFactoryInstance
  private readonly cards?: TeamsCardStore
  private readonly references?: TeamsConversationStore
  private connected = false
  private socket?: ReturnType<typeof createTeamsSocket>
  private relay?: IntegrationRelayAttachment
  private readonly typing = new Map<string, TypingPulse>()

  constructor(private readonly config: TeamsConfig, private appLink?: AppLinkContext, private record?: AgentIntegrationRecord) {
    super()
    if (record && config.factory) this.factory = new TeamsFactoryInstance(record.id, config.factory)
    this.api = new TeamsApi(config, this.factory)
    if (record) {
      this.cards = new TeamsCardStore(record.id, config.tenantId, config.appId)
      this.references = new TeamsConversationStore(record.id, config.tenantId, config.appId, this.api, config.factory)
    }
  }
  private get cardStore() {
    if (!this.cards) throw new Error('Teams installation is unavailable')
    return this.cards
  }
  private get store() {
    if (!this.references) throw new Error('Teams installation is unavailable')
    return this.references
  }
  static discoveryCapabilities = CHAT_DIRECTORY_CAPABILITIES
  protected fetchAttachment(url: string): Promise<Response> {
    if (isTeamsInlineImageUrl(url)) return this.api.fetchInlineImage(url)
    return this.factory ? this.api.fetchSharedFile(url) : fetchTeamsFile(url)
  }
  protected get attachmentFailureHint() {
    return this.factory ? 'For documents, share the file with this agent and check that its blueprint has delegated Microsoft Graph Files.Read permission.' : ''
  }
  async listChatUsers() {
    const rows = await this.store.destinations(true)
    return { items: rows.slice(0, 200).map(row => ({ id: row.userId, name: row.name || row.userId })), truncated: rows.length > 200 }
  }
  async listChatChannels() {
    const [channels, groups] = await Promise.all([this.store.channels(), this.store.destinations(false)])
    const rows = [...channels, ...groups]
    return { items: rows.slice(0, 200).map(row => ({ id: row.id, name: row.name || 'Teams conversation', isMember: true })), truncated: rows.length > 200 }
  }
  async resolveDirectChat(userId: string) {
    const [dm] = await this.store.destinations(true, userId.toLowerCase())
    if (!dm) throw new Error('Ask the person to send the app a personal message in Teams first.')
    return dm.id
  }
  resolveRoute(event: IntegrationInputEvent) {
    const operation = teamsFileEvent.safeParse(event.payload)
    if (operation.success) return { externalId: event.externalId, action: 'run' as const, replyTarget: { respondentId: operation.data.senderId } }
    const route = super.resolveRoute(event)
    const message = routedMessage.parse(event.payload)
    return { ...route, sessionReference: message.reference, replyTarget: { ...route.replyTarget, respondentId: message.userId } }
  }
  static parentChatId = teamsParentChatId
  static classifyChatId({ chatId }: ChatClassifyContext) {
    if (teamsParentChatId(chatId)) return 'thread' as const
    switch (teamsChatScope(chatId)) {
      case 'personal': return 'dm' as const
      case 'channel': return 'channel' as const
      case 'groupChat': return 'group' as const
    }
  }
  static generateSystemPrompt = () => [
    'You are chatting in Microsoft Teams. In channels and group chats people mention you on every turn. Keep replies in the conversation.',
    'When someone asks to see a chart or image, show it inline in your reply using Markdown, for example ![Chart description](/workspace/output/chart.png). Gamut fits the image to Teams automatically.',
    'Use deliver_file for documents or when someone asks for the original image as a downloadable file. In personal chat, Teams asks them to allow a OneDrive upload.',
  ].join('\n')

  async connect() {
    if (this.socket) return this.socket.start()
    if (this.connected) return
    if (this.config.deliveryMode === 'socket') {
      const socket = createTeamsSocket(this.config, raw => this.acceptActivity(raw), error => {
        if (this.socket === socket) this.emitError(error)
      })
      this.socket = socket
      this.connected = true
      try { await socket.start() }
      catch (error) {
        if (this.socket === socket) await this.disconnect()
        throw error
      }
      return
    }
    const binding = this.config.relay
    if (!binding || !this.host.relay) throw new Error('Teams HTTPS delivery requires a connected webhook relay.')
    if (this.config.factory) {
      if (!this.factory || binding.managedBy !== 'directory') throw new Error('The Agentic User requires its factory callback.')
      this.relay = teamsFactoryRelays.attach(binding, { identity: this.config.factory,
        accept: async raw => {
          const result = await this.acceptActivity(raw)
          return typeof result === 'string' ? relayAcceptResult(result) : result.status >= 500 ? 'retry' : 'accepted'
        },
      })
      this.connected = true
      return
    }
    this.relay = this.host.relay.attach(binding, async events => {
      const results = new Map<string, RelayAcceptResult>()
      for (const event of events) {
        if (!this.connected) { results.set(event.id, 'retry'); continue }
        const envelope = webhookEnvelopeSchema.safeParse(event.payload)
        if (event.endpointId !== binding.endpointId || !envelope.success || envelope.data.kind !== 'event' || !envelope.data.verified
          || envelope.data.verification_algorithm !== 'microsoft-teams' || !envelope.data.body) {
          results.set(event.id, 'discard'); continue
        }
        const { body, body_encoding } = envelope.data
        let raw: unknown
        try { raw = JSON.parse(Buffer.from(body, body_encoding === 'base64' ? 'base64' : 'utf8').toString('utf8')) }
        catch { results.set(event.id, 'discard'); continue }
        const result = await this.acceptActivity(raw)
        results.set(event.id, typeof result === 'string' ? relayAcceptResult(result) : result.status >= 500 ? 'retry' : 'accepted')
      }
      return results
    })
    this.connected = true
  }
  async sessionsToRecover() {
    return this.cards ? this.cards.pendingRequestChats() : []
  }
  async disconnect() {
    this.connected = false
    for (const chatId of this.typing.keys()) this.cancelTyping(chatId)
    const socket = this.socket
    this.socket = undefined
    await socket?.stop()
    this.relay?.detach()
    this.relay = undefined
    this.releaseAllAcknowledgements()
  }
  isConnected() {
    if (this.socket) return this.socket.isReady()
    return this.connected && (!this.relay || this.relay.isAttached())
  }
  activeTransport() { return this.isConnected() ? this.relay ? 'relay' as const : 'direct' as const : null }

  private async confirmInstallation(roundTrip = false) {
    const app = this.config.provisionedApp
    if (!this.record || app?.installMode !== 'external' || (app.installed && (!roundTrip || app.roundTripVerified))) return
    try {
      await confirmExternalAgentApp(this.record.id, roundTrip)
      const firstInstall = !app.installed
      app.installed = true
      if (roundTrip) app.roundTripVerified = true
      if (firstInstall) clearCompletedChannel(toPublicAgentIntegration({ ...this.record, config: JSON.stringify(this.config) }))
    } catch (error) {
      // The provider already accepted the reply. A failed status write must never resend it.
      captureException(error, { tags: { component: 'teams', operation: 'confirm-app-installation' } })
    }
  }

  async acceptActivity(raw: unknown): Promise<IntegrationInputResult | InvokeResponse> {
    if (!this.connected) return 'retry'
    if (this.factory && this.config.factory) {
      const identity = this.config.factory
      const lifecycle = factoryLifecycleSchema.safeParse(raw)
      if (lifecycle.success) return await this.factory.lifecycle(lifecycle.data) ? 'accepted' : 'rejected'
      const address = factoryAddress(raw)
      if (!address || address.tenantId !== identity.tenantId || address.blueprintId !== identity.blueprintId ||
        address.agentUserId !== identity.agentUserId || address.agentClientId !== identity.agentClientId) return 'rejected'
      const blocked = await this.factory.inboundStatus()
      if (blocked) return blocked
    }
    const parsed = teamsActivitySchema.safeParse(raw)
    if (!parsed.success || (!this.config.factory && !matchesTeamsInstallation(parsed.data, this.config.tenantId, this.config.appId))) return 'rejected'
    const activity = parsed.data
    const eventType = activity.channelData?.eventType
    const appRemoved = activity.type === 'installationUpdate' && ['remove', 'remove-upgrade'].includes(activity.action ?? '')
    const removal = activity.type === 'conversationUpdate' && (eventType === 'teamDeleted' || eventType === 'channelDeleted' ||
      activity.membersRemoved?.some(m => sameTeamsApp(m.id, activity.recipient.id)))
    if (appRemoved || removal) {
      const teamId = activity.channelData?.team?.id ?? activity.channelData?.teamsTeamId
      await this.store.uninstall(teamsScopeId(activity), teamId, eventType === 'channelDeleted')
      return 'accepted'
    }
    const teamId = activity.channelData?.team?.id ?? activity.channelData?.teamsTeamId
    const install = activity.type === 'installationUpdate' && ['add', 'add-upgrade'].includes(activity.action ?? '')
      || activity.type === 'conversationUpdate' && activity.membersAdded?.some(member => sameTeamsApp(member.id, activity.recipient.id))
    if (install) {
      if (teamId) await this.store.updateTeam(teamId, { id: teamId, serviceUrl: activity.serviceUrl, name: activity.channelData?.team?.name })
      await this.confirmInstallation()
      return 'accepted'
    }
    if (!activity.from.aadObjectId || sameTeamsApp(activity.from.id, activity.recipient.id)) return 'rejected'
    if (activity.type === 'invoke') return this.invoke(activity)
    // Older Teams clients use the Action.Submit fallback, delivered as a message.
    if (activity.type === 'message' && activity.value != null) {
      const action = z.record(z.string(), z.unknown()).safeParse(activity.value)
      if (!action.success) return 'rejected'
      const response = await this.answer(activity, action.data)
      if (response.status >= 500) return 'retry'
      return response.body.statusCode === 200 ? 'accepted' : 'rejected'
    }
    const message = teamsIncomingMessage(activity, !!this.factory)
    if (!message) return 'accepted'
    if (teamId) await this.store.updateTeam(teamId, { id: teamId, serviceUrl: activity.serviceUrl, name: activity.channelData?.team?.name })
    const reference = await this.store.remember(activity, message.userId, message.chatName)
    await this.confirmInstallation()
    const routed = { ...message, reference }
    return this.emitMessage(routed)
  }

  private async post(chatId: string, activity: Record<string, unknown>, replyTo?: string) {
    this.cancelTyping(chatId)
    const ref = await this.store.reference(chatId)
    let id: string
    if (ref.threadRoot) id = await this.api.sendThreadActivity(ref.serviceUrl, ref.scopeId, ref.threadRoot, ref.conversationId, ref.scopeType, activity)
    else if (ref.scopeType === 'channel' && !replyTo) id = await this.api.startChannelPost(ref.serviceUrl, ref.scopeId, activity)
    else id = await this.api.sendActivity(ref.serviceUrl, ref.conversationId, activity, replyTo)
    if (id && ref.originatorId && activity.type === 'message') await this.confirmInstallation(true)
    return id
  }
  private async edit(chatId: string, activityId: string, activity: Record<string, unknown>) {
    this.cancelTyping(chatId)
    const ref = await this.store.reference(chatId)
    await this.api.updateActivity(ref.serviceUrl, ref.conversationId, activityId, activity)
  }
  async sendMessage(chatId: string, message: OutgoingMessage) {
    let id = ''
    for (const chunk of splitChatMessage(message.text, maxText)) id = await this.post(chatId, textActivity(chunk), message.replyToExternalId)
    return id
  }
  async sendStreamingUpdate(chatId: string, text: string, existingId?: string, replyTo?: string) {
    const partial = text.length > maxText ? text.slice(0, maxText - 1) + '…' : text
    if (!existingId) return this.post(chatId, textActivity(partial), replyTo)
    await this.edit(chatId, existingId, textActivity(partial))
    return existingId
  }
  async finalizeStreamingMessage(chatId: string, id: string, text: string) {
    const [first, ...rest] = splitChatMessage(text, maxText)
    await this.edit(chatId, id, textActivity(first))
    for (const chunk of rest) await this.post(chatId, textActivity(chunk))
  }
  async retireStreamingMessage(chatId: string, id: string) {
    const ref = await this.store.reference(chatId)
    await this.api.deleteActivity(ref.serviceUrl, ref.conversationId, id)
  }
  async startWorking(chatId: string) {
    if (!this.connected) return
    const previous = this.typing.get(chatId)
    if (previous && (previous.finishedAt === undefined || Date.now() - previous.finishedAt < TYPING_REFRESH_MS)) return
    const pulse: TypingPulse = { controller: new AbortController() }
    this.typing.set(chatId, pulse)
    const signal = AbortSignal.any([pulse.controller.signal, AbortSignal.timeout(TYPING_REFRESH_MS)])
    try {
      const ref = await this.store.reference(chatId)
      if (!signal.aborted) await this.api.sendActivity(ref.serviceUrl, ref.conversationId, { type: 'typing' }, undefined, signal)
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      pulse.finishedAt = Date.now()
    }
  }
  private cancelTyping(chatId: string) {
    this.typing.get(chatId)?.controller.abort()
    this.typing.delete(chatId)
  }
  async stopWorking(chatId: string) { this.cancelTyping(chatId) }
  private async react(chatId: string, messageId: string, add: boolean) {
    if (add && !(await isChatAllowed(this.store.integrationId, chatId))) return
    const ref = await this.store.reference(chatId)
    await this.api.setReaction(ref.serviceUrl, ref.conversationId, messageId, '1f440_eyes', add)
  }
  protected addAcknowledgement(chatId: string, messageId: string) { return this.react(chatId, messageId, true) }
  protected removeAcknowledgement(chatId: string, messageId: string) { return this.react(chatId, messageId, false) }

  private async postCard(chatId: string, requestId: string | undefined, card: TeamsCard, render: (token: string) => Record<string, unknown>, respondentId?: string) {
    const token = randomUUID()
    const recipient = await this.cardRecipient(chatId, respondentId)
    await this.cardStore.save(chatId, token, requestId, card, recipient)
    let id: string
    try { id = await this.post(chatId, render(token)) }
    catch (err) { await this.cardStore.forget(chatId, token); throw err }
    // The next turn may have closed the question while Microsoft was posting it.
    if (!(await this.cardStore.bind(chatId, token, id))) await this.closeCard(chatId, id, 'Request closed.')
    return id
  }
  private async cardRecipient(chatId: string, respondentId?: string) {
    const recipient = respondentId ?? (await this.store.reference(chatId)).originatorId
    if (!recipient) throw new Error('Teams request requires a recipient in this conversation')
    return recipient
  }
  async sendUserRequestCard(chatId: string, event: UserRequestEvent, sessionId?: string, respondentId?: string) {
    if (event.type !== 'question_request') return this.sendMessage(chatId, { text: describeUnsupportedRequest(event, withSessionUrl(this.appLink, sessionId)) })
    if (event.toolUseId.startsWith('review:')) {
      const review = await signTeamsReview(this.store.integrationId, {
        requestId: event.toolUseId.split(':')[1], chatId,
        respondentId: await this.cardRecipient(chatId, respondentId),
      })
      return this.post(chatId, cardActivity(teamsReviewCard(event.questions[0].question, review), 'Permission request'))
    }
    const card = { kind: 'question' as const, questions: event.questions }
    return this.postCard(chatId, event.toolUseId, card, token => cardActivity(teamsQuestionCard(token, chatId, card), 'Question from your agent'), respondentId)
  }
  async sendFile(chatId: string, data: Buffer, filename: string, caption?: string, options?: SendFileOptions) {
    const path = options?.workspacePath
    if (options?.asImage) {
      const preview = await teamsInlineImage(data, this.record?.agentSlug, options.deadline).catch((err: unknown) => {
        // If this installation cannot render a preview, a DM can still offer the original workspace file.
        if (err instanceof NoImageError && path && teamsChatScope(chatId) === 'personal' && Date.now() < (options.deadline ?? Infinity)) return undefined
        throw err
      })
      if (preview) {
        const name = guessMimeType(filename) === preview.mime ? filename : `${filename.replace(/\.[^.]*$/, '')}.${preview.mime.split('/')[1]}`
        return this.post(chatId, { type: 'message', text: caption, attachments: [{
          name: options.altText || name, contentType: preview.mime, contentUrl: `data:${preview.mime};base64,${preview.data.toString('base64')}`,
        }] })
      }
    }
    if (!path || !this.record) throw new Error('Teams file delivery requires a workspace file')
    if (teamsChatScope(chatId) !== 'personal') {
      const base = resolveInternetAppBaseUrl()
      if (!base || !isAuthMode()) throw new Error('Open the file in Gamut or request a personal Teams delivery')
      const url = publicWorkspaceFileUrl(base, this.record.agentSlug, path, { inline: false })
      return this.post(chatId, cardActivity(adaptiveCard([{ type: 'TextBlock', text: caption || filename, wrap: true }],
        [{ type: 'Action.OpenUrl', title: 'Download in Gamut', url }]), filename))
    }
    if (!data.length) throw new Error('Teams cannot accept empty files')
    if (options?.proactive && this.host.ensureSession) {
      await this.store.attachOutboundPersonalReference(chatId, this.host.ensureSession)
    }
    return this.postCard(chatId, undefined, { kind: 'file', path, filename, size: data.length, sha256: fileDigest(data) }, token => ({
      type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.teams.card.file.consent', name: filename,
        content: { description: caption || filename, sizeInBytes: data.length, acceptContext: { token, chatId }, declineContext: { token, chatId } } }],
    }))
  }

  private async currentCard(a: TeamsActivity, { token, chatId }: z.infer<typeof teamsCardContext>): Promise<SavedCard | undefined> {
    const row = await this.cardStore.get(token, chatId)
    if (!row?.activityId || row.respondentId !== a.from.aadObjectId?.toLowerCase() || (a.replyToId && a.replyToId !== row.activityId)) return
    if (!matchesCardConversation(a, row.externalId, row.activityId)) return
    if (!(await isChatAllowed(this.store.integrationId, row.externalId))) return
    return row
  }
  private async answer(a: TeamsActivity, data: Record<string, unknown>) {
    if (typeof data.review === 'string') return this.answerReview(a, data.review, data.answer)
    const address = teamsCardContext.safeParse(data)
    const row = address.success ? await this.currentCard(a, address.data) : undefined
    if (!row?.requestId || row.card.kind !== 'question') return adaptiveReply(400, 'This request is unavailable to this account.')
    const value = teamsQuestionAnswers(row.card.questions, data)
    if (!value) return adaptiveReply(400, 'Select an answer for each question.')
    await this.emitEvent({ type: 'response', externalId: row.externalId, requestKind: 'input', requestId: row.requestId, value })
    return adaptiveReply(200, 'Response submitted.')
  }
  private async answerReview(a: TeamsActivity, token: string, decision: unknown) {
    const context = await readTeamsReview(this.store.integrationId, token)
    if (!context || context.respondentId !== a.from.aadObjectId?.toLowerCase()
      || !matchesCardConversation(a, context.chatId, a.replyToId) || !(await isChatAllowed(this.store.integrationId, context.chatId))) {
      return adaptiveReply(400, 'This request is unavailable to this account.')
    }
    if (decision !== 'allow' && decision !== 'deny') return adaptiveReply(400, 'Select Allow or Deny.')
    let applied: boolean | undefined
    await this.emitEvent({
      type: 'response', requestKind: 'review', requestId: context.requestId, externalId: context.chatId,
      value: decision, onReviewResult: result => { applied = result },
    })
    if (applied === undefined) return { ...adaptiveReply(503, 'Could not submit the decision.'), status: 503 }
    const message = applied ? (decision === 'allow' ? 'Approved.' : 'Denied.') : 'This request was already handled.'
    if (a.replyToId) await this.closeCard(context.chatId, a.replyToId, message)
    return adaptiveReply(200, message)
  }
  private async invoke(a: TeamsActivity): Promise<InvokeResponse> {
    if (a.name === 'adaptiveCard/action') {
      const action = executeAction.safeParse(a.value)
      return action.success ? this.answer(a, action.data.action.data) : adaptiveReply(400, 'Unknown card action.')
    }
    if (a.name !== 'fileConsent/invoke') return { status: 501 }
    const action = fileConsentAction.safeParse(a.value)
    if (!action.success) return { status: 400 }
    const row = await this.currentCard(a, action.data.context)
    if (!row || row.card.kind !== 'file') return { status: 403 }
    const { uploadInfo } = action.data
    if (action.data.action === 'accept' && (!uploadInfo || !isTeamsFileUrl(uploadInfo.uploadUrl) || !isTeamsFileUrl(uploadInfo.contentUrl))) return { status: 400 }
    // The inbox's unique event id makes accept and decline competing decisions.
    // Microsoft receives its invoke receipt as soon as the decision is durable.
    const result = await this.emitEvent({
      type: 'input', id: 'teams-file-consent:' + row.token, externalId: row.externalId, timestamp: new Date(),
      payload: teamsFileEvent.parse({ kind: 'teams.file-consent', senderId: row.respondentId, consent: action.data }),
    })
    return { status: result === 'retry' ? 503 : result === 'rejected' ? 403 : 200 }
  }

  async authorize(context: IntegrationSessionContext, event: IntegrationInputEvent) {
    return teamsFileEvent.safeParse(event.payload).success ? this.isAllowed(context) : super.authorize(context, event)
  }
  async acknowledgeInput(event: IntegrationInputEvent) {
    if (!teamsFileEvent.safeParse(event.payload).success) await super.acknowledgeInput(event)
  }
  async handleProviderInput(event: IntegrationInputEvent, context: IntegrationSessionContext, assertCurrent: () => void = () => {}) {
    const operation = teamsFileEvent.safeParse(event.payload)
    if (!operation.success) return false
    const { consent, senderId } = operation.data
    const row = await this.cardStore.get(consent.context.token, consent.context.chatId)
    if (!row?.activityId || row.card.kind !== 'file' || row.externalId !== context.externalId || row.respondentId !== senderId || !(await this.isAllowed(context))) return true
    assertCurrent()
    const card = row.card
    if (consent.action === 'decline') {
      await this.edit(row.externalId, row.activityId, textActivity(`File declined: ${card.filename}`))
    } else {
      const info = consent.uploadInfo
      if (!info || !isTeamsFileUrl(info.uploadUrl) || !isTeamsFileUrl(info.contentUrl)) throw new Error('Invalid Microsoft file destination')
      let uploaded = card.uploaded
      if (!uploaded) {
        const agent = await agents.require(context.integration.agentSlug)
        // A file that grew since the card was posted is refused unread, as changed.
        const file = await readWorkspaceFile(agent.files, card.path, card.size)
          .catch((err: unknown) => { if (err instanceof UploadTooLargeError) return null; throw err })
        assertCurrent()
        if (!file || file.length !== card.size || fileDigest(file) !== card.sha256) {
          await this.edit(row.externalId, row.activityId, textActivity(`The file ${card.filename} changed. Ask the agent to share a new copy.`))
          await this.cardStore.forget(row.externalId, row.token)
          return true
        }
        if (!(await this.isAllowed(context)) || !(await this.cardStore.get(row.token, row.externalId))) return true
        assertCurrent()
        await uploadTeamsFile(info.uploadUrl, file)
        uploaded = { uniqueId: info.uniqueId, fileType: info.fileType, contentUrl: info.contentUrl }
        if (!(await this.cardStore.uploaded(row.externalId, row.token, uploaded))) return true
      }
      assertCurrent()
      await this.edit(row.externalId, row.activityId, { type: 'message', attachments: [{
        name: card.filename, contentType: 'application/vnd.microsoft.teams.card.file.info', contentUrl: uploaded.contentUrl,
        content: { uniqueId: uploaded.uniqueId, fileType: uploaded.fileType },
      }] })
    }
    await this.cardStore.forget(row.externalId, row.token)
    return true
  }
  private async closeCards(chatId: string, message: string, requestId?: string) {
    // Retire the buttons locally first. Updating their appearance in Teams is best effort.
    for (const activityId of await this.cardStore.retireRequests(chatId, requestId)) {
      await this.closeCard(chatId, activityId, message)
    }
  }
  private async closeCard(chatId: string, activityId: string, message: string) {
    try {
      await this.edit(chatId, activityId, cardActivity(adaptiveCard([{ type: 'TextBlock', text: message, wrap: true }]), message))
    } catch (error) {
      if (error instanceof TeamsRequestError && (error.status === 404 || error.status === 410)) return
      captureException(error, { level: 'warning', tags: { component: 'teams', operation: 'close-card' } })
    }
  }
  async dismissOpenCards(chatId: string) { await this.closeCards(chatId, 'Request closed.') }
  async deliver(context: IntegrationSessionContext, output: IntegrationOutput) {
    if (output.type === 'request-settled' && output.requestId) {
      await this.closeCards(context.externalId, 'This request was already handled.', output.requestId)
      return
    }
    if (output.type === 'request-resolved') {
      const review = output.kind === 'proxy_review' || output.kind === 'x_agent_review'
      const status = review && output.outcome === 'answered' ? 'Approved' : review && output.outcome === 'declined' ? 'Denied'
        : output.outcome === 'timeout' ? 'Request expired' : `Request ${output.outcome}`
      await this.closeCards(context.externalId, status + '.', output.requestId)
      return
    }
    await super.deliver(context, output)
  }
}
