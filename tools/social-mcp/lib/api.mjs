// Клиенты официальных API: только методы из белого списка, только настроенный адресат.
// Токен берётся из окружения процесса MCP-сервера и никогда не пишется в журнал.
export const TELEGRAM_METHODS = new Set([
  'getMe', 'getChat', 'getChatMemberCount',
  'sendMessage', 'sendPhoto', 'editMessageText', 'deleteMessage',
  'pinChatMessage', 'unpinChatMessage', 'getUpdates',
])

export const VK_METHODS = new Set([
  'groups.getById', 'wall.get', 'wall.post', 'wall.edit', 'wall.delete',
  'photos.getWallUploadServer', 'photos.saveWallPhoto', 'wall.getComments',
  'stats.get', 'partnerStats',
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
    publishEnabled: process.env.SOCIAL_PUBLISH_ENABLED === 'true',
  }
}

async function withTimeout(fetchImpl, url, init, ms = 15000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// Telegram: адресатом может быть только собственный канал проекта.
export function assertTelegramTarget(chatId) {
  const { telegramChatId } = config()
  if (!telegramChatId) throw new SocialError('telegram_channel_not_configured')
  if (String(chatId) !== String(telegramChatId)) throw new SocialError('telegram_target_forbidden')
}

export async function telegram(method, params = {}, fetchImpl) {
  if (!TELEGRAM_METHODS.has(method)) throw new SocialError('telegram_method_not_allowed', method)
  const { telegramToken } = config()
  if (!telegramToken) throw new SocialError('telegram_token_missing')
  const doFetch = fetchImpl || fetch
  const url = `https://api.telegram.org/bot${telegramToken}/${method}`
  const response = await withTimeout(doFetch, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok !== true) {
    throw new SocialError('telegram_api_error', {
      status: response.status,
      description: payload?.description ?? null,
    })
  }
  return payload.result
}

// VK: адресатом может быть только настроенное сообщество, не личная страница.
export function assertVkTarget(ownerId) {
  const { vkGroupId } = config()
  if (!vkGroupId) throw new SocialError('vk_group_not_configured')
  if (String(ownerId) !== `-${vkGroupId}`) throw new SocialError('vk_target_forbidden')
}

export async function vk(method, params = {}, fetchImpl) {
  if (!VK_METHODS.has(method)) throw new SocialError('vk_method_not_allowed', method)
  const { vkToken, vkGroupId } = config()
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

export async function platformStatus(fetchImpl) {
  const result = { telegram: null, vk: null }
  const { telegramChatId, vkGroupId } = config()
  try {
    const me = await telegram('getMe', {}, fetchImpl)
    const chat = telegramChatId ? await telegram('getChat', { chat_id: telegramChatId }, fetchImpl) : null
    result.telegram = { ok: true, bot: me?.username ?? null, chat: chat?.title ?? null, chatId: telegramChatId || null }
  } catch (error) {
    result.telegram = { ok: false, code: error.code ?? 'error' }
  }
  try {
    const groups = await vk('groups.getById', vkGroupId ? { group_id: vkGroupId } : {}, fetchImpl)
    const first = Array.isArray(groups) ? groups[0] : groups?.[0]
    result.vk = { ok: true, group: first?.name ?? null, groupId: vkGroupId || null }
  } catch (error) {
    result.vk = { ok: false, code: error.code ?? 'error' }
  }
  return result
}