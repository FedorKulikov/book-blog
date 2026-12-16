// Security-регрессия для tools/social-mcp. Сеть не используется: fetch подменяется.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dir = ''
let inbox = ''
let m = {}
let imageSource = ''

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })

function makeRouter(overrides = {}) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, init })
    if (overrides[u]) return overrides[u]({ url: u, init, calls })
    if (u.includes('/getMe')) return json({ ok: true, result: { id: 42, username: 'bukleb_bot' } })
    if (u.includes('/getChatMember')) return json({ ok: true, result: { status: 'administrator', can_post_messages: true } })
    if (u.includes('/sendMessage')) return json({ ok: true, result: { message_id: 777 } })
    if (u.includes('/sendPhoto')) return json({ ok: true, result: { message_id: 778 } })
    if (u.includes('groups.getById')) return json({ response: { groups: [{ id: 555, name: 'Хлеба и букв', screen_name: 'bukleb', type: 'page' }] } })
    if (u.includes('photos.getWallUploadServer')) return json({ response: { upload_url: 'https://pu.vk.com/upload' } })
    if (u === 'https://pu.vk.com/upload') return json({ photo: '[]', server: 111, hash: 'abc' })
    if (u.includes('photos.saveWallPhoto')) return json({ response: [{ id: 9, owner_id: -555 }] })
    if (u.includes('wall.post')) return json({ response: { post_id: 5 } })
    if (u.includes('partnerStats')) return json({ response: {} })
    if (u.includes('api.vk.com')) return json({ response: { count: 0, items: [] } })
    return json({ ok: false, description: 'unexpected' }, 404)
  }
  impl.calls = calls
  return impl
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'social-sec-'))
  inbox = join(dir, 'inbox')
  mkdirSync(inbox, { recursive: true })
  process.env.SOCIAL_STATE_DIR = dir
  process.env.SOCIAL_MEDIA_INBOX = inbox
  process.env.TELEGRAM_BOT_TOKEN = 'test-token'
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890'
  process.env.TELEGRAM_CHANNEL_USERNAME = 'bukleb'
  process.env.VK_ACCESS_TOKEN = 'test-vk-token'
  process.env.VK_GROUP_ID = '555'
  process.env.VK_GROUP_DOMAIN = 'bukleb'
  delete process.env.SOCIAL_PUBLISH_ENABLED
  delete process.env.SOCIAL_ENABLE_PUBLISH_TOOL
  delete process.env.SOCIAL_AUTOPUBLISH_TELEGRAM
  imageSource = join(inbox, 'cover.png')
  writeFileSync(imageSource, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
  m = {
    api: await import('../lib/api.mjs'),
    drafts: await import('../lib/drafts.mjs'),
    ids: await import('../lib/ids.mjs'),
    media: await import('../lib/media.mjs'),
    journal: await import('../lib/journal.mjs'),
    server: await import('../server.mjs'),
  }
})

afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('1. Идентификаторы и path traversal', () => {
  it('отвергает ../, абсолютные пути и мусор до файловой операции', () => {
    for (const bad of ['../secret', '../../etc/passwd', '/etc/passwd', 'C:\\Windows\\win.ini', 'a/b', '..', '', 'not-a-uuid', '00000000-0000-0000-0000-000000000000']) {
      assert.throws(() => m.ids.assertDraftId(bad), /invalid_draft_id/, String(bad))
      assert.throws(() => m.drafts.readDraft(bad), /invalid_draft_id/, String(bad))
      assert.throws(() => m.drafts.approveDraft(bad, 'owner'), /invalid_draft_id/, String(bad))
      assert.throws(() => m.drafts.revokeDraft(bad), /invalid_draft_id/, String(bad))
      assert.throws(() => m.drafts.resolveUnknown(bad, 'published'), /invalid_draft_id/, String(bad))
    }
  })
  it('не читает файл за пределами каталога черновиков', () => {
    const outside = join(dir, 'outside.json')
    writeFileSync(outside, JSON.stringify({ id: 'hacked' }))
    assert.throws(() => m.drafts.readDraft('../outside.json'), /invalid_draft_id/)
  })
  it('валидный UUID принимается', () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'x' })
    assert.equal(m.drafts.readDraft(draft.id).id, draft.id)
  })
})

