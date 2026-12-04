import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { publishTelegramOnce } from './publish-telegram.mjs'

const runId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const postId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const chatId = -1001234567890
const scheduledAt = '2026-12-10T10:00:00Z'

function canonicalize(value) {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalize(value[key])).join(',') + '}'
}

function sha(value) {
  return createHash('sha256').update(value).digest('hex')
}

function makePayload(overrides = {}) {
  return {
    platform: 'telegram',
    addressee: { chat_id: chatId, chat_username: '@bukleb' },
    scheduled_at: scheduledAt,
    body: 'Книги для долгих зимних вечеров',
    image: null,
    attachments: [],
    options: { link_preview: false, disable_notification: false },
    ...overrides,
  }
}

function makeRow(payload = makePayload(), overrides = {}) {
  const canonical = canonicalize(payload)
  return {
    id: postId,
    run_id: runId,
    status: 'claimed',
    platform: 'telegram',
    scheduled_at: payload.scheduled_at,
    payload_canonical: canonical,
    payload_hash: sha(canonical),
    ...overrides,
  }
}

function makeClient(options = {}) {
  const calls = []
  const defaultRow = makeRow()
  const client = {
    rpc: async (name, args) => {
      calls.push({ name, args })
      if (options.rpcErrors?.[name]) {
        return { data: null, error: { code: 'XX000' } }
      }
      if (name === 'smm_recover_expired_leases') return { data: 0, error: null }
      if (name === 'smm_claim_post') return { data: options.claimed ?? [defaultRow], error: null }
      if (name === 'smm_start_sending') return { data: options.startSending ?? true, error: null }
      if (name === 'smm_release_claim') return { data: true, error: null }
      if (name === 'smm_finish_published') return { data: true, error: null }
      if (name === 'smm_finish_failed') return { data: true, error: null }
      if (name === 'smm_mark_unknown') return { data: true, error: null }
      throw new Error('Unexpected mocked RPC')
    },
    storage: {
      from: bucket => ({
        download: async path => {
          calls.push({ name: 'storage.download', args: { bucket, path } })
          if (options.storageError) return { data: null, error: { code: 'storage_error' } }
          return { data: options.mediaBlob, error: null }
        },
      }),
    },
  }
  return { client, calls }
}

function config(overrides = {}) {
  return {
    SMM_TELEGRAM_PUBLISH_ENABLED: 'true',
    SUPABASE_URL: 'https://test.supabase.co',
    SUPABASE_SMM_RUNNER_SECRET_KEY: 'sb_secret_test-only',
    TELEGRAM_BOT_TOKEN: '123456:test-token',
    SMM_TELEGRAM_CHAT_ID: String(chatId),
    ...overrides,
  }
}

function successResponse() {
  return new Response(JSON.stringify({
    ok: true,
    result: {
      message_id: 555,
      chat: { id: chatId },
      date: 1796896800,
    },
  }), { status: 200 })
}

function deps(options = {}) {
  const fake = makeClient(options)
  const sent = []
  return {
    ...fake,
    sent,
    dependencies: {
      env: config(options.env),
      runId,
      now: () => new Date('2026-12-10T10:01:00Z'),
      createSupabaseClient: () => fake.client,
      fetchImpl: async (url, init) => {
        sent.push({ url: String(url), init })
        if (options.fetchError) throw options.fetchError
        return options.fetchResponse || successResponse()
      },
    },
  }
}

test('disabled switch performs no Supabase or Telegram calls', async () => {
  let created = false
  const result = await publishTelegramOnce({
    env: config({ SMM_TELEGRAM_PUBLISH_ENABLED: 'false' }),
    createSupabaseClient: () => {
      created = true
      throw new Error('must not initialize')
    },
  })
  assert.deepEqual(result, { status: 'disabled' })
  assert.equal(created, false)
})

test('missing runner secret fails closed before client creation', async () => {
  let created = false
  const result = await publishTelegramOnce({
    env: config({ SUPABASE_SMM_RUNNER_SECRET_KEY: '' }),
    createSupabaseClient: () => {
      created = true
      throw new Error('must not initialize')
    },
  })
  assert.equal(result.status, 'configuration_error')
  assert.equal(created, false)
})

test('empty queue is idle and does not call Telegram', async () => {
  const fixture = deps({ claimed: [] })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.deepEqual(result, { status: 'idle' })
  assert.equal(fixture.sent.length, 0)
})

test('approved due text post is sent once and finalized', async () => {
  const fixture = deps()
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'published')
  assert.equal(fixture.sent.length, 1)
  assert.equal(fixture.sent[0].url.endsWith('/sendMessage'), true)
  const body = JSON.parse(fixture.sent[0].init.body)
  assert.equal(body.chat_id, chatId)
  assert.equal(body.text, 'Книги для долгих зимних вечеров')
  assert.deepEqual(body.link_preview_options, { is_disabled: true })
  assert.equal(body.parse_mode, undefined)
  assert.equal(fixture.calls.some(call => call.name === 'smm_finish_published'), true)
  assert.equal(fixture.calls.some(call => call.name === 'smm_mark_unknown'), false)
})

