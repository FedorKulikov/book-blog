// Тесты без сети: fetch подменяется заглушкой, реальные API не вызываются.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dir = ''
let m = {}
let imagePath = ''

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })

function makeRouter(overrides = {}) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, init })
    if (overrides[u]) return overrides[u]({ url: u, init, calls })
    if (u.includes('/getMe')) return json({ ok: true, result: { id: 42, username: 'bukleb_bot' } })
    if (u.includes('/getChatMember')) return json({ ok: true, result: { status: 'administrator', can_post_messages: true } })
    if (u.includes('/getChatMemberCount')) return json({ ok: true, result: 12 })
    if (u.includes('/getChat')) return json({ ok: true, result: { title: 'Хлеба и букв', type: 'channel' } })
    if (u.includes('/sendMessage')) return json({ ok: true, result: { message_id: 777 } })
    if (u.includes('/sendPhoto')) return json({ ok: true, result: { message_id: 778 } })
    if (u.includes('photos.getWallUploadServer')) return json({ response: { upload_url: 'https://pu.vk.com/upload', album_id: -14 } })
    if (u === 'https://pu.vk.com/upload') return json({ photo: '[]', server: 111, hash: 'abc' })
    if (u.includes('photos.saveWallPhoto')) return json({ response: [{ id: 9, owner_id: -555 }] })
    if (u.includes('wall.post')) return json({ response: { post_id: 5 } })
    if (u.includes('api.vk.com')) return json({ response: { count: 1, items: [{ id: 1 }] } })
    return json({ ok: false, description: 'unexpected url' }, 404)
  }
  impl.calls = calls
  return impl
}

const countCalls = (fetchImpl, needle) => fetchImpl.calls.filter((c) => c.url.includes(needle)).length

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'social-mcp-'))
  process.env.SOCIAL_STATE_DIR = dir
  process.env.TELEGRAM_BOT_TOKEN = 'test-token'
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890'
  process.env.VK_ACCESS_TOKEN = 'test-vk-token'
  process.env.VK_GROUP_ID = '555'
  delete process.env.VK_GROUP_DOMAIN
  delete process.env.SOCIAL_PUBLISH_ENABLED
  delete process.env.SOCIAL_ENABLE_PUBLISH_TOOL
  imagePath = join(dir, 'cover.png')
  writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  m = {
    api: await import('../lib/api.mjs'),
    drafts: await import('../lib/drafts.mjs'),
    journal: await import('../lib/journal.mjs'),
    server: await import('../server.mjs'),
  }
})

afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('канонизация и создание черновика', () => {
  it('порядок ключей не влияет на хеш, кириллица стабильна', () => {
    assert.equal(m.drafts.payloadHash({ b: 2, a: 'тест' }), m.drafts.payloadHash({ a: 'тест', b: 2 }))
  })
  it('дробные числа запрещены', () => assert.throws(() => m.drafts.canonical({ n: 1.5 }), /canonical_number_forbidden/))
  it('отклоняет вложения, пустой текст, чужую площадку', () => {
    assert.throws(() => m.drafts.createDraft({ platform: 'vk', text: 'x', attachments: [{ a: 1 }] }), /attachments_not_supported_yet/)
    assert.throws(() => m.drafts.createDraft({ platform: 'vk', text: '  ' }), /text_required/)
    assert.throws(() => m.drafts.createDraft({ platform: 'fb', text: 'x' }), /platform_not_allowed/)
  })
  it('не создаёт черновик с несуществующим изображением', () => {
    assert.throws(() => m.drafts.createDraft({ platform: 'vk', text: 'x', imagePath: join(dir, 'нет.png') }), /image_not_found/)
  })
})

