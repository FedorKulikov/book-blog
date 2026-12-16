// Офлайн-тесты сухого редактора: сбор публичных сигналов, отбор одной темы,
// сборка оригинального текста и CLI. Реальная сеть и Telegram не используются.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  collectBookFacts, collectSite, extractHrefs, parseBookFacts, parseBooks, parseDiscussionSignals, parseNews,
  parseSourceFacts, stripTags,
} from '../lib/collect.mjs'
import { buildCandidates, composePost, rankCandidates, selectTopic } from '../lib/topics.mjs'
import { sourceHash } from '../lib/gate.mjs'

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

// Карточки обсуждений на сайте — отдельные <article>, поэтому упоминание книги
// считается по числу обсуждений, а не по числу ссылок в разметке.
const DISCUSSIONS_HTML = `<section>
<article><a href="/post/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa">${USER_MARKER}: моё мнение о герое</a>
<a href="/book/${BOOK_A}">Тихая книга</a></article>
<article><a href="/post/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb">Ещё одно обсуждение читателя</a>
<a href="/tag/классика">классика</a>
<a href="/book/${BOOK_A}">Тихая книга</a>
<a href="/book/${BOOK_B}">Зимний роман</a></article>
</section>`

const BOOKS_ONE_CARD = `<div class="grid"><a class="group" href="/book/${BOOK_A}">`
  + `<div role="img" aria-label="Обложка книги: Тихая книга"><span>Т</span></div>`
  + '<div class="text-sm font-medium text-emerald-dark">Тихая книга</div></a></div>'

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

const bookPage = (title, author, year) => `<html><body><nav>Все книги</nav><h1 class="font-playfair">${title}</h1>`
  + `<div class="text-brown">${author ?? ''}</div><div>📅 ${year}</div><div>Данные Open Library</div></body></html>`

