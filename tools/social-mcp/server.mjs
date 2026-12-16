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
  SocialError, config, telegram, telegramBotRights,
} from './lib/api.mjs'
import { listDrafts, markDraftPublished, publishDraft, readDraft, updateDraft } from './lib/drafts.mjs'
import { draftCreateChecked, editorPlan, manualPublishCheck } from './lib/editor.mjs'
import { tail } from './lib/journal.mjs'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'book-blog-social', version: '0.2.0' }
const publishToolEnabled = () => process.env.SOCIAL_ENABLE_PUBLISH_TOOL === 'true'
// Режим автоматического редактора включается только headless-overlay.
// В нём доступны ровно три инструмента; всё остальное запрещено и в
// tools/list, и при прямом вызове callTool.
export const SCHEDULED_EDITOR_TOOLS = new Set(['editor_plan', 'draft_create_checked', 'draft_show'])
const scheduledEditorMode = () => process.env.SOCIAL_EDITOR_MODE === 'scheduled'

const stringField = (description) => ({ type: 'string', description })
const objectSchema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

export const BASE_TOOLS = [
  { name: 'social_status', description: 'Состояние только Telegram-канала @bukleb и права бота.', inputSchema: objectSchema({}) },
  { name: 'journal_tail', description: 'Последние записи журнала операций.', inputSchema: objectSchema({ limit: { type: 'integer', minimum: 1, maximum: 200 } }) },
  { name: 'telegram_bot_rights', description: 'Права собственного бота в целевом канале: getMe и getChatMember.', inputSchema: objectSchema({}) },
  { name: 'telegram_channel_info', description: 'Данные подключённого канала и число подписчиков.', inputSchema: objectSchema({}) },
  { name: 'draft_list', description: 'Список черновиков и их статусов.', inputSchema: objectSchema({}) },
  { name: 'draft_show', description: 'Показать черновик полностью.', inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика') }, ['draftId']) },
  { name: 'draft_update', description: 'Изменить текст существующего Telegram-черновика в статусе draft. Публикация не выполняется; одобрение владельца при изменении снимается.', inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика'), text: stringField('Новый текст публикации') }, ['draftId', 'text']) },
  { name: 'editor_plan', description: 'Собрать источники, выбрать одну тему и вернуть план: planId, topicKey, факты и URL первоисточника. Черновик не создаётся.', inputSchema: objectSchema({}) },
  { name: 'draft_create_checked', description: 'Создать Telegram-черновик по плану editor_plan только после повторной проверки плана, URL и gate. Повтор того же planId не создаёт дубль.', inputSchema: objectSchema({ planId: stringField('Идентификатор плана editor_plan'), text: stringField('Текст поста') }, ['planId', 'text']) },
  { name: 'draft_mark_published', description: 'Зарегистрировать черновик как опубликованный вручную в Telegram @bukleb. Только после ручной публикации; сетевых вызовов не выполняет.', inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика'), expectedPayloadHash: stringField('Ожидаемый payloadHash черновика'), messageId: { type: 'integer', minimum: 1, description: 'ID сообщения в Telegram' }, publishedAt: stringField('ISO-дата ручной публикации') }, ['draftId', 'expectedPayloadHash', 'messageId', 'publishedAt']) },
  { name: 'draft_manual_publish_check', description: 'Preflight ручной публикации: свежий gate по связанному плану и источнику, без публикации и без текста в журнале. Preflight не резервирует слот и действителен только на момент проверки.', inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика'), expectedPayloadHash: stringField('Ожидаемый payloadHash черновика') }, ['draftId', 'expectedPayloadHash']) },
]

export const PUBLISH_TOOL = {
  name: 'publish_draft',
  description: 'Опубликовать черновик. Инструмент выключен по умолчанию; автономная публикация без поштучного одобрения доступна только для Telegram при явном SOCIAL_AUTOPUBLISH_TELEGRAM=true и SOCIAL_PUBLISH_ENABLED=true.',
  inputSchema: objectSchema({ draftId: stringField('Идентификатор черновика') }, ['draftId']),
}

export const listTools = () => {
  const tools = publishToolEnabled() ? [...BASE_TOOLS, PUBLISH_TOOL] : BASE_TOOLS
  return scheduledEditorMode() ? tools.filter((tool) => SCHEDULED_EDITOR_TOOLS.has(tool.name)) : tools
}

export async function callTool(name, args = {}, fetchImpl) {
  if (scheduledEditorMode() && !SCHEDULED_EDITOR_TOOLS.has(name)) {
    throw new SocialError('tool_not_allowed', String(name))
  }
  if (name === 'publish_draft' && !publishToolEnabled()) throw new SocialError('publish_tool_disabled')
  switch (name) {
    case 'social_status': {
      try {
        return { telegram: { ok: true, ...(await telegramBotRights(fetchImpl)), chatId: config().telegramChatId } }
      } catch (error) {
        return { telegram: { ok: false, code: error.code ?? 'error' } }
      }
    }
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
    case 'draft_list':
      return listDrafts().filter(({ platform }) => platform === 'telegram').map(({ id, platform, status, target, createdAt, imageStoredPath, text }) => ({ id, platform, status, target, createdAt, hasImage: Boolean(imageStoredPath), preview: text.slice(0, 80) }))
    case 'draft_show':
      return readDraft(args.draftId)
    case 'draft_update':
      return updateDraft(args.draftId, args.text)
    case 'editor_plan':
      return editorPlan({ fetchImpl })
    case 'draft_create_checked':
      return draftCreateChecked(args.planId, args.text, { fetchImpl })
    case 'draft_mark_published':
      return markDraftPublished(args)
    case 'draft_manual_publish_check':
      return manualPublishCheck(args.draftId, args.expectedPayloadHash, { fetchImpl })
    case 'publish_draft': {
      const draft = readDraft(args.draftId)
      if (draft.platform !== 'telegram') throw new SocialError('platform_not_allowed')
      return publishDraft(args.draftId, fetchImpl)
    }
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