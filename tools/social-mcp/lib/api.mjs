// Клиенты официальных API: только методы из белого списка, только настроенный адресат.
// Сверено с dev.vk.ru 4 декабря 2026:
//  - groups.getById принимает group_ids и с версии 5.139 возвращает response.groups;
//  - wall.get документирован для пользовательского и сервисного ключа (ключ сообщества
//    в списке нет), поэтому чтение стены и публикация требуют пользовательского ключа;
//  - статистика — это семейство partnerStats.*, а не метод partnerStats.
// Токены берутся из окружения процесса MCP-сервера и никогда не пишутся в журнал.
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

export const TG_METHODS = new Set([
  'getMe', 'getChat', 'getChatMember', 'getChatMemberCount',
  'sendMessage', 'sendPhoto', 'editMessageText', 'deleteMessage',
  'pinChatMessage', 'unpinChatMessage', 'getUpdates',
])

export const VK_METHODS = new Set([
  'groups.getById',
  'wall.get', 'wall.getComments', 'wall.post', 'wall.edit', 'wall.delete',
  'photos.getWallUploadServer', 'photos.saveWallPhoto',
  'stats.get',
  'partnerStats.getGeneralStatsByPeriod', 'partnerStats.getGeneralStatsTotal',
])

export class SocialError extends Error {
  constructor(code, detail) {
    super(code)
    this.code = code
    this.detail = detail ?? null
  }
}

export function config() {
  return {
    telegramToken: process.env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: process.env.TELEGRAM_CHANNEL_ID || '',
    vkToken: process.env.VK_ACCESS_TOKEN || '',
    vkGroupId: process.env.VK_GROUP_ID || '',
    vkGroupDomain: process.env.VK_GROUP_DOMAIN || '',
  }
}