const writeFixtures = () => {
  mkdirSync(fixtures, { recursive: true })
  mkdirSync(join(fixtures, 'book'), { recursive: true })
  mkdirSync(join(fixtures, 'article'), { recursive: true })
  writeFileSync(join(fixtures, 'news.html'), NEWS_HTML.replace('12 дек.', dayToken(new Date())).replace('1 дек.', dayToken(daysBefore(10))))
  writeFileSync(join(fixtures, 'books.html'), BOOKS_HTML)
  writeFileSync(join(fixtures, 'discussions.html'), DISCUSSIONS_HTML)
  writeFileSync(join(fixtures, 'book', `${BOOK_A}.html`), bookPage('Тихая книга', null, 1994))
  writeFileSync(join(fixtures, 'book', `${BOOK_B}.html`), bookPage('Зимний роман', 'Иван Тестов', 1977))
  // Первоисточник новости: только метаданные, текст статьи редактором не читается.
  writeFileSync(join(fixtures, 'article', 'fresh-one.html'), '<html><head>'
    + '<meta property="og:site_name" content="«Литературная газета» – старейшее издание">'
    + `<meta property="og:article:published_time" content="${new Date().toISOString()}">`
    + '<meta property="article:tag" content="книги">'
    + '</head><body>текст статьи редактором не используется</body></html>')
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
    assert.deepEqual(result.errors[0], { source: 'news', reason: 'http_500' })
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
    const signals = parseDiscussionSignals(garbage)
    assert.equal(signals.posts, 0)
    assert.deepEqual(signals.tags, [])
    assert.deepEqual(signals.books, [])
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
    const news = rankCandidates(candidates, 'news')
    assert.equal(news.length, 1)
    assert.equal(news[0].source, 'https://lgz.ru/article/fresh-one')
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
    assert.deepEqual(second.skipped, [{ key: first.topic.key, kind: 'news', reason: 'already_used' }])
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
    assert.equal(summary.sources.catalogPageBooks, 2)
    assert.equal(summary.sources.discussedBooks, 2)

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

describe('18. Надёжность и разнообразие тем (Phase 2B)', () => {
  const collected = () => ({
    news: parseNews(NEWS_HTML, { now: NOW }),
    books: parseBooks(BOOKS_HTML),
    discussions: parseDiscussionSignals(DISCUSSIONS_HTML),
  })

  it('книга за пределами первых 20 карточек: факты берутся со страницы книги', async () => {
    const fetchImpl = async (url) => {
      const path = new URL(url).pathname
      if (path === '/news') return { ok: true, status: 200, text: async () => '<section></section>' }
      if (path === '/books') return { ok: true, status: 200, text: async () => BOOKS_ONE_CARD }
      if (path === '/discussions') return { ok: true, status: 200, text: async () => DISCUSSIONS_HTML }
      if (path === `/book/${BOOK_A}`) return { ok: true, status: 200, text: async () => bookPage('Тихая книга', null, 1994) }
      if (path === `/book/${BOOK_B}`) return { ok: true, status: 200, text: async () => bookPage('Зимний роман', 'Иван Тестов', 1977) }
      return { ok: false, status: 404, text: async () => '' }
    }

    const result = await collectSite({ fetchImpl, now: NOW })

    assert.deepEqual(result.books.map((book) => book.id), [BOOK_A])
    assert.deepEqual(result.discussedBooks.map((book) => book.id), [BOOK_A, BOOK_B])
    const outside = result.discussedBooks.find((book) => book.id === BOOK_B)
    assert.equal(outside.title, 'Зимний роман')
    assert.equal(outside.author, 'Иван Тестов')
    assert.equal(outside.year, 1977)

    const candidates = buildCandidates({ news: result.news, books: result.discussedBooks, discussions: result.discussions, now: NOW })
    assert.ok(candidates.some((candidate) => candidate.kind === 'book' && candidate.book.id === BOOK_B))
  })

  it('ротация типов: новость и книга чередуются, свежая новость не вытесняет книги', () => {
    const candidates = buildCandidates({ ...collected(), now: NOW, freshDays: 3 })
    assert.equal(selectTopic({ candidates }).kind, 'news')
    assert.equal(selectTopic({ candidates, lastKind: 'news' }).kind, 'book')
    assert.equal(selectTopic({ candidates, lastKind: 'book' }).kind, 'news')
    const bookOnly = candidates.filter((candidate) => candidate.kind === 'book')
    assert.equal(selectTopic({ candidates: bookOnly, lastKind: 'news' }).kind, 'book')
  })

  it('книги ранжируются по числу упоминаний', () => {
    const candidates = buildCandidates({ ...collected(), now: NOW, freshDays: 3 })
    const books = rankCandidates(candidates, 'book')
    assert.equal(books[0].book.id, BOOK_A)
    assert.equal(books[0].mentions, 2)
    assert.equal(books[1].mentions, 1)
  })

  it('об активности книги говорится только по измеренному счётчику', () => {
    const base = {
      kind: 'book',
      key: 'a'.repeat(64),
      source: `https://bukleb.ru/book/${BOOK_A}`,
      book: { id: BOOK_A, title: 'Тихая книга', author: null, year: 1994 },
    }
    const one = composePost({ ...base, mentions: 1 }).text
    const many = composePost({ ...base, mentions: 3 }).text
    const none = composePost({ ...base, mentions: 0 }).text
    assert.ok(one.includes('Книгу упоминали в обсуждениях однажды.'))
    assert.ok(many.includes('Книгу упоминали в обсуждениях трижды.'))
    assert.ok(!many.includes('обсуждениях каталога'))
    assert.ok(!/3\s+обсужден/i.test(many))
    assert.ok(!none.includes('упоминали'))
    for (const text of [one, many, none]) assert.ok(!/самая обсуждаемая|активно обсужда/i.test(text))
  })

describe('27. Библиографические факты и mentions (Phase 4F)', () => {
  const jsonLdBook = (book) => `<html><head><script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Book', ...book })}</script></head><body><h1>${book.name}</h1></body></html>`

  it('автор берётся из структурированных данных Book', () => {
    const facts = parseBookFacts(jsonLdBook({ name: 'Игра престолов', author: { '@type': 'Person', name: 'Джордж Мартин' }, datePublished: '1996' }))
    assert.equal(facts.title, 'Игра престолов')
    assert.equal(facts.author, 'Джордж Мартин')
    assert.equal(facts.year, 1996)
  })

  it('автор берётся из явного поля страницы, если JSON-LD нет', () => {
    const facts = parseBookFacts(bookPage('Зимний роман', 'Иван Тестов', 1977))
    assert.equal(facts.author, 'Иван Тестов')
    assert.equal(facts.year, 1977)
  })

  it('автор отсутствует — возвращается null, год не подставляется как автор', () => {
    const facts = parseBookFacts('<html><body><h1>Тихая книга</h1><p class="text-cream/80 text-lg mb-2"></p><p class="text-cream/60 text-sm mb-2">📅 <!-- -->1994</p></body></html>')
    assert.equal(facts.author, null)
    assert.equal(facts.year, 1994)
  })

  it('некорректные данные автора не превращаются в автора', () => {
    assert.equal(parseBookFacts(jsonLdBook({ name: 'Книга', author: 42, datePublished: '2000' })).author, null)
    assert.equal(parseBookFacts(jsonLdBook({ name: 'Книга', author: { '@type': 'Person', name: '' }, datePublished: '2000' })).author, null)
    assert.equal(parseBookFacts('<html><body><h1>Книга</h1><p>неизвестен</p><p>📅 2000</p></body></html>').author, null)
    assert.equal(parseBookFacts('<html><body><h1>Книга</h1><p>Автор 123</p><p>📅 2000</p></body></html>').author, null)
    assert.equal(parseBookFacts('<html><body><h1>Книга</h1><p>📅 2000</p></body></html>').author, null)
    assert.equal(parseBookFacts('<html><body><p>нет заголовка</p></body></html>'), null)
  })

  it('mentions не превращаются в число отдельных обсуждений', () => {
    const base = {
      kind: 'book',
      key: 'b'.repeat(64),
      source: `https://bukleb.ru/book/${BOOK_A}`,
      book: { id: BOOK_A, title: 'Тихая книга', author: null, year: 1994 },
    }
    const three = composePost({ ...base, mentions: 3 }).text
    assert.ok(three.includes('Книгу упоминали в обсуждениях трижды.'))
    assert.ok(!/3\s+обсужден/i.test(three))
    assert.ok(!three.includes('в 3 обсуждениях'))
    assert.ok(composePost({ ...base, mentions: 2 }).text.includes('дважды'))
    assert.ok(composePost({ ...base, mentions: 4 }).text.includes('4 раза'))
    assert.ok(!composePost({ ...base, mentions: 0 }).text.includes('упоминали'))
    assert.ok(!composePost({ ...base, mentions: null }).text.includes('упоминали'))
  })
})

  it('некорректные URL игнорируются и не роняют парсеры', async () => {
    const broken = '<article><a href="javascript:void(0)">x</a><a href="/book/not-a-uuid">y</a>'
      + '<a href="https://">z</a><a href="/post/123">w</a><a href="/tag/">t</a></article>'
    const signals = parseDiscussionSignals(broken)
    assert.deepEqual(signals.books, [])
    assert.equal(signals.posts, 0)
    assert.equal(signals.coverage.scope, 'all_approved_discussions')

    const { books, errors } = await collectBookFacts(['not-a-uuid'], {
      fetchImpl: async () => { throw new Error('fetch must not happen') },
    })
    assert.deepEqual(books, [])
    assert.deepEqual(errors, [{ source: 'book:not-a-uuid', reason: 'invalid_book_id' }])
  })

  it('повреждённый used-topics.json — fail-closed: тема не выбирается, файл не перезаписывается', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    const usedPath = join(work, 'used-topics.json')
    writeFileSync(usedPath, '{broken json')
    const before = readFileSync(usedPath, 'utf8')

    const result = runCli()

    assert.equal(result.status, 3, result.stdout)
    assert.match(result.stderr, /used-topics\.json повреждён/)
    assert.equal(readFileSync(usedPath, 'utf8'), before)
    assert.ok(!existsSync(join(work, 'runs')), 'каталог прогона не создаётся')
  })

  it('неверный формат used-topics.json тоже fail-closed', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'used-topics.json'), JSON.stringify({ keys: 'not-an-array' }))
    const result = runCli()
    assert.equal(result.status, 3, result.stdout)
    assert.match(result.stderr, /неверный формат/)
  })

  it('CLI чередует типы тем между прогонами', () => {
    writeFixtures()
    const first = JSON.parse(runCli().stdout)
    const second = JSON.parse(runCli().stdout)
    assert.equal(first.selected.kind, 'news')
    assert.equal(second.selected.kind, 'book')
    assert.equal(second.rotation.lastKind, 'news')
    const rotation = JSON.parse(readFileSync(join(work, 'rotation.json'), 'utf8'))
    assert.equal(rotation.lastKind, 'book')
  })
})

