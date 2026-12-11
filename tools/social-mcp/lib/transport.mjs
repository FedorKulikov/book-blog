// Транспорт Telegram: запросы уходят только через настроенный SOCKS5-прокси.
//
// Зачем: в этом окружении api.telegram.org доступен только через локальный
// SOCKS5-прокси, а незаметный переход на прямое соединение приводил к тому, что
// запрос молча не доходил и наружу отдавался неинформативный код `error`.
// Поэтому фолбэка на прямое соединение нет:
//   * SOCIAL_SOCKS_PROXY задан → все запросы идут через него; если прокси
//     недоступен, наружу уходит SocialError('telegram_proxy_unreachable'),
//     повторного запроса в обход прокси не делается;
//   * SOCIAL_SOCKS_PROXY не задан → SocialError('telegram_proxy_not_configured'),
//     то есть без прокси транспорт тоже не работает молча. Прямое соединение
//     включается только явно: SOCIAL_ALLOW_DIRECT=true.
//
// Реализация та же, что в рабочей копии wsmm-mkt: Socks5ProxyAgent из undici
// (undici принимает только схемы socks5:// и socks://).
import { Socks5ProxyAgent, fetch as undiciFetch } from 'undici'
import { SocialError } from './errors.mjs'

export const PROXY_ENV = 'SOCIAL_SOCKS_PROXY'
export const ALLOW_DIRECT_ENV = 'SOCIAL_ALLOW_DIRECT'

const SOCKS_PROTOCOLS = new Set(['socks5:', 'socks:'])

export function proxySettings(env = process.env) {
  return {
    proxyUrl: String(env[PROXY_ENV] ?? '').trim(),
    allowDirect: String(env[ALLOW_DIRECT_ENV] ?? '').trim().toLowerCase() === 'true',
  }
}

// Проверка адреса до создания диспетчера: схема и порт обязательны.
export function assertSocks5Url(proxyUrl) {
  let parsed
  try {
    parsed = new URL(proxyUrl)
  } catch {
    throw new SocialError('telegram_proxy_url_invalid')
  }
  if (!SOCKS_PROTOCOLS.has(parsed.protocol)) throw new SocialError('telegram_proxy_scheme_unsupported', parsed.protocol)
  if (!parsed.hostname || !parsed.port) throw new SocialError('telegram_proxy_url_invalid')
  return parsed
}

// В detail попадают только код/имя ошибки: ни URL запроса, ни токен сюда не
// попадают, поэтому сообщение безопасно отдавать в ответе MCP.
const errorDetail = (error) => error?.cause?.code ?? error?.code ?? error?.name ?? 'unknown'

// fetch и createAgent инъектируются, чтобы транспорт проверялся офлайн.
export function createTelegramFetch(options = {}) {
  const { proxyUrl, allowDirect } = proxySettings(options.env ?? process.env)

  if (!proxyUrl) {
    if (!allowDirect) throw new SocialError('telegram_proxy_not_configured')
    const directFetch = options.fetch ?? globalThis.fetch
    if (typeof directFetch !== 'function') throw new SocialError('telegram_transport_unavailable')
    return (target, init) => directFetch(target, init)
  }

  assertSocks5Url(proxyUrl)
  const doFetch = options.fetch ?? undiciFetch
  const createAgent = options.createAgent ?? ((url) => new Socks5ProxyAgent(url))

  let dispatcher
  try {
    dispatcher = createAgent(proxyUrl)
  } catch (error) {
    throw new SocialError('telegram_proxy_unreachable', errorDetail(error))
  }

  const impl = async (target, init) => {
    try {
      return await doFetch(target, { ...init, dispatcher })
    } catch (error) {
      if (error?.name === 'AbortError') throw new SocialError('telegram_request_timeout')
      // Прокси настроен, но запрос через него не прошёл: ошибка уходит наружу.
      // Повтора без прокси здесь нет и быть не должно.
      throw new SocialError('telegram_proxy_unreachable', errorDetail(error))
    }
  }
  // Свойство нужно только чтобы закрыть старый диспетчер при перенастройке.
  impl.dispatcher = dispatcher
  return impl
}

let cached = null

// Значение окружения перечитывается при каждом обращении: если прокси
// перенастроили, транспорт пересобирается, а не живёт со старым диспетчером.
export function telegramFetch(target, init) {
  const key = JSON.stringify(proxySettings())
  if (!cached || cached.key !== key) {
    const stale = cached?.impl?.dispatcher
    cached = { key, impl: createTelegramFetch() }
    if (stale && typeof stale.close === 'function') stale.close().catch(() => {})
  }
  return cached.impl(target, init)
}