async function withTimeout(fetchImpl, url, init, ms = 20000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// ---------- Telegram ----------

export function assertTelegramTarget(chatId) {
  const { telegramChatId } = config()
  if (!telegramChatId) throw new SocialError('telegram_channel_not_configured')
  if (String(chatId) !== String(telegramChatId)) throw new SocialError('telegram_target_forbidden')
}

export async function telegram(method, params = {}, fetchImpl) {
  if (!TG_METHODS.has(method)) throw new SocialError('telegram_method_not_allowed', method)
  const { telegramToken } = config()
  if (!telegramToken) throw new SocialError('telegram_token_missing')
  const doFetch = fetchImpl || fetch
  const response = await withTimeout(doFetch, `https://api.telegram.org/bot${telegramToken}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok !== true) {
    throw new SocialError('telegram_api_error', { status: response.status, description: payload?.description ?? null })
  }
  return payload.result
}

// Вложение: Telegram принимает file_id, http(s)-ссылку или загрузку multipart.
export function telegramPhotoField(imagePath, chatId) {
  const value = String(imagePath || '').trim()
  if (!value) return null
  if (/^https?:\/\//i.test(value)) return { kind: 'url', value }
  if (/^[\w-]{20,}$/.test(value) && !value.includes('/') && !value.includes('.')) return { kind: 'file_id', value }
  return { kind: 'upload', path: value, chatId }
}

export async function telegramSendPhoto(chatId, imagePath, caption, fetchImpl) {
  const field = telegramPhotoField(imagePath, chatId)
  if (!field) throw new SocialError('telegram_photo_required')
  if (field.kind === 'url' || field.kind === 'file_id') {
    return telegram('sendPhoto', { chat_id: chatId, photo: field.value, caption }, fetchImpl)
  }
  const { telegramToken } = config()
  if (!telegramToken) throw new SocialError('telegram_token_missing')
  let bytes
  try { bytes = readFileSync(field.path) } catch { throw new SocialError('telegram_photo_unreadable', field.path) }
  const form = new FormData()
  form.append('chat_id', String(chatId))
  if (caption) form.append('caption', String(caption))
  form.append('photo', new Blob([bytes]), basename(field.path))
  const doFetch = fetchImpl || fetch
  const response = await withTimeout(doFetch, `https://api.telegram.org/bot${telegramToken}/sendPhoto`, { method: 'POST', body: form })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok !== true) {
    throw new SocialError('telegram_api_error', { status: response.status, description: payload?.description ?? null })
  }
  return payload.result
}

// Проверка права публикации у собственного бота: getMe → getChatMember.
export async function telegramBotRights(fetchImpl) {
  const { telegramChatId } = config()
  if (!telegramChatId) throw new SocialError('telegram_channel_not_configured')
  const me = await telegram('getMe', {}, fetchImpl)
  const member = await telegram('getChatMember', { chat_id: telegramChatId, user_id: me.id }, fetchImpl)
  return {
    botId: me.id,
    botUsername: me.username ?? null,
    status: member?.status ?? null,
    canPostMessages: member?.can_post_messages === true,
  }
}

export async function assertTelegramCanPost(fetchImpl) {
  const rights = await telegramBotRights(fetchImpl)
  if (!rights.canPostMessages) throw new SocialError('telegram_post_right_missing', rights.status)
  return rights
}

// ---------- VK ----------

export function assertVkTarget(ownerId) {
  const { vkGroupId } = config()
  if (!vkGroupId) throw new SocialError('vk_group_not_configured')
  if (String(ownerId) !== `-${vkGroupId}`) throw new SocialError('vk_target_forbidden')
  if (String(ownerId).startsWith('-') === false) throw new SocialError('vk_personal_wall_forbidden')
}

export async function vk(method, params = {}, fetchImpl) {
  if (!VK_METHODS.has(method)) throw new SocialError('vk_method_not_allowed', method)
  const { vkToken } = config()
  if (!vkToken) throw new SocialError('vk_token_missing')
  const doFetch = fetchImpl || fetch
  const body = new URLSearchParams({ ...params, access_token: vkToken, v: '5.199' })
  const response = await withTimeout(doFetch, `https://api.vk.com/method/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.error) {
    throw new SocialError('vk_api_error', {
      status: response.status,
      error_code: payload?.error?.error_code ?? null,
      error_msg: payload?.error?.error_msg ?? null,
    })
  }
  return payload.response
}

// groups.getById: group_ids и разбор response.groups (формат с 5.139).
export async function vkGroupInfo(fetchImpl) {
  const { vkGroupId } = config()
  if (!vkGroupId) throw new SocialError('vk_group_not_configured')
  const response = await vk('groups.getById', { group_ids: vkGroupId, fields: 'members_count,description,site' }, fetchImpl)
  const group = Array.isArray(response) ? response[0] : response?.groups?.[0]
  if (!group) throw new SocialError('vk_group_not_found')
  return { id: group.id, name: group.name ?? null, type: group.type ?? null, members: group.members_count ?? null, site: group.site ?? null }
}

// wall.get: только стена сообщества. domain предпочтителен, owner_id — запасной путь,
// но только отрицательный: положительный означал бы личную страницу.
export function vkWallParams(extra = {}) {
  const { vkGroupId, vkGroupDomain } = config()
  if (!vkGroupId) throw new SocialError('vk_group_not_configured')
  const base = vkGroupDomain ? { domain: vkGroupDomain } : { owner_id: `-${vkGroupId}` }
  return { ...base, filter: 'owner', ...extra }
}

export async function vkListPosts(count = 10, fetchImpl) {
  const response = await vk('wall.get', vkWallParams({ count }), fetchImpl)
  return { count: response?.count ?? 0, items: response?.items ?? [] }
}

// Полный сценарий загрузки изображения: upload server → файл → saveWallPhoto.
export async function vkUploadWallPhoto(imagePath, fetchImpl) {
  const { vkGroupId } = config()
  if (!vkGroupId) throw new SocialError('vk_group_not_configured')
  let bytes
  try { bytes = readFileSync(String(imagePath)) } catch { throw new SocialError('vk_photo_unreadable', String(imagePath)) }
  const server = await vk('photos.getWallUploadServer', { group_id: vkGroupId }, fetchImpl)
  const uploadUrl = server?.upload_url
  if (!uploadUrl) throw new SocialError('vk_upload_server_missing')
  const form = new FormData()
  form.append('photo', new Blob([bytes]), basename(String(imagePath)))
  const doFetch = fetchImpl || fetch
  const uploaded = await withTimeout(doFetch, uploadUrl, { method: 'POST', body: form })
  const uploadPayload = await uploaded.json().catch(() => null)
  if (!uploaded.ok || !uploadPayload?.photo) throw new SocialError('vk_upload_failed', { status: uploaded.status })
  const saved = await vk('photos.saveWallPhoto', {
    group_id: vkGroupId,
    server: uploadPayload.server,
    photo: uploadPayload.photo,
    hash: uploadPayload.hash,
  }, fetchImpl)
  const photo = Array.isArray(saved) ? saved[0] : saved?.[0]
  if (!photo?.id || !photo?.owner_id) throw new SocialError('vk_save_photo_failed')
  return `photo${photo.owner_id}_${photo.id}`
}

export function vkStatsParams(extra = {}) {
  const { vkGroupId } = config()
  if (!vkGroupId) throw new SocialError('vk_group_not_configured')
  return { group_id: vkGroupId, ...extra }
}

export async function platformStatus(fetchImpl) {
  const result = { telegram: null, vk: null }
  try {
    const rights = await telegramBotRights(fetchImpl)
    result.telegram = { ok: true, ...rights, chatId: config().telegramChatId }
  } catch (error) {
    result.telegram = { ok: false, code: error.code ?? 'error' }
  }
  try {
    result.vk = { ok: true, ...(await vkGroupInfo(fetchImpl)) }
  } catch (error) {
    result.vk = { ok: false, code: error.code ?? 'error' }
  }
  return result
}