describe('19. Финальная надёжность редактора (Phase 2C)', () => {
  const POST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const bookIds = (count) => Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
  const bookKey = (id) => sourceHash(`https://bukleb.ru/book/${id}`)
  // Книга i упоминается в (N - i) отдельных обсуждениях, поэтому рейтинг по
  // числу упоминаний строго задан: ids[0] — самый обсуждаемый.
  const discussionsFor = (ids) => {
    const cards = []
    ids.forEach((id, index) => {
      for (let n = 0; n < ids.length - index; n += 1) {
        cards.push(`<article><a href="/post/${POST}">${USER_MARKER}</a><a href="/book/${id}">книга</a></article>`)
      }
    })
    return `<section>${cards.join('')}</section>`
  }

  it('обсуждения читаются href-only парсером: внутренний HTML ссылок не захватывается', () => {
    const html = `<article><a href="/post/${POST}">${USER_MARKER}</a><a href="/book/${BOOK_A}">${USER_MARKER}</a></article>`
    assert.deepEqual(extractHrefs(html), [`/post/${POST}`, `/book/${BOOK_A}`])

    const signals = parseDiscussionSignals(html)
    assert.equal(signals.posts, 1)
    assert.deepEqual(signals.books, [{ id: BOOK_A, count: 1 }])
    assert.ok(!JSON.stringify(signals).includes(USER_MARKER))
  })

  it('за лимитом запросов берутся следующие неиспользованные книги рейтинга', async () => {
    const ids = bookIds(12)
    const fetched = []
    const fetchImpl = async (url) => {
      const path = new URL(url).pathname
      if (path === '/discussions') return { ok: true, status: 200, text: async () => discussionsFor(ids) }
      if (path.startsWith('/book/')) {
        const id = path.slice('/book/'.length)
        fetched.push(id)
        return { ok: true, status: 200, text: async () => bookPage(`Книга ${id.slice(-2)}`, null, 2000) }
      }
      return { ok: true, status: 200, text: async () => '<section></section>' }
    }

    const usedIds = ids.slice(0, 10)
    const result = await collectSite({
      fetchImpl,
      now: NOW,
      bookFactLimit: 10,
      isBookUsed: (id) => usedIds.includes(id),
    })

    assert.deepEqual(fetched, ids.slice(10), 'запрашиваются только неиспользованные книги')
    assert.deepEqual(result.discussedBooks.map((book) => book.id), ids.slice(10))
    assert.equal(result.skippedUsedBooks, 10)
    assert.equal(result.bookFactRequests, 2)

    const candidates = buildCandidates({ news: [], books: result.discussedBooks, discussions: result.discussions, now: NOW })
    assert.equal(candidates[0].book.id, ids[10])
  })

  it('повреждённый rotation.json — fail-closed', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    const rotationPath = join(work, 'rotation.json')
    writeFileSync(rotationPath, '{broken json')
    const before = readFileSync(rotationPath, 'utf8')

    const result = runCli()

    assert.equal(result.status, 3, result.stdout)
    assert.match(result.stderr, /rotation\.json повреждён/)
    assert.equal(readFileSync(rotationPath, 'utf8'), before)
    assert.ok(!existsSync(join(work, 'runs')))
  })

  it('неверный формат rotation.json — тоже fail-closed', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'rotation.json'), JSON.stringify({ lastKind: 'video' }))
    const result = runCli()
    assert.equal(result.status, 3, result.stdout)
    assert.match(result.stderr, /rotation\.json имеет неверный формат/)
  })

  it('после инициализации пропажа used-topics.json останавливает прогон', () => {
    writeFixtures()
    assert.equal(runCli().status, 0)
    assert.ok(existsSync(join(work, 'initialized.json')))

    rmSync(join(work, 'used-topics.json'))
    const lost = runCli()

    assert.equal(lost.status, 4, lost.stdout)
    assert.match(lost.stderr, /история потеряна/)
  })

  it('после инициализации пропажа rotation.json тоже останавливает прогон', () => {
    writeFixtures()
    assert.equal(runCli().status, 0)

    rmSync(join(work, 'rotation.json'))
    const lost = runCli()

    assert.equal(lost.status, 4, lost.stdout)
    assert.match(lost.stderr, /история потеряна/)
  })

  it('CLI выбирает одиннадцатую книгу, когда первые десять уже использованы', () => {
    const ids = bookIds(12)
    mkdirSync(join(fixtures, 'book'), { recursive: true })
    writeFileSync(join(fixtures, 'news.html'), '<section></section>')
    writeFileSync(join(fixtures, 'books.html'), BOOKS_ONE_CARD)
    writeFileSync(join(fixtures, 'discussions.html'), discussionsFor(ids))
    for (const [index, id] of ids.entries()) writeFileSync(join(fixtures, 'book', `${id}.html`), bookPage(`Книга ${index + 1}`, null, 2000))

    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'used-topics.json'), JSON.stringify({ keys: ids.slice(0, 10).map(bookKey) }))
    writeFileSync(join(work, 'rotation.json'), JSON.stringify({ lastKind: 'book' }))

    const result = runCli()

    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.selected.source, `https://bukleb.ru/book/${ids[10]}`)
    assert.equal(summary.bookFacts.skippedUsedBooks, 10)
    assert.equal(summary.bookFacts.requests, 2)
  })
})

