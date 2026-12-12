// Офлайн-тесты сухого редактора: сбор публичных сигналов, отбор одной темы,
// сборка оригинального текста и CLI. Реальная сеть и Telegram не используются.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  collectSite, parseBooks, parseDiscussionSignals, parseNews, stripTags,
} from '../lib/collect.mjs'
import { buildCandidates, composePost, selectTopic } from '../lib/topics.mjs'

const BOOK_A = '11111111-1111-4111-8111-111111111111'
const BOOK_B = '22222222-2222-4222-8222-222222222222'
const USER_MARKER = 'СЕКРЕТНЫЙ_ТЕКСТ_ПОЛЬЗОВАТЕЛЯ'

const NOW = new Date('2026-12-12T12:00:00.000Z')
const MONTH_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const dayToken = (date) => `${date.getUTCDate()} ${MONTH_SHORT[date.getUTCMonth()]}.`
const daysBefore = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000)

const NEWS_HTML = `<section><h2 id="news-lead-heading">Главное сегодня</h2>
<a href="https://lgz.ru/article/fresh-one/" target="_blank" rel="noopener noreferrer" class="group block">
  <span class="badge">Новость</span><h2 class="title">Свежий материал книжного издания</h2>
  <div>12 дек.·Литературная газета<span>Читать</span></div>
</a>
<a href="https://eksmo.ru/news/stale-one/" target="_blank" rel="noopener noreferrer" class="group block">
  <span class="badge">Новость</span><h2 class="title">Давний материал книжного издания</h2>
  <div>1 дек.·Эксмо<span>Читать</span></div>
</a>
<a href="/news?category=event">Внутренняя ссылка</a></section>`

const BOOKS_HTML = `<div class="grid">
<a class="group" href="/book/${BOOK_A}"><div role="img" aria-label="Обложка книги: Тихая книга"><span>Т</span></div>
  <div class="text-sm font-medium text-emerald-dark">Тихая книга</div>
  <div class="text-[11px] text-brown/45"><span title="Обсуждений">3</span></div></a>
<a class="group" href="/book/${BOOK_B}"><div role="img" aria-label="Обложка книги: Зимний роман"><span>З</span></div>
  <div class="text-sm font-medium text-emerald-dark">Зимний роман</div>
  <div class="text-sm text-brown">Иван Тестов</div>
  <div class="text-[11px] text-brown/45"><span title="Обсуждений">5</span></div></a></div>`

const DISCUSSIONS_HTML = `<section>
<a href="/post/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa">${USER_MARKER}: моё мнение о герое</a>
<a href="/post/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb">Ещё одно обсуждение читателя</a>
<a href="/tag/классика">классика</a>
<a href="/book/${BOOK_A}">Тихая книга</a>
<a href="/book/${BOOK_B}">Зимний роман</a>
<a href="/book/${BOOK_A}">Тихая книга</a>
</section>`

const okHtml = (html) => async () => ({ ok: true, status: 200, text: async () => html })
const PAGES = { '/news': NEWS_HTML, '/books': BOOKS_HTML, '/discussions': DISCUSSIONS_HTML }
const failingFetch = (byPath) => async (url) => {
  const path = new URL(url).pathname
  if (byPath[path]) return byPath[path]()
  return { ok: true, status: 200, text: async () => PAGES[path] ?? '' }
}

let dir = ''
let fixtures = ''
let work = ''
let store = ''

const writeFixtures = () => {
  mkdirSync(fixtures, { recursive: true })
  writeFileSync(join(fixtures, 'news.html'), NEWS_HTML.replace('12 дек.', dayToken(new Date())).replace('1 дек.', dayToken(daysBefore(10))))
  writeFileSync(join(fixtures, 'books.html'), BOOKS_HTML)
  writeFileSync(join(fixtures, 'discussions.html'), DISCUSSIONS_HTML)
}

const cli = join(process.cwd(), 'editor-cli.mjs')
const runCli = (extra = []) => spawnSync(process.execPath, [cli, '--work-dir', work, '--fixtures', fixtures, '--no-link-check', ...extra], {
  encoding: 'utf8',
  env: { ...process.env, SOCIAL_STATE_DIR: store },
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'editor-'))
  fixtures = join(dir, 'fixtures')
  work = join(dir, 'work')
  store = join(dir, 'store')
  mkdirSync(store, { recursive: true })
  process.env.SOCIAL_STATE_DIR = store
})