describe('VK API по официальной схеме', () => {
  it('groups.getById использует group_ids и разбирает response.groups', async () => {
    const fetchImpl = makeRouter({ 'https://api.vk.com/method/groups.getById': () => json({ response: { groups: [{ id: 555, name: 'Хлеба и букв — книги и обсуждения', members_count: 12 }] } }) })
    const info = await m.api.vkGroupInfo(fetchImpl)
    assert.equal(info.name, 'Хлеба и букв — книги и обсуждения')
    assert.equal(info.members, 12)
    const body = String(fetchImpl.calls[0].init.body)
    assert.ok(body.includes('group_ids=555'))
  })
  it('wall.get читает только стену сообщества', () => {
    process.env.VK_GROUP_DOMAIN = 'bukleb'
    assert.deepEqual(m.api.vkWallParams({ count: 5 }), { domain: 'bukleb', filter: 'owner', count: 5 })
    delete process.env.VK_GROUP_DOMAIN
    assert.deepEqual(m.api.vkWallParams({ count: 5 }), { owner_id: '-555', filter: 'owner', count: 5 })
  })
  it('личная стена запрещена', () => {
    assert.throws(() => m.api.assertVkTarget('12345'), /vk_target_forbidden/)
    assert.throws(() => m.api.assertVkTarget('555'), /vk_target_forbidden/)
    assert.doesNotThrow(() => m.api.assertVkTarget('-555'))
  })
  it('статистика вызывается как partnerStats.getGeneralStatsByPeriod', async () => {
    const fetchImpl = makeRouter({ 'https://api.vk.com/method/partnerStats.getGeneralStatsByPeriod': () => json({ response: {} }) })
    await m.server.callTool('vk_stats', { dateFrom: '2026-12-01', dateTo: '2026-12-04' }, fetchImpl)
    assert.ok(fetchImpl.calls[0].url.includes('partnerStats.getGeneralStatsByPeriod'))
    assert.ok(m.api.VK_METHODS.has('partnerStats.getGeneralStatsByPeriod'))
  })
})

describe('состояния публикации', () => {
  async function ready(platform = 'telegram', extra = {}) {
    const draft = m.drafts.createDraft({ platform, text: 'Пост', ...extra })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    return draft
  }

  it('перед сетевым вызовом запись уже в sending', async () => {
    const draft = await ready()
    const fetchImpl = makeRouter({
      'https://api.telegram.org/bottest-token/sendMessage': () => {
        const state = JSON.parse(readFileSync(join(dir, 'drafts', draft.id + '.json'), 'utf8'))
        assert.equal(state.status, 'sending')
        return json({ ok: true, result: { message_id: 777 } })
      },
    })
    const result = await m.drafts.publishDraft(draft.id, fetchImpl)
    assert.equal(result.status, 'published')
    assert.equal(result.postUrl, 'https://t.me/c/1234567890/777')
  })

  it('публикация без одобрения невозможна', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    await assert.rejects(() => m.drafts.publishDraft(draft.id, makeRouter()), /publish_requires_owner_approval/)
  })

  it('при выключенном флаге публикация запрещена даже с одобрением', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    m.drafts.approveDraft(draft.id, 'owner')
    await assert.rejects(() => m.drafts.publishDraft(draft.id, makeRouter()), /publish_disabled/)
  })

  it('правка текста после одобрения ломает публикацию', async () => {
    const draft = await ready()
    const path = join(dir, 'drafts', draft.id + '.json')
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...raw, text: 'Другой', payloadHash: m.drafts.payloadHash({ ...raw, text: 'Другой' }) }))
    await assert.rejects(() => m.drafts.publishDraft(draft.id, makeRouter()), /approval_hash_mismatch/)
  })

  it('сетевой сбой даёт unknown, и второй вызов не делает HTTP-запрос', async () => {
    const draft = await ready()
    const failing = async () => { throw new Error('socket hang up') }
    failing.calls = []
    await assert.rejects(() => m.drafts.publishDraft(draft.id, failing))
    const after = m.drafts.readDraft(draft.id)
    assert.equal(after.status, 'unknown')
    const before = m.journal.tail(50).filter((e) => e.op === 'publish_result').length
    await assert.rejects(() => m.drafts.publishDraft(draft.id, failing), /publish_state_forbidden/)
    const now = m.journal.tail(50).filter((e) => e.op === 'publish_result').length
    assert.equal(now, before, 'второй вызов не должен писать новую попытку')
  })

  it('published повторно не публикуется', async () => {
    const draft = await ready()
    await m.drafts.publishDraft(draft.id, makeRouter())
    await assert.rejects(() => m.drafts.publishDraft(draft.id, makeRouter()), /publish_state_forbidden/)
  })

  it('после ошибки API нужна новая отметка владельца', async () => {
    const draft = await ready()
    const failing = makeRouter({ 'https://api.telegram.org/bottest-token/sendMessage': () => json({ ok: false, description: 'chat not found' }, 400) })
    await assert.rejects(() => m.drafts.publishDraft(draft.id, failing))
    assert.equal(m.drafts.readDraft(draft.id).status, 'failed')
    await assert.rejects(() => m.drafts.publishDraft(draft.id, failing), /publish_requires_fresh_approval/)
  })

  it('параллельный вызов отсекается блокировкой', async () => {
    const draft = await ready()
    mkdirSync(join(dir, 'locks', draft.id), { recursive: true })
    await assert.rejects(() => m.drafts.publishDraft(draft.id, makeRouter()), /draft_busy/)
  })

  it('unknown разрешается владельцем: confirmed published / absent', async () => {
    const draft = await ready()
    await assert.rejects(() => m.drafts.publishDraft(draft.id, async () => { throw new Error('timeout') }))
    const resolved = m.drafts.resolveUnknown(draft.id, 'published', { externalId: 777, postUrl: 'https://t.me/c/1/777' })
    assert.equal(resolved.status, 'published')
  })
})