describe('20. Качество редактора (Phase 2D)', () => {
  const topic = {
    kind: 'book',
    key: 'a'.repeat(64),
    source: `https://bukleb.ru/book/${BOOK_A}`,
    book: { id: BOOK_A, title: 'Тихая книга', author: null, year: 1994 },
    mentions: 2,
  }

  it('parseSourceFacts берёт только проверяемые факты и решает, достаточно ли их', () => {
    const rich = '<meta property="og:site_name" content="«Литературная газета» – старейшее издание">'
      + '<meta property="og:article:published_time" content="2026-12-12T09:00:27+03:00">'
      + '<meta property="article:tag" content="книги">'
    const facts = parseSourceFacts(rich, { url: 'https://lgz.ru/article/x/' })
    assert.equal(facts.siteName, '«Литературная газета»')
    assert.equal(facts.publishedAt, '2026-12-12')
    assert.deepEqual(facts.keywords, ['книги'])
    assert.equal(facts.host, 'lgz.ru')
    assert.equal(facts.sufficient, true)

    assert.equal(parseSourceFacts('<html><body>текст</body></html>').sufficient, false)
  })

  it('финальный вопрос не повторяется в соседних прогонах', () => {
    const first = composePost(topic)
    const second = composePost(topic, { lastQuestionIndex: first.questionIndex })
    const third = composePost(topic, { lastQuestionIndex: second.questionIndex })
    assert.notEqual(second.questionIndex, first.questionIndex)
    assert.notEqual(second.question, first.question)
    assert.notEqual(third.questionIndex, second.questionIndex)
  })

  it('CLI сохраняет вопрос и не повторяет его в следующем прогоне', () => {
    writeFixtures()
    const first = JSON.parse(runCli().stdout)
    const second = JSON.parse(runCli().stdout)
    assert.ok(first.post.question)
    assert.notEqual(second.post.question, first.post.question)
    const rotation = JSON.parse(readFileSync(join(work, 'rotation.json'), 'utf8'))
    assert.equal(rotation.lastQuestionIndex, second.post.questionIndex)
  })

  it('недоступный первоисточник: новость пропускается, прогон продолжается', () => {
    writeFixtures()
    rmSync(join(fixtures, 'article'), { recursive: true, force: true })

    const result = runCli()

    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.selected.kind, 'book')
    assert.deepEqual(summary.newsSkipped.map((item) => item.reason), ['http_404'])
  })

  it('первоисточник без проверяемых фактов пропускается, а не додумывается', () => {
    writeFixtures()
    writeFileSync(join(fixtures, 'article', 'fresh-one.html'), '<html><body>без метаданных</body></html>')

    const result = runCli()

    const summary = JSON.parse(result.stdout)
    assert.equal(summary.selected.kind, 'book')
    assert.deepEqual(summary.newsSkipped.map((item) => item.reason), ['source_facts_insufficient'])
  })

  it('в итоговых текстах нет пользовательского контента и заголовка первоисточника', () => {
    writeFixtures()
    const runs = [JSON.parse(runCli().stdout), JSON.parse(runCli().stdout)]

    for (const run of runs) {
      const post = readFileSync(join(run.workDir, 'post.txt'), 'utf8')
      assert.ok(!post.includes(USER_MARKER))
      assert.ok(!post.includes('Свежий материал книжного издания'))
      assert.match(post, /https:\/\/bukleb\.ru\//)
    }
    assert.equal(runs[0].selected.kind, 'news')
    assert.equal(runs[1].selected.kind, 'book')

    // Новостной пост содержит только проверяемые факты первоисточника.
    const newsPost = readFileSync(join(runs[0].workDir, 'post.txt'), 'utf8')
    assert.match(newsPost, /«Литературная газета»/)
    assert.match(newsPost, /материал от \d{1,2} [а-я]+ \d{4}/u)
    assert.match(newsPost, /Темы материала: книги/)
  })

  it('некорректный lastQuestionIndex — fail-closed', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    const rotationPath = join(work, 'rotation.json')
    writeFileSync(rotationPath, JSON.stringify({ lastKind: 'news', lastQuestionIndex: 99 }))
    const before = readFileSync(rotationPath, 'utf8')

    const result = runCli()

    assert.equal(result.status, 3, result.stdout)
    assert.match(result.stderr, /lastQuestionIndex/)
    assert.equal(readFileSync(rotationPath, 'utf8'), before)
  })

  it('--post-file подставляет текст агента и проводит его через тот же гейт', () => {
    writeFixtures()
    const file = join(dir, 'agent-post.txt')
    writeFileSync(file, 'Оригинальный текст агента о книге.\n\nКаталог: https://bukleb.ru/books\n')

    const result = runCli(['--post-file', file, '--topic-key', sourceHash('https://lgz.ru/article/fresh-one')])

    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.post.claims.composedBy, 'agent')
    assert.match(readFileSync(join(summary.workDir, 'post.txt'), 'utf8'), /Оригинальный текст агента/)
  })
})

