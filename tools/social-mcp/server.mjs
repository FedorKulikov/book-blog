#!/usr/bin/env node
// MCP-сервер «Хлеба и букв»: JSON-RPC 2.0 поверх stdio, без внешних зависимостей.
//
// Инструмент публикации отключён по умолчанию. Причина: локальное одобрение
// владельцем выполняется в той же учётной записи ОС, что и агент, и надёжной
// границей полномочий не является. Пока такая граница не обеспечена процессом
// или учётной записью владельца, publish_draft не регистрируется вовсе.
// Включение — только осознанным действием: SOCIAL_ENABLE_PUBLISH_TOOL=true.
import { createInterface } from 'node:readline'
import {
  SocialError, config, platformStatus, telegram, telegramBotRights, vk, vkGroupInfo, vkListPosts, vkStatsParams,
} from './lib/api.mjs'
import { createDraft, listDrafts, publishDraft, readDraft } from './lib/drafts.mjs'
import { tail } from './lib/journal.mjs'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'book-blog-social', version: '0.2.0' }
const publishToolEnabled = () => process.env.SOCIAL_ENABLE_PUBLISH_TOOL === 'true'

const stringField = (description) => ({ type: 'string', description })
const objectSchema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

export const BASE_TOOLS = [
  { name: 'social_status', description: 'Состояние площадок: права бота в канале и данные сообщества VK.', inputSchema: objectSchema({}) },
  { name: 'journal_tail', description: 'Последние записи журнала операций.', inputSchema: objectSchema({ limit: { type: 'integer', minimum: 1, maximum: 200 } }) },
  { name: 'telegram_bot_rights', description: 'Права собственного бота в целевом канале: getMe и getChatMember.', inputSchema: objectSchema({}) },
  { name: 'telegram_channel_info', description: 'Данные подключённого канала и число подписчиков.', inputSchema: objectSchema({}) },
  { name: 'telegram_updates', description: 'Доступные обновления бота (getUpdates). Только чтение.', inputSchema: objectSchema({ offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }) },
  { name: 'vk_community_info', description: 'Данные подключённого сообщества VK.', inputSchema: objectSchema({}) },
  { name: 'vk_list_posts', description: 'Последние записи сообщества VK (только стена сообщества).', inputSchema: objectSchema({ count: { type: 'integer', minimum: 1, maximum: 100 } }) },
  { name: 'vk_comments', description: 'Комментарии к записи сообщества VK.', inputSchema: objectSchema({ postId: { type: 'integer' }, count: { type: 'integer', minimum: 1, maximum: 100 } }, ['postId']) },
  { name: 'vk_stats', description: 'Статистика сообщества VK (partnerStats.getGeneralStatsByPeriod).', inputSchema: objectSchema({ dateFrom: stringField('YYYY-MM-DD'), dateTo: stringField('YYYY-MM-DD') }) },
  { name: 'draft_create', description: 'Создать черновик публикации. Публикация не выполняется.', inputSchema: objectSchema({ platform: { type: 'string', enum: ['telegram', 'vk'] }, text: stringField('Текст публикации'), imagePath: stringField('Локальный файл внутри SOCIAL_MEDIA_INBOX; URL и Telegram file_id не поддерживаются. Для Telegram с изображением текст не длиннее 1024 символов'), scheduledAt: stringField('ISO-дата отложенной публикации') }, ['platform', 'text']) },
  { name: 'draft_list', description: 'Список черновиков и их статусов.', inputSchema: objectSchema({}) },
  { name: 'draft_show', description: 'Показать черновик полностью.', inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика') }, ['draftId']) },
]

export const PUBLISH_TOOL = {
  name: 'publish_draft',
  description: 'Опубликовать черновик. Инструмент выключен по умолчанию; автономная публикация без поштучного одобрения доступна только для Telegram при явном SOCIAL_AUTOPUBLISH_TELEGRAM=true и SOCIAL_PUBLISH_ENABLED=true.',
  inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика') }, ['draftId']),
}

export const listTools = () => (publishToolEnabled() ? [...BASE_TOOLS, PUBLISH_TOOL] : BASE_TOOLS)

export async function callTool(name, args = {}, fetchImpl) {
  if (name === 'publish_draft' && !publishToolEnabled()) throw new SocialError('publish_tool_disabled')
  switch (name) {
    case 'social_status':
      return platformStatus(fetchImpl)
    case 'journal_tail':
      return tail(args.limit ?? 20)
    case 'telegram_bot_rights':
      return telegramBotRights(fetchImpl)
    case 'telegram_channel_info': {
      const rights = await telegramBotRights(fetchImpl)
      const chat = await telegram('getChat', { chat_id: config().telegramChatId }, fetchImpl)
      const count = await telegram('getChatMemberCount', { chat_id: config().telegramChatId }, fetchImpl)
      return { title: chat?.title ?? null, type: chat?.type ?? null, subscribers: count ?? null, bot: rights.botUsername, canPostMessages: rights.canPostMessages }
    }
    case 'telegram_updates':
      return telegram('getUpdates', { offset: args.offset, limit: args.limit ?? 20 }, fetchImpl)
    case 'vk_community_info':
      return vkGroupInfo(fetchImpl)
    case 'vk_list_posts':
      return vkListPosts(args.count ?? 10, fetchImpl)
    case 'vk_comments':
      return vk('wall.getComments', { owner_id: `-${config().vkGroupId}`, post_id: args.postId, count: args.count ?? 20 }, fetchImpl)
    case 'vk_stats': {
      // partnerStats.getGeneralStatsByPeriod не проверен живым ключом: права и формат
      // ответа не подтверждены. Пустой ответ не выдаём за успешную аналитику.
      const raw = await vk('partnerStats.getGeneralStatsByPeriod', vkStatsParams({ ...(args.dateFrom ? { date_from: args.dateFrom } : {}), ...(args.dateTo ? { date_to: args.dateTo } : {}) }), fetchImpl)
      const empty = !raw || (typeof raw === 'object' && Object.keys(raw).length === 0)
      return {
        verified: false,
        note: empty
          ? 'VK статистika не проверена и ответ пуст: считай данние отсутствующими, а не нулевыми'
          : 'VK статистika не проверена живым ключом: значения требуют подтверждения',
        raw,
      }
    }
    case 'draft_create':
      return createDraft(args)
    case 'draft_list':
      return listDrafts().map(({ id, platform, status, target, createdAt, imagePath, text }) => ({ id, platform, status, target, createdAt, hasImage: Boolean(imagePath), preview: text.slice(0, 80) }))
    case 'draft_show':
      return readDraft(args.draftId)
    case 'publish_draft':
      return publishDraft(args.draftId, fetchImpl)
    default:
      throw new SocialError('tool_not_found', String(name))
  }
}

const respond = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
const respondError = (id, code, message, data) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }) + '\n')

export async function handleMessage(message, fetchImpl) {
  const { id, method, params } = message ?? {}
  if (method === 'initialize') return respond(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO })
  if (method === 'notifications/initialized' || method === 'initialized') return
  if (method === 'ping') return respond(id, {})
  if (method === 'tools/list') return respond(id, { tools: listTools() })
  if (method === 'tools/call') {
    try {
      const result = await callTool(params?.name, params?.arguments ?? {}, fetchImpl)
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