describe('2. Изображения', () => {
  it('файл вне каталога редакции отклоняется', () => {
    const outside = join(dir, 'evil.png')
    writeFileSync(outside, Buffer.from([1, 2, 3]))
    assert.throws(() => m.drafts.createDraft({ platform: 'vk', text: 'x', imagePath: outside }), /image_outside_media_dir/)
  })
  it('символическая ссылка отклоняется', (t) => {
    const link = join(inbox, 'link.png')
    try { symlinkSync(imageSource, link) } catch { return t.skip('нет прав на symlink') }
    assert.throws(() => m.drafts.createDraft({ platform: 'vk', text: 'x', imagePath: link }), /image_symlink_forbidden/)
  })
  it('запрещённое расширение отклоняется', () => {
    const bad = join(inbox, 'script.sh')
    writeFileSync(bad, 'echo hi')
    assert.throws(() => m.drafts.createDraft({ platform: 'vk', text: 'x', imagePath: bad }), /image_type_not_allowed/)
  })
  it('создание копирует файл и кладёт SHA-256 в payloadHash', () => {
    const draft = m.drafts.createDraft({ platform: 'vk', text: 'x', imagePath: imageSource })
    assert.notEqual(draft.imageStoredPath, imageSource)
    assert.equal(draft.imageSha256, sha256(readFileSync(imageSource)))
    const other = m.drafts.createDraft({ platform: 'vk', text: 'x', imagePath: imageSource })
    assert.equal(draft.payloadHash, other.payloadHash)
    writeFileSync(join(inbox, 'cover2.png'), Buffer.from([9, 9, 9, 9]))
    const third = m.drafts.createDraft({ platform: 'vk', text: 'x', imagePath: join(inbox, 'cover2.png') })
    assert.notEqual(third.payloadHash, draft.payloadHash)
  })
  it('замена и удаление исходного файла не влияют на публикацию', async () => {
    const draft = m.drafts.createDraft({ platform: 'vk', text: 'с картинкой', imagePath: imageSource })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    unlinkSync(imageSource)
    const fetchImpl = makeRouter()
    const published = await m.drafts.publishDraft(draft.id, fetchImpl)
    assert.equal(published.status, 'published')
    assert.ok(fetchImpl.calls.some((c) => c.url === 'https://pu.vk.com/upload'))
    assert.equal(sha256(readFileSync(draft.imageStoredPath)), draft.imageSha256)
  })

  it('изменённое изображение после одобрения блокируется до любого API-вызова', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Пост с изображением', imagePath: imageSource })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    writeFileSync(draft.imageStoredPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0b]))
    const fetchImpl = makeRouter()

    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl), /draft_image_hash_mismatch/)
    assert.equal(m.drafts.readDraft(draft.id).status, 'failed')
    assert.equal(fetchImpl.calls.length, 0)
  })
})

describe('3. VK wall.get', () => {
  it('без проверенного domain запрос не отправляется', () => {
    delete process.env.VK_GROUP_DOMAIN
    assert.throws(() => m.api.vkWallParams({ count: 5 }), /vk_domain_required/)
  })
  it('несовпадение domain со screen_name отклоняется', async () => {
    process.env.VK_GROUP_DOMAIN = 'chuzhoy'
    await assert.rejects(() => m.api.vkListPosts(5, makeRouter()), /vk_domain_mismatch/)
  })
  it('wall.get не содержит owner_id и идёт по domain', async () => {
    const fetchImpl = makeRouter()
    await m.api.vkListPosts(5, fetchImpl)
    const wall = fetchImpl.calls.find((c) => c.url.includes('wall.get'))
    assert.ok(wall, 'wall.get вызван')
    const body = String(wall.init.body)
    assert.ok(body.includes('domain=bukleb'))
    assert.ok(!body.includes('owner_id'))
  })
})