describe('21. Безопасный повтор заблокированного прогона (Phase 3B.1)', () => {
  const NEWS_SOURCE = 'https://lgz.ru/article/fresh-one'
  const writeAgentText = () => {
    const file = join(dir, 'agent-post.txt')
    writeFileSync(file, 'Текст агента о теме.\n\nКаталог: https://bukleb.ru/books\n')
    return file
  }
  const seedState = () => {
    mkdirSync(work, { recursive: true })
    const rotationPath = join(work, 'rotation.json')
    const rotation = `${JSON.stringify({ lastKind: 'news', lastQuestionIndex: 1, updatedAt: '2026-12-12T00:00:00.000Z' }, null, 2)}\n`
    writeFileSync(rotationPath, rotation)
    writeFileSync(join(work, 'used-topics.json'), `${JSON.stringify({ keys: [] }, null, 2)}\n`)
    writeFileSync(join(work, 'initialized.json'), `${JSON.stringify({ initializedAt: '2026-12-12T00:00:00.000Z', version: 1 }, null, 2)}\n`)
    return { rotationPath, rotation }
  }
  const seedPublishedStore = () => {
    const at = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const draft = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      platform: 'telegram',
      text: 'Прежний пост\n\nhttps://bukleb.ru/books',
      target: '@bukleb',
      status: 'published',
      createdAt: at,
      publishedAt: at,
    }
    mkdirSync(join(store, 'drafts'), { recursive: true })
    writeFileSync(join(store, 'drafts', `${draft.id}.json`), JSON.stringify(draft, null, 2))
    writeFileSync(join(store, 'journal.jsonl'), `${JSON.stringify({ op: 'publish_result', draftId: draft.id, outcome: 'published', at })}\n`)
  }

  it('блокирующая причина (минимальный интервал) не меняет ротацию и список тем', () => {
    writeFixtures()
    seedPublishedStore()
    const { rotationPath, rotation } = seedState()
    const usedBefore = readFileSync(join(work, 'used-topics.json'), 'utf8')

    const result = runCli()

    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.ok(summary.policyReasons.includes('min_interval_not_reached'), JSON.stringify(summary.decision))
    assert.equal(summary.stateUnchanged, true)
    assert.equal(summary.topicMarkedUsed, false)
    assert.equal(readFileSync(rotationPath, 'utf8'), rotation, 'rotation.json не должен меняться')
    assert.equal(readFileSync(join(work, 'used-topics.json'), 'utf8'), usedBefore)
  })

  it('--post-file без --topic-key останавливает прогон без артефактов', () => {
    writeFixtures()
    const file = writeAgentText()

    const result = runCli(['--post-file', file])

    assert.equal(result.status, 5, result.stdout)
    assert.match(result.stderr, /--topic-key/)
    assert.ok(!existsSync(join(work, 'runs')))
  })

  it('--post-file с чужим --topic-key останавливает прогон', () => {
    writeFixtures()
    const file = writeAgentText()

    const result = runCli(['--post-file', file, '--topic-key', 'f'.repeat(64)])

    assert.equal(result.status, 5, result.stdout)
    assert.match(result.stderr, /не найдена среди кандидатов/)
    assert.ok(!existsSync(join(work, 'runs')))
  })

  it('--topic-key уже использованной темы останавливает прогон', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'used-topics.json'), JSON.stringify({ keys: [sourceHash(NEWS_SOURCE)] }))
    const file = writeAgentText()

    const result = runCli(['--post-file', file, '--topic-key', sourceHash(NEWS_SOURCE)])

    assert.equal(result.status, 5, result.stdout)
    assert.match(result.stderr, /уже использована/)
    assert.ok(!existsSync(join(work, 'runs')))
  })

  it('--topic-key привязывает текст агента к указанной теме', () => {
    writeFixtures()
    const file = writeAgentText()
    const key = sourceHash(NEWS_SOURCE)

    const result = runCli(['--post-file', file, '--topic-key', key])

    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.topicKeyBound, true)
    assert.equal(summary.selected.key, key)
    assert.equal(summary.decision.code, 'dry_run')
    const candidate = JSON.parse(readFileSync(join(summary.workDir, 'candidate.json'), 'utf8'))
    assert.equal(candidate.topic.key, key)
    assert.equal(candidate.topic.source, NEWS_SOURCE)
  })
})

