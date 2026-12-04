// Тесты без сети: fetch подменяется заглушкой, реальные API не вызываются.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dir = ''
let mods = {}

async function loadModules() {
  return {
    api: await import('../lib/api.mjs'),
    drafts: await import('../lib/drafts.mjs'),
    journal: await import('../lib/journal.mjs'),
    server: await import('../server.mjs'),
  }
}

function jsonResponse(body, status = 200) {
  return { ok: status < 400, status, json: async () => body }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'social-mcp-'))
  process.env.SOCIAL_STATE_DIR = dir
  process.env.TELEGRAM_BOT_TOKEN = 'test-token'
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890'
  process.env.VK_ACCESS_TOKEN = 'test-vk-token'
  process.env.VK_GROUP_ID = '555'
  delete process.env.SOCIAL_PUBLISH_ENABLED
  mods = await loadModules()
})

afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('канонизация payload', () => {
  it('порядок ключей не влияет на хеш', () => {
    const a = mods.drafts.payloadHash({ b: 2, a: 'тест', c: [1, 2] })
    const b = mods.drafts.payloadHash({ c: [1, 2], a: 'тест', b: 2 })
    assert.equal(a, b)
  })
  it('кириллица даёт стабильный хеш', () => {
    assert.equal(mods.drafts.payloadHash({ text: 'Книги для долгих вечеров' }), mods.drafts.payloadHash({ text: 'Книги для долгих вечеров' }))
  })
  it('дробные числа запрещены', () => {
    assert.throws(() => mods.drafts.canonical({ n: 1.5 }), /canonical_number_forbidden/)
  })
})

describe('создание черновика', () => {
  it('создаёт черновик с адресатом канала', () => {
    const draft = mods.drafts.createDraft({ platform: 'telegram', text: 'Первый пост' })
    assert.equal(draft.status, 'draft')
    assert.equal(draft.target, '-1001234567890')
  })
  it('отклоняет вложения', () => {
    assert.throws(() => mods.drafts.createDraft({ platform: 'vk', text: 'x', attachments: [{ url: 'y' }] }), /attachments_not_supported_yet/)
  })
  it('отклоняет неизвестную площадку и пустой текст', () => {
    assert.throws(() => mods.drafts.createDraft({ platform: 'facebook', text: 'x' }), /platform_not_allowed/)
    assert.throws(() => mods.drafts.createDraft({ platform: 'vk', text: '   ' }), /text_required/)
  })
})

describe('гейт публикации', () => {
  it('без одобрения владельца публикация невозможна', async () => {
    const draft = mods.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    await assert.rejects(() => mods.drafts.publishDraft(draft.id, async () => jsonResponse({ ok: true })), /publish_requires_owner_approval/)
  })
  it('при выключенном флаге публикация невозможна даже с одобрением', async () => {
    const draft = mods.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    mods.drafts.approveDraft(draft.id, 'owner')
    await assert.rejects(() => mods.drafts.publishDraft(draft.id, async () => jsonResponse({ ok: true })), /publish_disabled/)
  })
  it('изменение текста после одобрения ломает публикацию', async () => {
    const draft = mods.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    mods.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    const { writeFileSync } = await import('node:fs')
    const path = join(dir, 'drafts', draft.id + '.json')
    const raw = JSON.parse((await import('node:fs')).readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...raw, text: 'Другой текст', payloadHash: mods.drafts.payloadHash({ ...raw, text: 'Другой текст' }) }))
    await assert.rejects(() => mods.drafts.publishDraft(draft.id, async () => jsonResponse({ ok: true })), /approval_hash_mismatch/)
  })
})

describe('ограничение адресата', () => {
  it('Telegram: чужой чат запрещён', () => {
    assert.throws(() => mods.api.assertTelegramTarget('-100999'), /telegram_target_forbidden/)
  })
  it('VK: личная страница запрещена', () => {
    assert.throws(() => mods.api.assertVkTarget('12345'), /vk_target_forbidden/)
    assert.doesNotThrow(() => mods.api.assertVkTarget('-555'))
  })
})

describe('результаты и журнал', () => {
  it('ошибка API помечается failed и не пишет published', async () => {
    const draft = mods.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    mods.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    await assert.rejects(() => mods.drafts.publishDraft(draft.id, async () => jsonResponse({ ok: false, description: 'bad' }, 400)))
    const entries = mods.journal.tail(50)
    assert.ok(entries.some((e) => e.outcome === 'failed'))
    assert.ok(!entries.some((e) => e.outcome === 'published'))
  })
  it('сетевой сбой помечается unknown без повтора', async () => {
    const draft = mods.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    mods.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    await assert.rejects(() => mods.drafts.publishDraft(draft.id, async () => { throw new Error('socket hang up') }))
    const entries = mods.journal.tail(50)
    assert.ok(entries.some((e) => e.outcome === 'unknown'))
    assert.equal(entries.filter((e) => e.op === 'publish_result').length, 1)
  })
  it('токены не попадают в журнал', () => {
    mods.journal.append({ op: 'test', token: 'super-secret', nested: { access_token: 'x' } })
    const last = mods.journal.tail(1)[0]
    assert.equal(last.token, '[redacted]')
    assert.equal(last.nested.access_token, '[redacted]')
  })
})

describe('MCP-протокол', () => {
  it('tools/list отдаёт список без универсального вызова URL', async () => {
    const names = mods.server.TOOLS.map((t) => t.name)
    assert.ok(names.includes('draft_create'))
    assert.ok(names.includes('publish_draft'))
    assert.ok(!names.some((n) => /request|fetch|url|raw/i.test(n)))
  })
  it('неизвестный инструмент отклоняется', async () => {
    await assert.rejects(() => mods.server.callTool('http_request', {}, async () => jsonResponse({})), /tool_not_found/)
  })
  it('схемы инструментов запрещают лишние поля', () => {
    for (const tool of mods.server.TOOLS) {
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name)
    }
  })
})