import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { db } from '../db'
import { changesOf } from '../db/batch'
import { chatIntegrationSessions as sessions } from '../db/schema'
import { teamsSessionCard, teamsSessionCards, type TeamsCard } from './teams-card-schema'

const lifetimeMs = 7 * 24 * 60 * 60 * 1000
const cardsJson = sql<string | null>`json_extract(${sessions.providerData}, '$.cards')`
type Cards = z.infer<typeof teamsSessionCards>

function readCardJson(raw: string): unknown {
  try { return JSON.parse(raw) }
  catch { throw new Error('Stored Teams card data is invalid') }
}

// An ordinary review is resolved by its signed button and the shared review
// authority. Question forms and OneDrive file offers need their original
// inputs and the Teams activity to edit, so keep those with the chat session.
export class TeamsCardStore {
  constructor(private readonly integrationId: string, private readonly tenantId: string, private readonly appId: string) {}

  private active(chatId?: string) {
    return and(eq(sessions.integrationId, this.integrationId), isNull(sessions.archivedAt),
      chatId === undefined ? undefined : eq(sessions.externalChatId, chatId),
      sql`json_extract(${sessions.providerData}, '$.reference.tenantId') = ${this.tenantId.toLowerCase()}`,
      sql`json_extract(${sessions.providerData}, '$.reference.appId') = ${this.appId.toLowerCase()}`)
  }

  private async change<T>(chatId: string, update: (cards: Cards) => T, token?: string): Promise<T | undefined> {
    const fields = { id: sessions.id, raw: cardsJson }
    const owner = async () => db.select(fields).from(sessions).where(and(this.active(chatId), token ?
      sql`json_type(${sessions.providerData}, ${'$.cards."' + token + '"'}) is not null` : undefined))
      .orderBy(desc(sessions.updatedAt), desc(sessions.createdAt)).limit(1).get()
    let row = await owner()
    // Compare just the cards. A concurrent update to the conversation reference
    // survives the json_set; two card changes are reapplied to the winning write.
    while (row) {
      const activeRow = and(this.active(chatId), eq(sessions.id, row.id))
      const cards = teamsSessionCards.parse(readCardJson(row.raw ?? '{}'))
      const cutoff = Date.now() - lifetimeMs
      for (const [token, card] of Object.entries(cards)) if (card.createdAt <= cutoff) delete cards[token]
      const result = update(cards)
      const next = JSON.stringify(teamsSessionCards.parse(cards))
      if (next === (row.raw ?? '{}')) return result
      const providerData = next === '{}' ? sql`json_remove(${sessions.providerData}, '$.cards')`
        : sql`json_set(coalesce(${sessions.providerData}, '{}'), '$.cards', json(${next}))`
      const wrote = await db.update(sessions).set({ providerData })
        .where(and(activeRow, sql`${cardsJson} IS ${row.raw}`)).run()
      if (changesOf(wrote)) return result
      // An automatic handoff moves the same token to the new mapping. A
      // reset removes its active owner, so a late write cannot recreate it.
      row = token ? await owner() : await db.select(fields).from(sessions).where(activeRow).get()
    }
  }

  async save(chatId: string, token: string, requestId: string | undefined, card: TeamsCard, respondentId: string) {
    const saved = await this.change(chatId, cards => {
      cards[token] = { respondentId, requestId: requestId ?? null, activityId: null, createdAt: Date.now(), card }
      return true
    })
    if (!saved) throw new Error('Teams request requires an active chat session')
  }

  async bind(chatId: string, token: string, activityId: string) {
    return this.change(chatId, cards => {
      if (!cards[token]) return false
      cards[token].activityId = activityId
      return true
    }, token)
  }

  async get(token: string, chatId?: string) {
    // New cards carry a chat ID to seek directly to the indexed session.
    // Earlier preview buttons carried only a UUID. The authenticated activity
    // and stored recipient are checked by the connector for both formats.
    const path = '$.cards."' + token + '"'
    const value = sql<string | null>`json_extract(${sessions.providerData}, ${path})`
    const row = await db.select({ value, externalId: sessions.externalChatId }).from(sessions)
      .where(and(this.active(chatId), sql`${value} IS NOT NULL`)).limit(1).get()
    if (!row?.value) return
    const card = teamsSessionCard.parse(readCardJson(row.value))
    if (card.createdAt > Date.now() - lifetimeMs) return { ...card, externalId: row.externalId, token }
  }

  async pendingRequestChats() {
    return db.selectDistinct({ externalId: sessions.externalChatId }).from(sessions).where(and(this.active(),
      sql`EXISTS (SELECT 1 FROM json_each(${sessions.providerData}, '$.cards') c
        WHERE json_extract(c.value, '$.requestId') IS NOT NULL AND json_extract(c.value, '$.createdAt') > ${Date.now() - lifetimeMs})`)).all()
  }

  async retireRequests(chatId: string, requestId?: string) {
    return await this.change(chatId, cards => {
      const ids: string[] = []
      for (const [token, card] of Object.entries(cards)) {
        if (card.requestId === null || (requestId !== undefined && card.requestId !== requestId)) continue
        delete cards[token]
        if (card.activityId) ids.push(card.activityId)
      }
      return ids
    }) ?? []
  }

  async uploaded(chatId: string, token: string, uploaded: NonNullable<Extract<TeamsCard, { kind: 'file' }>['uploaded']>) {
    return this.change(chatId, cards => {
      const card = cards[token]?.card
      if (card?.kind !== 'file' || card.uploaded) return false
      card.uploaded = uploaded
      return true
    }, token)
  }

  async forget(chatId: string, token: string) {
    await this.change(chatId, cards => { delete cards[token] }, token)
  }
}
