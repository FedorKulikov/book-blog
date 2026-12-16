// Тесты MCP-конвейера Phase 4B: editor_plan, draft_create_checked, состояние в
// SOCIAL_STATE_DIR, идемпотентность и fail-closed. Сеть подменяется, реальные
// черновики не создаются.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BOOK = '11111111-1111-4111-8111-111111111111'
const MONTH_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const dayToken = (date = new Date()) => `${date.getUTCDate()} ${MONTH_SHORT[date.getUTCMonth()]}.`
const today = new Date().toISOString().slice(0, 10)

const NEWS_HTML = `<section><a href="https://lgz.ru/article/fresh-one/" target="_blank" rel="noopener noreferrer"><h2>Свежий материал книжного издания</h2><div>${dayToken()}·Литературная газета<span>Читать</span></div></a></section>`
const BOOKS_HTML = `<div><a class="group" href="/book/${BOOK}"><div role="img" aria-label="Обложка книги: Тихая книга"><span>Т</span></div><div class="text-sm font-medium">Тихая книга</div></a></div>`
const USER_MARKER = 'СЕКРЕТНЫЙ_ТЕКСТ_ПОЛЬЗОВАТЕЛЯ'
const DISCUSSIONS_HTML = `<section><article><a href="/post/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa">${USER_MARKER}</a><a href="/book/${BOOK}">книга</a></article></section>`
const ARTICLE_HTML = `<html><head><meta property="og:site_name" content="«Литературная газета» – старейшее издание"><meta property="og:article:published_time" content="${today}T09:00:00+03:00"><meta property="article:tag" content="книги"></head><body>текст статьи</body></html>`
const BOOK_HTML = `<html><body><nav>Все книги</nav><h1>Тихая книга</h1><div></div><div>📅 1994</div></body></html>`

const PAGES = {
  'https://bukleb.ru/news': NEWS_HTML,
  'https://bukleb.ru/books': BOOKS_HTML,
  'https://bukleb.ru/discussions': DISCUSSIONS_HTML,
  [`https://bukleb.ru/book/${BOOK}`]: BOOK_HTML,
  'https://lgz.ru/article/fresh-one': ARTICLE_HTML,
}
const okFetch = async (url) => {
  const key = String(url)
  const body = PAGES[key]
  if (body !== undefined) return { ok: true, status: 200, text: async () => body }
  return { ok: true, status: 200, text: async () => '<html></html>' }
}
const POST_TEXT = 'Свежий материал «Литературной газеты» от сегодня.\n\nЛента новостей: https://bukleb.ru/news\n\nЧто читаете?'

let dir = ''
let m = {}

const editorStateFile = () => join(dir, 'editor', 'state.json')
const plansDir = () => join(dir, 'editor', 'plans')
const draftFiles = () => {
  const d = join(dir, 'drafts')
  return existsSync(d) ? readdirSync(d).filter((name) => name.endsWith('.json')) : []
}
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'editor-mcp-'))
  process.env.SOCIAL_STATE_DIR = dir
  process.env.TELEGRAM_CHANNEL_ID = '@bukleb'
  process.env.SOCIAL_MEDIA_INBOX = join(dir, 'inbox')
  mkdirSync(process.env.SOCIAL_MEDIA_INBOX, { recursive: true })
  delete process.env.SOCIAL_ENABLE_PUBLISH_TOOL
  delete process.env.SOCIAL_PUBLISH_ENABLED
  delete process.env.SOCIAL_AUTOPUBLISH_TELEGRAM
  m = {
    server: await import('../server.mjs'),
    editor: await import('../lib/editor.mjs'),
    drafts: await import('../lib/drafts.mjs'),
    journal: await import('../lib/journal.mjs'),
  }
})