test('future post is released to approved and never sent', async () => {
  const future = makePayload({ scheduled_at: '2026-12-10T12:00:00Z' })
  const fixture = deps({ claimed: [makeRow(future)] })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'deferred')
  assert.equal(fixture.sent.length, 0)
  assert.equal(fixture.calls.some(call => call.name === 'smm_release_claim'), true)
})

test('target mismatch is failed before sending', async () => {
  const wrongTarget = makePayload({ addressee: { chat_id: -1009999999999 } })
  const fixture = deps({ claimed: [makeRow(wrongTarget)] })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'telegram_target_not_allowed')
  assert.equal(fixture.sent.length, 0)
  const failed = fixture.calls.find(call => call.name === 'smm_finish_failed')
  assert.equal(failed.args.p_known_unsent, true)
})

test('image bytes are hashed and uploaded as multipart photo', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  const payload = makePayload({
    image: { path: 'smm/winter.png', sha256: sha(bytes), bytes: bytes.byteLength },
  })
  const mediaBlob = new Blob([bytes], { type: 'image/png' })
  const fixture = deps({ claimed: [makeRow(payload)], mediaBlob })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'published')
  assert.equal(fixture.sent.length, 1)
  assert.equal(fixture.sent[0].url.endsWith('/sendPhoto'), true)
  assert.equal(fixture.sent[0].init.body instanceof FormData, true)
  assert.equal(fixture.sent[0].init.body.get('caption'), payload.body)
  const storageDownload = fixture.calls.find(call => call.name === 'storage.download')
  assert.deepEqual(storageDownload?.args, { bucket: 'smm', path: 'smm/winter.png' })
})

test('media hash mismatch fails before any Telegram call', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  const payload = makePayload({
    image: { path: 'smm/winter.png', sha256: 'a'.repeat(64), bytes: bytes.byteLength },
  })
  const fixture = deps({
    claimed: [makeRow(payload)],
    mediaBlob: new Blob([bytes], { type: 'image/png' }),
  })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'media_hash_mismatch')
  assert.equal(fixture.sent.length, 0)
})

test('unsupported attachments are rejected before sending', async () => {
  const payload = makePayload({ attachments: [{ path: 'smm/file.pdf' }] })
  const fixture = deps({ claimed: [makeRow(payload)] })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'telegram_attachments_not_supported')
  assert.equal(fixture.sent.length, 0)
})

test('Telegram definite 403 rejection is failed and never retried', async () => {
  const fixture = deps({
    fetchResponse: new Response(JSON.stringify({ ok: false, error_code: 403 }), { status: 403 }),
  })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'failed')
  assert.equal(fixture.sent.length, 1)
  assert.equal(fixture.calls.some(call => call.name === 'smm_finish_failed'), true)
})

test('Telegram 5xx or timeout becomes unknown, not failed or retried', async () => {
  const serverError = deps({
    fetchResponse: new Response(JSON.stringify({ ok: false, error_code: 500 }), { status: 500 }),
  })
  const serverResult = await publishTelegramOnce(serverError.dependencies)
  assert.equal(serverResult.status, 'unknown')
  assert.equal(serverError.sent.length, 1)
  assert.equal(serverError.calls.some(call => call.name === 'smm_mark_unknown'), true)

  const timeout = new Error('timeout')
  timeout.name = 'AbortError'
  const timeoutFixture = deps({ fetchError: timeout })
  const timeoutResult = await publishTelegramOnce(timeoutFixture.dependencies)
  assert.equal(timeoutResult.status, 'unknown')
  assert.equal(timeoutFixture.sent.length, 1)
})

test('lost publish receipt is marked unknown instead of resending', async () => {
  const fixture = deps({ rpcErrors: { smm_finish_published: true } })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'unknown')
  assert.equal(result.code, 'receipt_write_failed')
  assert.equal(fixture.sent.length, 1)
  assert.equal(fixture.calls.some(call => call.name === 'smm_mark_unknown'), true)
})

test('claim RPC failure fails closed without Telegram request', async () => {
  const fixture = deps({ rpcErrors: { smm_claim_post: true } })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'database_unavailable')
  assert.equal(fixture.sent.length, 0)
})

test('sending transition failure never calls Telegram', async () => {
  const fixture = deps({ startSending: false })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'not_sent')
  assert.equal(fixture.sent.length, 0)
})


test('database UTC offset serialization is compared by instant, not string spelling', async () => {
  const fixture = deps({
    claimed: [makeRow(makePayload(), { scheduled_at: '2026-12-10T10:00:00+00:00' })],
  })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'published')
  assert.equal(fixture.sent.length, 1)
})

test('HTTP 200 with a definite Telegram 4xx API error is failed, not unknown', async () => {
  const fixture = deps({
    fetchResponse: new Response(JSON.stringify({
      ok: false,
      error_code: 400,
      description: 'Bad Request',
    }), { status: 200 }),
  })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'telegram_rejected_400')
  assert.equal(fixture.sent.length, 1)
  assert.equal(fixture.calls.some(call => call.name === 'smm_finish_failed'), true)
})

test('uncertain sending transition never sends to Telegram', async () => {
  const fixture = deps({ rpcErrors: { smm_start_sending: true } })
  const result = await publishTelegramOnce(fixture.dependencies)
  assert.equal(result.status, 'state_uncertain_before_send')
  assert.equal(fixture.sent.length, 0)
})