describe('4. Preflight и состояния', () => {
  async function ready() {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Пост' })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    return draft
  }
  it('отсутствие прав публикации даёт failed, а не unknown', async () => {
    const draft = await ready()
    const fetchImpl = makeRouter({ 'https://api.telegram.org/bottest-token/getChatMember': () => json({ ok: true, result: { status: 'member', can_post_messages: false } }) })
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl), /telegram_post_right_missing/)
    assert.equal(m.drafts.readDraft(draft.id).status, 'failed')
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/sendMessage')).length, 0)
  })
  it('сетевой сбой на preflight тоже failed', async () => {
    const draft = await ready()
    const fetchImpl = async () => { throw new Error('network down') }
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl))
    assert.equal(m.drafts.readDraft(draft.id).status, 'failed')
  })
  it('сетевой сбой при отправке даёт unknown и повтор запрещён', async () => {
    const draft = await ready()
    const fetchImpl = makeRouter({ 'https://api.telegram.org/bottest-token/sendMessage': () => { throw new Error('socket hang up') } })
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl))
    assert.equal(m.drafts.readDraft(draft.id).status, 'unknown')
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl), /publish_state_forbidden/)
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/sendMessage')).length, 1)
  })
})

describe('4a. Явная автономная публикация Telegram', () => {
  it('публикует Telegram-черновик без поштучного одобрения только при двух явных флагах', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Готовый пост для @bukleb' })
    assert.equal(m.drafts.approvalState(draft.id), null)
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    process.env.SOCIAL_AUTOPUBLISH_TELEGRAM = 'true'
    const fetchImpl = makeRouter()
    const result = await m.drafts.publishDraft(draft.id, fetchImpl)
    assert.equal(result.status, 'published')
    assert.equal(result.postUrl, 'https://t.me/bukleb/777')
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/sendMessage')).length, 1)
  })

  it('не отключает требование одобрения для VK', async () => {
    const draft = m.drafts.createDraft({ platform: 'vk', text: 'VK-пост' })
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    process.env.SOCIAL_AUTOPUBLISH_TELEGRAM = 'true'
    const fetchImpl = makeRouter()
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl), /publish_requires_owner_approval/)
    assert.equal(fetchImpl.calls.length, 0)
  })

  it('автопубликация Telegram всё равно требует общего сетевого выключателя', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Готовый пост' })
    process.env.SOCIAL_AUTOPUBLISH_TELEGRAM = 'true'
    await assert.rejects(() => m.drafts.publishDraft(draft.id, makeRouter()), /publish_disabled/)
  })
})