afterEach(() => {
  for (const key of ['SOCIAL_STATE_DIR', 'TELEGRAM_CHANNEL_ID', 'SOCIAL_MEDIA_INBOX', 'SOCIAL_ENABLE_PUBLISH_TOOL', 'SOCIAL_PUBLISH_ENABLED', 'SOCIAL_AUTOPUBLISH_TELEGRAM']) {
    delete process.env[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('24. MCP-конвейер editor_plan / draft_create_checked', () => {
  it('editor_plan собирает план, сохраняет состояние в SOCIAL_STATE_DIR и не создаёт черновик', async () => {
    const plan = await m.server.callTool('editor_plan', {}, okFetch)

    assert.match(plan.planId, /^[0-9a-f-]{36}$/i)
    assert.ok(plan.topicKey)
    assert.equal(plan.sourceUrl, 'https://lgz.ru/article/fresh-one')
    assert.equal(plan.facts.siteName, '«Литературная газета»')
    assert.equal(plan.facts.publishedAt, today)
    assert.ok(!JSON.stringify(plan).includes('Свежий материал книжного издания'), 'заголовок чужой статьи не должен попадать в план')
    assert.ok(!JSON.stringify(plan).includes(USER_MARKER), 'пользовательский текст обсуждений не должен попадать в план')

    assert.ok(existsSync(editorStateFile()))
    assert.ok(existsSync(join(plansDir(), `${plan.planId}.json`)))
    assert.equal(draftFiles().length, 0, 'план не создаёт черновик')
    const state = readJson(editorStateFile())
    assert.equal(state.rotation.lastKind, 'news')
    assert.deepEqual(state.usedTopics, [])
  })

  it('draft_create_checked создаёт черновик только после gate и повтор не создаёт дубль', async () => {
    const plan = await m.server.callTool('editor_plan', {}, okFetch)

    const first = await m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch)
    assert.equal(first.status, 'draft')
    assert.equal(first.target, '@bukleb')
    assert.equal(first.platform, 'telegram')
    assert.equal(first.idempotent, false)
    assert.equal(draftFiles().length, 1)

    const second = await m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch)
    assert.equal(second.id, first.id)
    assert.equal(second.idempotent, true)
    assert.equal(draftFiles().length, 1, 'повтор того же planId не создаёт второй черновик')
    const created = m.journal.tail(50).filter((record) => record.op === 'draft_create')
    assert.equal(created.length, 1)

    const state = readJson(editorStateFile())
    assert.ok(state.usedTopics.includes(plan.topicKey))
    const stored = readJson(join(plansDir(), `${plan.planId}.json`))
    assert.equal(stored.status, 'created')
    assert.equal(stored.draftId, first.id)
  })

  it('другой текст для использованного плана отклоняется', async () => {
    const plan = await m.server.callTool('editor_plan', {}, okFetch)
    await m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch)

    await assert.rejects(
      () => m.server.callTool('draft_create_checked', { planId: plan.planId, text: `${POST_TEXT}\n\nДругой текст.` }, okFetch),
      /plan_text_mismatch/,
    )
    assert.equal(draftFiles().length, 1)
  })

  it('gate-блокировка не создаёт черновик и оставляет план planned', async () => {
    const plan = await m.server.callTool('editor_plan', {}, okFetch)
    const published = m.drafts.createDraft({ platform: 'telegram', text: POST_TEXT })
    const file = join(dir, 'drafts', `${published.id}.json`)
    writeFileSync(file, JSON.stringify({ ...readJson(file), status: 'published', publishedAt: new Date().toISOString() }, null, 2))
    m.journal.append({ op: 'publish_result', draftId: published.id, outcome: 'published', platform: 'telegram' })

    await assert.rejects(
      () => m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch),
      (error) => error.code === 'draft_create_checked_blocked' && String(error.detail).includes('duplicate_text'),
    )
    assert.equal(draftFiles().length, 1, 'новый черновик не создан')
    assert.equal(readJson(join(plansDir(), `${plan.planId}.json`)).status, 'planned')
  })

  it('сбой между созданием черновика и фиксацией результата — fail-closed без дубля', async () => {
    const plan = await m.server.callTool('editor_plan', {}, okFetch)
    const createDraftImpl = (input) => {
      m.drafts.createDraft(input)
      throw new Error('simulated crash after draft creation')
    }

    await assert.rejects(
      () => m.editor.draftCreateChecked(plan.planId, POST_TEXT, { fetchImpl: okFetch, createDraftImpl }),
      /simulated crash/,
    )
    assert.equal(draftFiles().length, 1)
    assert.equal(readJson(join(plansDir(), `${plan.planId}.json`)).status, 'creating')

    await assert.rejects(
      () => m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch),
      /plan_state_uncertain/,
    )
    assert.equal(draftFiles().length, 1, 'повтор после неопределённого результата не создаёт дубль')
  })

  it('потеря состояния после инициализации — fail-closed', async () => {
    const plan = await m.server.callTool('editor_plan', {}, okFetch)
    rmSync(editorStateFile())

    await assert.rejects(() => m.server.callTool('editor_plan', {}, okFetch), /editor_state_lost/)
    await assert.rejects(
      () => m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch),
      /editor_state_lost/,
    )
  })

  it('повреждённое состояние — fail-closed', async () => {
    const plan = await m.server.callTool('editor_plan', {}, okFetch)
    writeFileSync(editorStateFile(), '{broken json')

    await assert.rejects(() => m.server.callTool('editor_plan', {}, okFetch), /editor_state_corrupted/)
    await assert.rejects(
      () => m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch),
      /editor_state_corrupted/,
    )
  })

  it('повторный editor_plan до использования не выбирает уже запланированную тему', async () => {
    const first = await m.server.callTool('editor_plan', {}, okFetch)
    const second = await m.server.callTool('editor_plan', {}, okFetch)
    assert.notEqual(second.topicKey, first.topicKey)
    assert.equal(second.kind, 'book')
    assert.equal(draftFiles().length, 0)
  })

  it('после использования темы следующий план выбирает книжную тему (ротация)', async () => {
    const first = await m.server.callTool('editor_plan', {}, okFetch)
    await m.server.callTool('draft_create_checked', { planId: first.planId, text: POST_TEXT }, okFetch)

    const second = await m.server.callTool('editor_plan', {}, okFetch)
    assert.equal(second.kind, 'book')
    assert.equal(second.facts.title, 'Тихая книга')
    assert.equal(second.facts.year, 1994)
  })

  it('недоступные источники — sources_unavailable', async () => {
    const failing = async () => { throw new Error('network down') }
    await assert.rejects(() => m.server.callTool('editor_plan', {}, failing), /sources_unavailable/)
    assert.equal(draftFiles().length, 0)
  })

  it('draft_create и publish_draft недоступны агенту, publish-флаги false', async () => {
    const names = m.server.listTools().map((tool) => tool.name)
    assert.ok(!names.includes('draft_create'))
    assert.ok(!names.includes('publish_draft'))
    assert.ok(names.includes('editor_plan'))
    assert.ok(names.includes('draft_create_checked'))
    await assert.rejects(() => m.server.callTool('draft_create', { platform: 'telegram', text: 'x' }, okFetch), /tool_not_found/)
    await assert.rejects(() => m.server.callTool('publish_draft', { draftId: 'x' }, okFetch), /publish_tool_disabled/)
  })
})