describe('23. Режим планирования --plan-only (Phase 4A)', () => {
  const agentText = () => {
    const file = join(dir, 'agent-post.txt')
    writeFileSync(file, 'Оригинальный текст агента по теме.\n\nЛента: https://bukleb.ru/news\n')
    return file
  }

  it('выбирает тему, сохраняет кандидата и не трогает состояние', () => {
    writeFixtures()

    const result = runCli(['--plan-only'])

    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.planOnly, true)
    assert.equal(summary.stateUnchanged, true)
    assert.equal(summary.decision, null)
    assert.ok(summary.selected.key)

    const candidate = JSON.parse(readFileSync(join(summary.workDir, 'candidate.json'), 'utf8'))
    assert.equal(candidate.topic.key, summary.selected.key)
    assert.equal(summary.topicKeyForPost, summary.selected.key)
    assert.ok(!existsSync(join(summary.workDir, 'decision.json')), 'гейт не запускается')
    assert.ok(!existsSync(join(work, 'rotation.json')))
    assert.ok(!existsSync(join(work, 'used-topics.json')))
    assert.ok(!existsSync(join(work, 'initialized.json')))
  })

  it('не меняет уже существующее состояние', () => {
    writeFixtures()
    mkdirSync(work, { recursive: true })
    const rotation = `${JSON.stringify({ lastKind: 'book', lastQuestionIndex: 2, updatedAt: '2026-12-12T00:00:00.000Z' }, null, 2)}\n`
    const used = `${JSON.stringify({ keys: ['abc'] }, null, 2)}\n`
    const marker = `${JSON.stringify({ initializedAt: '2026-12-12T00:00:00.000Z', version: 1 }, null, 2)}\n`
    writeFileSync(join(work, 'rotation.json'), rotation)
    writeFileSync(join(work, 'used-topics.json'), used)
    writeFileSync(join(work, 'initialized.json'), marker)

    const result = runCli(['--plan-only'])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(work, 'rotation.json'), 'utf8'), rotation)
    assert.equal(readFileSync(join(work, 'used-topics.json'), 'utf8'), used)
    assert.equal(readFileSync(join(work, 'initialized.json'), 'utf8'), marker)
  })

  it('ключ темы из плана принимается последующим --post-file --topic-key', () => {
    writeFixtures()
    const plan = JSON.parse(runCli(['--plan-only']).stdout)

    const result = runCli(['--post-file', agentText(), '--topic-key', plan.selected.key])

    assert.equal(result.status, 0, result.stderr)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.topicKeyBound, true)
    assert.equal(summary.selected.key, plan.selected.key)
    assert.equal(summary.decision.code, 'dry_run')
    assert.equal(summary.topicMarkedUsed, true)
  })

  it('недоступные источники в plan-only дают код 2 без кандидата', () => {
    mkdirSync(fixtures, { recursive: true })

    const result = runCli(['--plan-only'])

    assert.equal(result.status, 2, result.stderr)
    assert.equal(JSON.parse(result.stdout).selected, null)
  })

  it('--plan-only несовместим с --post-file', () => {
    writeFixtures()

    const result = runCli(['--plan-only', '--post-file', agentText()])

    assert.equal(result.status, 2, result.stdout)
    assert.match(result.stderr, /--plan-only несовместим/)
  })
})