afterEach(() => {
  delete process.env.SOCIAL_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

describe('15. Сбор сигналов сайта', () => {
  it('внешние новости: заголовок, дата, домен и издатель; внутренние ссылки игнорируются', () => {
    const news = parseNews(NEWS_HTML, { now: NOW })
    assert.equal(news.length, 2)
    assert.equal(news[0].source, 'https://lgz.ru/article/fresh-one')
    assert.equal(news[0].host, 'lgz.ru')
    assert.equal(news[0].publisher, 'Литературная газета')
    assert.equal(news[0].publishedAt, '2026-12-12T00:00:00.000Z')
    assert.equal(news[1].publishedAt, '2026-12-01T00:00:00.000Z')
  })

  it('книги: заголовок из aria-label, автор без буквы обложки', () => {
    const books = parseBooks(BOOKS_HTML)
    assert.deepEqual(books.map((book) => book.title), ['Тихая книга', 'Зимний роман'])
    assert.equal(books[0].author, null)
    assert.equal(books[1].author, 'Иван Тестов')
    assert.equal(books[0].source, `https://bukleb.ru/book/${BOOK_A}`)
  })

  it('обсуждения: только агрегаты, тексты и авторы не читаются', () => {
    const signals = parseDiscussionSignals(DISCUSSIONS_HTML)
    assert.equal(signals.posts, 2)
    assert.deepEqual(signals.tags, ['классика'])
    assert.deepEqual(signals.books, [{ id: BOOK_A, count: 2 }, { id: BOOK_B, count: 1 }])
    assert.ok(!JSON.stringify(signals).includes(USER_MARKER))
  })

  it('сбой одного источника не мешает остальным', async () => {
    const result = await collectSite({
      fetchImpl: failingFetch({ '/news': () => ({ ok: false, status: 500, text: async () => '' }) }),
      now: NOW,
    })
    assert.deepEqual(result.errors, [{ source: 'news', reason: 'http_500' }])
    assert.equal(result.news.length, 0)
    assert.equal(result.books.length, 2)
  })

  it('недоступность сети (прокси) фиксируется и не роняет сбор', async () => {
    const unreachable = async () => {
      const error = new TypeError('fetch failed')
      error.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:10808'), { code: 'ECONNREFUSED' })
      throw error
    }
    const result = await collectSite({ fetchImpl: unreachable, now: NOW })
    assert.equal(result.errors.length, 3)
    assert.equal(result.errors[0].reason, 'ECONNREFUSED')
    assert.deepEqual(result.news, [])
    assert.equal(result.discussions.posts, 0)
  })

  it('повреждённая разметка не роняет парсеры', () => {
    const garbage = '<<<>>> not html at all \u0000 {"json": '
    assert.deepEqual(parseNews(garbage, { now: NOW }), [])
    assert.deepEqual(parseBooks(garbage), [])
    assert.deepEqual(parseDiscussionSignals(garbage), { posts: 0, tags: [], books: [] })
    assert.equal(stripTags(garbage).length > 0, true)
  })
})

describe('16. Отбор темы и оригинальный текст', () => {
  const collected = () => ({
    news: parseNews(NEWS_HTML, { now: NOW }),
    books: parseBooks(BOOKS_HTML),
    discussions: parseDiscussionSignals(DISCUSSIONS_HTML),
  })

  it('свежая новость выбирается, старая отбрасывается', () => {
    const candidates = buildCandidates({ ...collected(), now: NOW, freshDays: 3 })
    assert.equal(candidates.length, 3)
    assert.equal(candidates[0].kind, 'news')
    assert.equal(candidates[0].source, 'https://lgz.ru/article/fresh-one')
    assert.ok(!candidates.some((candidate) => candidate.source.includes('stale-one')))
  })

  it('за прогон выбирается не более одной темы', () => {
    const candidates = buildCandidates({ ...collected(), now: NOW, freshDays: 3 })
    const { topic } = selectTopic({ candidates })
    assert.ok(topic)
    assert.equal(topic.kind, 'news')
  })

  it('использованная тема пропускается, берётся следующая', () => {
    const candidates = buildCandidates({ ...collected(), now: NOW, freshDays: 3 })
    const first = selectTopic({ candidates })
    const second = selectTopic({ candidates, used: [first.topic.key] })
    assert.equal(second.topic.kind, 'book')
    assert.equal(second.topic.book.id, BOOK_A)
    assert.deepEqual(second.skipped, [{ key: first.topic.key, reason: 'already_used' }])
  })

  it('текст поста: каноническая ссылка, без заголовка первоисточника и без пользовательских текстов', () => {
    const news = selectTopic({ candidates: buildCandidates({ ...collected(), now: NOW, freshDays: 3 }) })
    const newsPost = composePost(news.topic)
    assert.match(newsPost.text, /https:\/\/bukleb\.ru\/news/)
    assert.ok(!newsPost.text.includes('Свежий материал книжного издания'))
    assert.ok(!newsPost.text.includes(USER_MARKER))
    assert.ok(newsPost.text.includes('lgz.ru'))

    const book = selectTopic({
      candidates: buildCandidates({ ...collected(), now: NOW, freshDays: 3 }),
      used: [news.topic.key],
    })
    const bookPost = composePost(book.topic)
    assert.match(bookPost.text, new RegExp(`https://bukleb\\.ru/book/${BOOK_A}`))
    assert.ok(bookPost.text.includes('«Тихая книга»'))
    assert.ok(!bookPost.text.includes(USER_MARKER))
  })
})

describe('17. CLI сухого редактора', () => {
  it('сухой прогон пишет артефакты и решение dry_run', () => {
    writeFixtures()
    const result = runCli()
    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.decision.code, 'dry_run')
    assert.equal(summary.decision.allowed, false)
    assert.equal(summary.topicMarkedUsed, true)
    assert.equal(summary.sources.books, 2)

    const runDir = summary.workDir
    for (const name of ['candidate.json', 'post.txt', 'decision.json', 'run.json']) {
      assert.ok(existsSync(join(runDir, name)), `нет ${name}`)
    }
    const post = readFileSync(join(runDir, 'post.txt'), 'utf8')
    assert.match(post, /https:\/\/bukleb\.ru\//)
    assert.ok(!post.includes(USER_MARKER))
    assert.ok(!post.includes('Свежий материал книжного издания'))
    const used = JSON.parse(readFileSync(join(work, 'used-topics.json'), 'utf8'))
    assert.equal(used.keys.length, 1)
  })

  it('повторный прогон не берёт ту же тему', () => {
    writeFixtures()
    assert.equal(runCli().status, 0)
    const second = runCli()
    assert.equal(second.status, 0, second.stderr)
    const summary = JSON.parse(second.stdout)
    assert.equal(summary.selected.kind, 'book')
    assert.deepEqual(summary.skipped.map((item) => item.reason), ['already_used'])
    const used = JSON.parse(readFileSync(join(work, 'used-topics.json'), 'utf8'))
    assert.equal(used.keys.length, 2)
  })

  it('рабочая папка внутри репозитория отклоняется', () => {
    writeFixtures()
    const result = spawnSync(process.execPath, [cli, '--work-dir', process.cwd(), '--fixtures', fixtures], {
      encoding: 'utf8',
      env: { ...process.env, SOCIAL_STATE_DIR: store },
    })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /вне репозитория/)
  })

  it('повреждённый used-topics.json не роняет прогон', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'used-topics.json'), '{broken json')
    const result = runCli()
    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.usedTopicsCorrupted, true)
    assert.equal(summary.selected.kind, 'news')
  })

  it('недоступность всех источников даёт код 2 и отчёт об ошибках', () => {
    mkdirSync(fixtures, { recursive: true })
    const result = runCli()
    assert.equal(result.status, 2, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.sourceErrors.length, 3)
    assert.equal(summary.selected, null)
    assert.ok(!existsSync(join(summary.workDir, 'post.txt')))
  })
})