describe('5. Бандл DSH: переменные окружения', () => {
  it('передаёт оба флага и каталог изображений, публикация не включена', () => {
    const patch = readFileSync(new URL('../dsh-bundle/cordis.patch.yml', import.meta.url), 'utf8')
    for (const name of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHANNEL_ID', 'SOCIAL_STATE_DIR', 'SOCIAL_MEDIA_INBOX', 'SOCIAL_ENABLE_PUBLISH_TOOL', 'SOCIAL_PUBLISH_ENABLED', 'SOCIAL_AUTOPUBLISH_TELEGRAM']) {
      assert.ok(patch.includes(name), `нет переменной ${name}`)
    }
    assert.ok(!/VK_(ACCESS_TOKEN|GROUP_ID|GROUP_DOMAIN)/.test(patch), 'VK credentials не должны передаваться MCP')
    assert.ok(!/SOCIAL_PUBLISH_ENABLED:\s*['"]?true/.test(patch), 'публикация не должна быть включена в бандле')
    assert.ok(!/SOCIAL_ENABLE_PUBLISH_TOOL:\s*['"]?true/.test(patch), 'инструмент публикации не должен быть включён в бандле')
  })
})

describe('6. MCP ограничен Telegram @bukleb', () => {
  it('не показывает VK-инструменты, чтение входящих обновлений и обходной draft_create', () => {
    const names = m.server.listTools().map(tool => tool.name)
    assert.ok(!names.some(name => name.startsWith('vk_')))
    assert.ok(!names.includes('telegram_updates'))
    assert.ok(!names.includes('draft_create'), 'прямой draft_create без gate не должен быть доступен агенту')
    assert.ok(names.includes('editor_plan'))
    assert.ok(names.includes('draft_create_checked'))
  })

  it('отклоняет вызов VK и прямой draft_create через MCP', async () => {
    await assert.rejects(() => m.server.callTool('vk_stats', {}, makeRouter()), /tool_not_found/)
    await assert.rejects(() => m.server.callTool('draft_create', { platform: 'vk', text: 'Не отправлять' }), /tool_not_found/)
  })

  it('не позволяет опубликовать ранее сохранённый VK-черновик через MCP', async () => {
    const draft = m.drafts.createDraft({ platform: 'vk', text: 'Legacy draft' })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_ENABLE_PUBLISH_TOOL = 'true'
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    await assert.rejects(() => m.server.callTool('publish_draft', { draftId: draft.id }, makeRouter()), /platform_not_allowed/)
  })

  it('показывает наличие сохранённого изображения у Telegram-черновика', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Картинка', imagePath: imageSource })
    const listed = await m.server.callTool('draft_list')
    assert.ok(Array.isArray(listed))
    assert.ok(listed.some(item => item.id === draft.id && item.hasImage === true))
  })
})

describe('7. Инструменты и журнал', () => {
  it('publish_draft выключен по умолчанию и включается явно', () => {
    assert.ok(!m.server.listTools().some((t) => t.name === 'publish_draft'))
    process.env.SOCIAL_ENABLE_PUBLISH_TOOL = 'true'
    assert.ok(m.server.listTools().some((t) => t.name === 'publish_draft'))
  })
  it('токены не попадают в журнал', () => {
    m.journal.append({ op: 'test', token: 'secret', nested: { access_token: 'x' } })
    const last = m.journal.tail(1)[0]
    assert.equal(last.token, '[redacted]')
    assert.equal(last.nested.access_token, '[redacted]')
  })
})

describe('8. VK: сбои до и во время wall.post', () => {
  function readyVkDraft() {
    const draft = m.drafts.createDraft({ platform: 'vk', text: 'Пост', imagePath: imageSource })
    m.drafts.approveDraft(draft.id, 'owner')
    process.env.SOCIAL_PUBLISH_ENABLED = 'true'
    return draft
  }

  it('сбой загрузки фотографии до wall.post даёт failed, повтор без нового одобрения запрещён', async () => {
    const draft = readyVkDraft()
    const fetchImpl = makeRouter({
      'https://api.vk.com/method/photos.getWallUploadServer': () => { throw new Error('upload server unreachable') },
    })
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl))
    assert.equal(m.drafts.readDraft(draft.id).status, 'failed')
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('wall.post')).length, 0)
    await assert.rejects(
      () => m.drafts.publishDraft(draft.id, fetchImpl),
      /publish_requires_fresh_approval|publish_state_forbidden/,
    )
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('wall.post')).length, 0)
  })

  it('сетевой сбой непосредственно при wall.post даёт unknown и повтор запрещён', async () => {
    const draft = readyVkDraft()
    const fetchImpl = makeRouter({
      'https://api.vk.com/method/wall.post': () => { throw new Error('socket hang up') },
    })
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl))
    assert.equal(m.drafts.readDraft(draft.id).status, 'unknown')
    const attempts = fetchImpl.calls.filter((c) => c.url.includes('wall.post')).length
    assert.equal(attempts, 1)
    await assert.rejects(() => m.drafts.publishDraft(draft.id, fetchImpl), /publish_state_forbidden/)
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('wall.post')).length, attempts)
  })
})

describe('9. Лимит подписи Telegram с изображением', () => {
  it('текст длиннее 1024 символов с изображением не создаётся', () => {
    assert.throws(
      () => m.drafts.createDraft({ platform: 'telegram', text: 'а'.repeat(1025), imagePath: imageSource }),
      /telegram_caption_too_long/,
    )
  })

  it('текст ровно 1024 символа с изображением создаётся', () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'а'.repeat(1024), imagePath: imageSource })
    assert.ok(draft.imageStoredPath)
  })
})
