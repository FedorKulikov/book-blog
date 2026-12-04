#!/usr/bin/env node
// MCP-сервер «Хлеба и букв»: JSON-RPC 2.0 поверх stdio, без внешних зависимостей.
// Принцип: никаких инструментов вида «вызови произвольный URL с произвольным токеном».
// Каждый инструмент — фиксированная операция с проверкой адресата и прав.
import { createInterface } from 'node:readline'
import { platformStatus, telegram, vk, SocialError, config } from './lib/api.mjs'
import { createDraft, listDrafts, publishDraft, readDraft } from './lib/drafts.mjs'
import { tail } from './lib/journal.mjs'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'book-blog-social', version: '0.1.0' }

const stringField = (description) => ({ type: 'string', description })
const objectSchema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

export const TOOLS = [
  { name: 'social_status', description: 'Состояние подключённых площадок: Telegram-канал и сообщество VK.', inputSchema: objectSchema({}) },
  { name: 'journal_tail', description: 'Последние записи журнала операций.', inputSchema: objectSchema({ limit: { type: 'integer', minimum: 1, maximum: 200 } }) },
  { name: 'telegram_channel_info', description: 'Данные подключённого канала: название, тип, число подписчиков.', inputSchema: objectSchema({}) },
  { name: 'telegram_updates', description: 'Доступные обновления бота (getUpdates). Только чтение.', inputSchema: objectSchema({ offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }) },
  { name: 'vk_community_info', description: 'Данные подключённого сообщества VK.', inputSchema: objectSchema({}) },
  { name: 'vk_list_posts', description: 'Последние записи сообщества VK.', inputSchema: objectSchema({ count: { type: 'integer', minimum: 1, maximum: 100 } }) },
  { name: 'vk_comments', description: 'Комментарии к записи сообщества VK.', inputSchema: objectSchema({ postId: { type: 'integer' }, count: { type: 'integer', minimum: 1, maximum: 100 } }, ['postId']) },
  { name: 'vk_stats', description: 'Доступная статистика сообщества VK.', inputSchema: objectSchema({ dateFrom: stringField('YYYY-MM-DD'), dateTo: stringField('YYYY-MM-DD') }) },
  { name: 'draft_create', description: 'Создать черновик публикации. Публикация не выполняется.', inputSchema: objectSchema({ platform: { type: 'string', enum: ['telegram', 'vk'] }, text: stringField('Текст публикации'), imagePath: stringField('Путь к изображению, если есть'), scheduledAt: stringField('ISO-дата отложенной публикации') }, ['platform', 'text']) },
  { name: 'draft_list', description: 'Список черновиков и их статусов.', inputSchema: objectSchema({}) },
  { name: 'draft_show', description: 'Показать черновик полностью.', inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика') }, ['draftId']) },
  { name: 'publish_draft', description: 'Опубликовать одобренный черновик. Требует одобрения владельца и включённого флага публикации.', inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика') }, ['draftId']) },
]

export async function callTool(name, args = {}, fetchImpl) {
  switch (name) {
    case 'social_status':
      return platformStatus(fetchImpl)
    case 'journal_tail':
      return tail(args.limit ?? 20)
    case 'telegram_channel_info': {
      const me = await telegram('getMe', {}, fetchImpl)
      const chat = config().telegramChatId ? await telegram('getChat', { chat_id: config().telegramChatId }, fetchImpl) : null
      const count = config().telegramChatId ? await telegram('getChatMemberCount', { chat_id: config().telegramChatId }, fetchImpl) : null
      return { bot: me?.username ?? null, title: chat?.title ?? null, type: chat?.type ?? null, subscribers: count ?? null }
    }
    case 'telegram_updates':
      return telegram('getUpdates', { offset: args.offset, limit: args.limit ?? 20 }, fetchImpl)
    case 'vk_community_info': {
      const groups = await vk('groups.getById', config().vkGroupId ? { group_id: config().vkGroupId } : {}, fetchImpl)
      const first = Array.isArray(groups) ? groups[0] : groups?.[0]
      return { id: first?.id ?? null, name: first?.name ?? null, type: first?.type ?? null }
    }
    case 'vk_list_posts':
      return vk('wall.get', { owner_id: `-${config().vkGroupId}`, count: args.count ?? 10 }, fetchImpl)
    case 'vk_comments':
      return vk('wall.getComments', { owner_id: `-${config().vkGroupId}`, post_id: args.postId, count: args.count ?? 20 }, fetchImpl)
    case 'vk_stats':
      return vk('partnerStats', { group_id: config().vkGroupId, ...(args.dateFrom ? { date_from: args.dateFrom } : {}), ...(args.dateTo ? { date_to: args.dateTo } : {}) }, fetchImpl)
    case 'draft_create':
      return createDraft(args)
    case 'draft_list':
      return listDrafts().map(({ id, platform, status, target, createdAt, text }) => ({ id, platform, status, target, createdAt, preview: text.slice(0, 80) }))
    case 'draft_show':
      return readDraft(args.draftId)
    case 'publish_draft':
      return publishDraft(args.draftId, fetchImpl)
    default:
      throw new SocialError('tool_not_found', String(name))
  }
}

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

function respondError(id, code, message, data) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }) + '\n')
}

export async function handleMessage(message, fetchImpl) {
  const { id, method, params } = message ?? {}
  if (method === 'initialize') {
    return respond(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO })
  }
  if (method === 'notifications/initialized' || method === 'initialized') return
  if (method === 'ping') return respond(id, {})
  if (method === 'tools/list') return respond(id, { tools: TOOLS })
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    try {
      const result = await callTool(name, args, fetchImpl)
      return respond(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] })
    } catch (error) {
      const code = error instanceof SocialError ? error.code : 'internal_error'
      return respond(id, { content: [{ type: 'text', text: JSON.stringify({ error: code, detail: error?.detail ?? null }) }], isError: true })
    }
  }
  return respondError(id, -32601, 'Method not found')
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
if (isMain) {
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    let message = null
    try { message = JSON.parse(text) } catch { return respondError(null, -32700, 'Parse error') }
    handleMessage(message).catch((error) => respondError(message?.id ?? null, -32603, 'Internal error', String(error?.message ?? error)))
  })
}