describe('изображения', () => {
  it('Telegram: локальный файл уходит multipart', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'С картинкой', imagePath })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    const fetchImpl = makeRouter()
    await m.drafts.publishDraft(draft.id, fetchImpl)
    const photoCall = fetchImpl.calls.find((c) => c.url.includes('/sendPhoto'))
    assert.ok(photoCall.init.body instanceof FormData)
  })
  it('Telegram: https-ссылка уходит строкой', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Ссылка', imagePath: 'https://example.com/a.jpg' })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    const fetchImpl = makeRouter()
    await m.drafts.publishDraft(draft.id, fetchImpl)
    const photoCall = fetchImpl.calls.find((c) => c.url.includes('/sendPhoto'))
    assert.ok(String(photoCall.init.body).includes('https://example.com/a.jpg'))
  })
  it('VK: полный сценарий upload → save → wall.post с вложением', async () => {
    const draft = m.drafts.createDraft({ platform: 'vk', text: 'С картинкой', imagePath })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    const fetchImpl = makeRouter()
    await m.drafts.publishDraft(draft.id, fetchImpl)
    assert.equal(countCalls(fetchImpl, 'photos.getWallUploadServer'), 1)
    assert.equal(countCalls(fetchImpl, 'pu.vk.com/upload'), 1)
    assert.equal(countCalls(fetchImpl, 'photos.saveWallPhoto'), 1)
    const wallPost = fetchImpl.calls.find((c) => c.url.includes('wall.post'))
    assert.ok(String(wallPost.init.body).includes('attachments=photo-555_9'))
  })
})

describe('права бота и инструменты', () => {
  it('без права публикации отправка не выполняется', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    const fetchImpl = makeRouter({ 'https://api.telegram.org/bottest-token/getChatMember': () => json({ ok: true, result: { status: 'member', can_post_messages: false } }) })
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl), /telegram_post_right_missing/)
    assert.equal(countCalls(fetchImpl, '/sendMessage'), 0)
  })
  it('инструмент публикации выключен по умолчанию', () => {
    const names = m.server.listTools().map((t) => t.name)
    assert.ok(!names.includes('publish_draft'))
    process.env.SOCIAL_ENABLE_PUBLISH_TOOL = 'true'
    assert.ok(m.server.listTools().map((t) => t.name).includes('publish_draft'))
    delete process.env.SOCIAL_ENABLE_PUBLISH_TOOL
  })
  it('вызов выключенного инструмента отклоняется', async () => {
    await assert.rejects(() => m.server.callTool('publish_draft', { draftId: 'x' }, makeRouter()), /publish_tool_disabled/)
  })
  it('нет универсального инструмента запроса и лишних полей в схемах', () => {
    for (const tool of m.server.listTools()) {
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name)
      assert.ok(!/request|fetch|url|raw/i.test(tool.name), tool.name)
    }
  })
})

describe('журнал', () => {
  it('токены не попадают в журнал', () => {
    m.journal.append({ op: 'test', token: 'secret', nested: { access_token: 'x' } })
    const last = m.journal.tail(1)[0]
    assert.equal(last.token, '[redacted]')
    assert.equal(last.nested.access_token, '[redacted]')
  })
  it('успешная публикация оставляет одну запись published', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    await m.drafts.publishDraft(draft.id, makeRouter())
    const published = m.journal.tail(50).filter((e) => e.outcome === 'published')
    assert.equal(published.length, 1)
  })
})