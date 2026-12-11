// Офлайн-тесты транспорта Telegram: реальная сеть не используется.
//
// Главное проверяемое свойство: при настроенном прокси прямого соединения не
// происходит даже тогда, когда прокси недоступен.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  ALLOW_DIRECT_ENV, PROXY_ENV, assertSocks5Url, createTelegramFetch, telegramFetch,
} from '../lib/transport.mjs'
import { SocialError, telegram } from '../lib/api.mjs'

const PROXY = 'socks5://127.0.0.1:10808'
const TG_URL = 'https://api.telegram.org/bottest-token/getMe'

const jsonResponse = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
const codeOf = (error) => (error instanceof SocialError ? error.code : `not-social-error:${error?.message}`)

// Подмена глобального fetch: если транспорт всё-таки пойдёт напрямую, счётчик
// это покажет. Ни одного реального запроса при этом не отправляется.
async function withGlobalFetchSpy(run) {
  const original = globalThis.fetch
  const calls = { count: 0 }
  globalThis.fetch = async () => {
    calls.count += 1
    throw new Error('unexpected direct fetch')
  }
  try {
    return { value: await run(), calls }
  } finally {
    globalThis.fetch = original
  }
}

describe('10. Транспорт Telegram: только через SOCKS5-прокси', () => {
  it('при заданном прокси запрос уходит через SOCKS5-диспетчер', async () => {
    const seen = []
    const agents = []
    const dispatcher = { id: 'socks5' }
    const fetchFn = createTelegramFetch({
      env: { [PROXY_ENV]: PROXY },
      createAgent: (url) => { agents.push(url); return dispatcher },
      fetch: async (url, init) => { seen.push({ url: String(url), init }); return jsonResponse({ ok: true, result: { id: 42 } }) },
    })

    const response = await fetchFn(TG_URL, { method: 'POST' })

    assert.equal(response.status, 200)
    assert.deepEqual(agents, [PROXY])
    assert.equal(seen.length, 1)
    assert.equal(seen[0].init.dispatcher, dispatcher)
  })

  it('недоступный прокси: одна попытка, ошибка наружу, прямого соединения нет', async () => {
    let attempts = 0
    const fetchFn = createTelegramFetch({
      env: { [PROXY_ENV]: PROXY },
      createAgent: () => ({ id: 'socks5' }),
      fetch: async () => {
        attempts += 1
        const error = new TypeError('fetch failed')
        error.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:10808'), { code: 'ECONNREFUSED' })
        throw error
      },
    })

    const spy = await withGlobalFetchSpy(async () => {
      await assert.rejects(
        () => fetchFn(TG_URL, {}),
        (error) => codeOf(error) === 'telegram_proxy_unreachable' && error.detail === 'ECONNREFUSED',
      )
      return true
    })

    assert.equal(attempts, 1, 'повтор запроса не делается')
    assert.equal(spy.calls.count, 0, 'прямой fetch не вызывается')
  })

  it('без SOCIAL_SOCKS_PROXY транспорт падает, а не идёт напрямую', async () => {
    const spy = await withGlobalFetchSpy(async () => {
      assert.throws(() => createTelegramFetch({ env: {} }), (error) => codeOf(error) === 'telegram_proxy_not_configured')
      return true
    })

    assert.equal(spy.calls.count, 0, 'прямой fetch не вызывается')
  })

  it('прямое соединение включается только явным SOCIAL_ALLOW_DIRECT=true', async () => {
    const seen = []
    const fetchFn = createTelegramFetch({
      env: { [ALLOW_DIRECT_ENV]: 'true' },
      fetch: async (url, init) => { seen.push({ url: String(url), init }); return jsonResponse({ ok: true, result: {} }) },
    })

    await fetchFn(TG_URL, {})

    assert.equal(seen.length, 1)
    assert.equal(seen[0].init.dispatcher, undefined)
  })

  it('неподдерживаемая схема и битый URL отклоняются до запроса', () => {
    assert.throws(() => createTelegramFetch({ env: { [PROXY_ENV]: 'http://127.0.0.1:10808' } }), (error) => codeOf(error) === 'telegram_proxy_scheme_unsupported')
    assert.throws(() => createTelegramFetch({ env: { [PROXY_ENV]: 'socks5://' } }), (error) => codeOf(error) === 'telegram_proxy_url_invalid')
    assert.throws(() => createTelegramFetch({ env: { [PROXY_ENV]: 'не url' } }), (error) => codeOf(error) === 'telegram_proxy_url_invalid')
  })

  it('socks5h отвергается: undici его не поддерживает', () => {
    assert.throws(() => assertSocks5Url('socks5h://127.0.0.1:10808'), (error) => codeOf(error) === 'telegram_proxy_scheme_unsupported')
  })

  it('таймаут через прокси отличается от недоступности прокси', async () => {
    const fetchFn = createTelegramFetch({
      env: { [PROXY_ENV]: PROXY },
      createAgent: () => ({ id: 'socks5' }),
      fetch: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error },
    })

    await assert.rejects(() => fetchFn(TG_URL, {}), (error) => codeOf(error) === 'telegram_request_timeout')
  })

  it('дефолтный telegramFetch без прокси не делает сетевой запрос', async () => {
    const saved = { proxy: process.env[PROXY_ENV], direct: process.env[ALLOW_DIRECT_ENV] }
    delete process.env[PROXY_ENV]
    delete process.env[ALLOW_DIRECT_ENV]
    try {
      const spy = await withGlobalFetchSpy(async () => {
        assert.throws(() => telegramFetch(TG_URL, {}), (error) => codeOf(error) === 'telegram_proxy_not_configured')
        return true
      })
      assert.equal(spy.calls.count, 0)
    } finally {
      if (saved.proxy === undefined) delete process.env[PROXY_ENV]
      else process.env[PROXY_ENV] = saved.proxy
      if (saved.direct === undefined) delete process.env[ALLOW_DIRECT_ENV]
      else process.env[ALLOW_DIRECT_ENV] = saved.direct
    }
  })

  it('api.telegram использует инъектированный fetch и не строит транспорт', async () => {
    const savedToken = process.env.TELEGRAM_BOT_TOKEN
    process.env.TELEGRAM_BOT_TOKEN = 'test-token'
    try {
      const seen = []
      const result = await telegram('getMe', {}, async (url, init) => {
        seen.push({ url: String(url), init })
        return jsonResponse({ ok: true, result: { id: 42 } })
      })

      assert.equal(result.id, 42)
      assert.equal(seen.length, 1)
      assert.ok(seen[0].url.startsWith('https://api.telegram.org/bot'))
      assert.equal(seen[0].init.dispatcher, undefined)
    } finally {
      if (savedToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN
      else process.env.TELEGRAM_BOT_TOKEN = savedToken
    }
  })

  it('бандл DSH передаёт SOCIAL_SOCKS_PROXY (регрессия инцидента)', () => {
    const patch = readFileSync(new URL('../dsh-bundle/cordis.patch.yml', import.meta.url), 'utf8')
    assert.ok(patch.includes(PROXY_ENV), `нет переменной ${PROXY_ENV}`)
  })
})
