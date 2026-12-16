// Сбор публичных сигналов сайта для сухого редактора Telegram.
//
// Что и почему так:
//   * /books догружает каталог через Supabase-RPC уже в браузере, поэтому в HTML
//     видна только первая страница (20 книг). Ограничение снято иначе: берём ID
//     обсуждаемых книг из агрегатов /discussions и запрашиваем по каждой книге
//     только её страницу — заголовок, автора и год.
//   * /discussions рендерит все одобренные обсуждения (в app/discussions/page.tsx
//     нет limit), поэтому агрегаты покрывают всю историю обсуждений; машинных
//     дат в разметке нет (`<time>`/`datetime` отсутствуют), поэтому временное
//     окно не измеряется и заявлять свежесть или «самую обсуждаемую» книгу нельзя.
//   * Пользовательские материалы не переносятся: из обсуждений читаются только
//     href-атрибуты (id постов, теги, id книг) и счётчики. Тексты постов,
//     заголовки и имена авторов не читаются и не сохраняются.
export const SITE_BASE = 'https://bukleb.ru'
export const SOURCES = { news: '/news', books: '/books', discussions: '/discussions' }

const MONTHS = { янв: 1, фев: 2, мар: 3, апр: 4, мая: 5, июн: 6, июл: 7, авг: 8, сен: 9, окт: 10, ноя: 11, дек: 12 }
const DATE_RE = /(\d{1,2})\s+(янв|фев|мар|апр|мая|июн|июл|авг|сен|окт|ноя|дек)[а-я]*\.?/i
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

export const stripTags = (html) => String(html ?? '')
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&laquo;|&raquo;/g, '"')
  .replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ')
  .trim()

// «12 дек.» без года: год выводится из текущей даты; будущее относится к
// прошлому году (новость декабря, прочитанная в январе).
export function parseDateToken(token, now = new Date()) {
  const match = DATE_RE.exec(String(token ?? ''))
  if (!match) return null
  const day = Number(match[1])
  const month = MONTHS[match[2].toLowerCase()]
  if (!day || !month) return null
  const guess = new Date(Date.UTC(now.getUTCFullYear(), month - 1, day))
  if (guess.getTime() - now.getTime() > 24 * 60 * 60 * 1000) guess.setUTCFullYear(now.getUTCFullYear() - 1)
  return guess.toISOString()
}

export function extractAnchors(html) {
  const anchors = []
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let match
  while ((match = re.exec(String(html ?? '')))) anchors.push({ href: match[1], inner: match[2] })
  return anchors
}

// Парсер только для обсуждений: захватывает исключительно значения href и не
// извлекает внутренний HTML ссылок. Исходный HTML страницы, разумеется,
// находится в памяти процесса; утверждается лишь то, что пользовательские
// тексты не становятся данными редактора — они не извлекаются, не сохраняются
// и не попадают в посты.
export function extractHrefs(html) {
  const hrefs = []
  const re = /<a\b[^>]*href="([^"]+)"/gi
  let match
  while ((match = re.exec(String(html ?? '')))) hrefs.push(match[1])
  return hrefs
}

// Внешние новости: только ссылки на чужие домены с заголовком и датой.
export function parseNews(html, { now = new Date(), base = SITE_BASE } = {}) {
  const ownHost = new URL(base).host.toLowerCase()
  const items = []
  const seen = new Set()
  for (const { href, inner } of extractAnchors(html)) {
    if (!/^https?:\/\//i.test(href)) continue
    let url
    try { url = new URL(href) } catch { continue }
    if (url.host.toLowerCase() === ownHost) continue
    const heading = /<h[12][^>]*>([\s\S]*?)<\/h[12]>/i.exec(inner)
    if (!heading) continue
    const title = stripTags(heading[1])
    if (title.length < 8) continue
    const text = stripTags(inner)
    const source = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
    if (seen.has(source)) continue
    seen.add(source)
    const dateMatch = DATE_RE.exec(text)
    const publisher = dateMatch
      ? text.slice(dateMatch.index + dateMatch[0].length).replace(/^[\s·|—-]+/, '').replace(/Читать[\s\S]*$/i, '').trim()
      : ''
    items.push({
      kind: 'news',
      title,
      source,
      host: url.host.toLowerCase(),
      publisher: publisher && publisher.length <= 60 && !/\d/.test(publisher) ? publisher : '',
      publishedAt: parseDateToken(text, now),
    })
  }
  return items
}

// Книги первой страницы каталога — резервный источник фактов.
export function parseBooks(html, { base = SITE_BASE } = {}) {
  const books = []
  const seen = new Set()
  const linkRe = new RegExp(`^/book/(${UUID})$`, 'i')
  for (const { href, inner } of extractAnchors(html)) {
    const match = linkRe.exec(href)
    if (!match) continue
    const id = match[1].toLowerCase()
    if (seen.has(id)) continue
    const aria = /aria-label="Обложка книги:\s*([^"]*)"/i.exec(inner)
    const titleDiv = /<div[^>]*class="[^"]*text-sm[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(inner)
    const title = stripTags(aria?.[1] ?? '') || stripTags(titleDiv?.[1] ?? '')
    if (!title) continue
    const rest = stripTags(inner).replace(title, ' ').replace(/\s+/g, ' ').trim()
    const raw = (rest.match(/^([^\d]{3,60}?)(?=\s*\d|\s*$)/) ?? [])[1]?.trim() ?? ''
    // Первая буква в карточке — заглавная буква обложки, а не часть имени.
    const author = raw.replace(/^[А-ЯЁA-Z]\s+/, '').trim()
    seen.add(id)
    books.push({ kind: 'book', id, title, author: author || null, year: null, source: `${base}/book/${id}` })
  }
  return books
}

const normalizeAuthor = (value) => {
  if (Array.isArray(value)) {
    const names = value.map((item) => normalizeAuthor(item)).filter(Boolean)
    return names.length ? [...new Set(names)].join(', ') : null
  }
  const raw = typeof value === 'string'
    ? value
    : (value && typeof value === 'object' && typeof value.name === 'string' ? value.name : null)
  if (!raw) return null
  const text = decodeEntities(stripTags(raw)).replace(/\s+/g, ' ').trim()
  if (!text || text.length > 80) return null
  if (/\d/.test(text) || /📅/.test(text)) return null
  if (/^(неизвестен|неизвестно|unknown|n\/a|—|-)$/i.test(text)) return null
  // Только похожий на имя текст: буквы, пробелы, инициалы, дефисы и запятые.
  if (!/^[\p{L}][\p{L}\s.'’,&()-]*$/u.test(text)) return null
  return text
}

const parseYear = (value) => {
  const match = /(?:^|\D)(1[0-9]{3}|20[0-9]{2})(?=\D|$)/.exec(String(value ?? ''))
  return match ? Number(match[1]) : null
}

// Структурированные данные страницы книги (schema.org/Book). Это проверяемый
// источник библиографических фактов; при его отсутствии используется явная
// разметка h1 + следующий элемент (автор) + год. Ничего не угадываем: если
// автор не подтверждён, возвращается null.
function findBookJsonLd(html) {
  const source = String(html ?? '')
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match
  while ((match = re.exec(source))) {
    let parsed
    try { parsed = JSON.parse(match[1]) } catch { continue }
    const items = Array.isArray(parsed) ? parsed : [parsed]
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const type = Array.isArray(item['@type']) ? item['@type'] : [item['@type']]
      if (type.includes('Book')) return item
    }
  }
  return null
}

// Библиографические факты со страницы книги: заголовок, автор, год.
// Аннотации, отзывы и любые пользовательские тексты не читаются.
export function parseBookFacts(html) {
  const source = String(html ?? '')
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(source)
  const h1Title = h1 ? stripTags(h1[1]) : ''
  const ld = findBookJsonLd(source)
  const ldTitle = ld && typeof ld.name === 'string' ? stripTags(ld.name) : ''
  const title = ldTitle || h1Title
  if (!title) return null

  let author = normalizeAuthor(ld?.author)
  if (!author && h1) {
    const afterH1 = source.slice(h1.index + h1[0].length)
    const candidate = /^(?:\s|<!--[\s\S]*?-->)*<(p|div)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(afterH1)
    if (candidate) {
      const text = stripTags(candidate[2])
      // Год (📅 1996) — не автор; пустой/служебный элемент тоже.
      if (!/📅/.test(candidate[2]) && !/^\d{4}$/.test(text)) author = normalizeAuthor(text)
    }
  }

  let year = parseYear(ld?.datePublished)
  if (!year) {
    const text = stripTags(source)
    const at = text.indexOf(title)
    const tail = at === -1 ? text : text.slice(at + title.length)
    year = parseYear(tail)
  }

  return { title, author: author || null, year }
}

// Обсуждения: агрегаты по карточкам. Из каждой карточки читаются только
// значения href, поэтому пользовательские тексты не извлекаются в данные
// редактора: они не сохраняются и не публикуются.
export function parseDiscussionSignals(html) {
  const source = String(html ?? '')
  const cards = source.includes('<article') ? source.split(/<article\b/i).slice(1) : [source]
  const posts = new Set()
  const tags = new Set()
  const mentions = new Map()

  for (const card of cards) {
    const postIds = []
    const bookIds = []
    for (const href of extractHrefs(card)) {
      const post = new RegExp(`^/post/(${UUID})$`, 'i').exec(href)
      if (post) { postIds.push(post[1].toLowerCase()); continue }
      const tag = /^\/tag\/([^/?#]+)$/.exec(href)
      if (tag) { tags.add(decodeURIComponent(tag[1])); continue }
      const book = new RegExp(`^/book/(${UUID})$`, 'i').exec(href)
      if (book) bookIds.push(book[1].toLowerCase())
    }
    for (const id of postIds) posts.add(id)
    // Книга считается упомянутой в обсуждении один раз, даже если ссылок несколько.
    for (const id of new Set(bookIds)) mentions.set(id, (mentions.get(id) ?? 0) + 1)
  }

  return {
    posts: posts.size,
    tags: [...tags].sort(),
    books: [...mentions.entries()].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
    // Реальный охват агрегатов: все одобренные обсуждения, без машинных дат.
    coverage: { scope: 'all_approved_discussions', dated: false, windowDays: null },
  }
}

// Факты по конкретным книгам: по одной странице на книгу, только библиография.
export async function collectBookFacts(ids, { fetchImpl = globalThis.fetch, base = SITE_BASE, timeoutMs = 15000, limit = 10 } = {}) {
  const books = []
  const errors = []
  for (const id of [...new Set(ids)].slice(0, limit)) {
    if (!new RegExp(`^${UUID}$`, 'i').test(id)) {
      errors.push({ source: `book:${id}`, reason: 'invalid_book_id' })
      continue
    }
    try {
      const response = await fetchImpl(`${base}/book/${id}`, {
        headers: { accept: 'text/html' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response?.ok) {
        errors.push({ source: `book:${id}`, reason: `http_${response?.status ?? 'unknown'}` })
        continue
      }
      const facts = parseBookFacts(await response.text())
      if (!facts) {
        errors.push({ source: `book:${id}`, reason: 'book_facts_missing' })
        continue
      }
      books.push({ kind: 'book', id, title: facts.title, author: facts.author, year: facts.year, source: `${base}/book/${id}` })
    } catch (error) {
      errors.push({ source: `book:${id}`, reason: error?.cause?.code ?? error?.code ?? error?.name ?? 'fetch_failed' })
    }
  }
  return { books, errors }
}

// Проверяемые факты о первоисточнике: издание, дата публикации, рубрика и теги.
// Текст статьи, её заголовок и описания не используются как материал поста —
// из описания берётся только сам факт его наличия.
const decodeEntities = (value) => String(value ?? '')
  .replace(/&quot;/g, '"')
  .replace(/&#0?39;|&apos;/g, "'")
  .replace(/&laquo;|&raquo;/g, '"')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')
  .trim()

const metaContent = (html, name) => {
  const source = String(html ?? '')
  const patterns = [
    new RegExp(`<meta[^>]*(?:property|name)="${name}"[^>]*content="([^"]*)"`, 'i'),
    new RegExp(`<meta[^>]*content="([^"]*)"[^>]*(?:property|name)="${name}"`, 'i'),
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(source)
    if (match) return decodeEntities(match[1])
  }
  return ''
}

export function parseSourceFacts(html, { url = '' } = {}) {
  const siteRaw = metaContent(html, 'og:site_name')
  // «Литературная газета» – старейшее издание → оставляем только название.
  const siteName = siteRaw.split(/\s[–—-]\s/)[0].trim()
  const publishedRaw = metaContent(html, 'og:article:published_time') || metaContent(html, 'article:published_time')
  const time = Date.parse(publishedRaw)
  const publishedAt = Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null
  const section = metaContent(html, 'og:article:section') || metaContent(html, 'article:section')
  const tags = [
    ...String(html ?? '').matchAll(/<meta[^>]*(?:property|name)="(?:og:)?article:tag"[^>]*content="([^"]*)"/gi),
  ].map((match) => decodeEntities(match[1])).filter(Boolean)
  const keywordMeta = metaContent(html, 'keywords')
  const keywords = [...new Set([...tags, ...keywordMeta.split(',').map((item) => item.trim())].filter(Boolean))].slice(0, 6)
  const hasDescription = Boolean(metaContent(html, 'og:description') || metaContent(html, 'description'))

  return {
    url,
    host: url ? (() => { try { return new URL(url).host.toLowerCase() } catch { return '' } })() : '',
    siteName: siteName || null,
    publishedAt,
    section: section || null,
    keywords,
    hasDescription,
    // Фактов достаточно, только если источник опознан и есть дата или тема.
    sufficient: Boolean(siteName) && Boolean(publishedAt || section || keywords.length),
  }
}

export async function collectSourceFacts(url, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response?.ok) return { facts: null, error: { source: url, reason: `http_${response?.status ?? 'unknown'}` } }
    const facts = parseSourceFacts(await response.text(), { url })
    if (!facts.sufficient) return { facts, error: { source: url, reason: 'source_facts_insufficient' } }
    return { facts, error: null }
  } catch (error) {
    return { facts: null, error: { source: url, reason: error?.cause?.code ?? error?.code ?? error?.name ?? 'fetch_failed' } }
  }
}

export async function collectSite({
  fetchImpl = globalThis.fetch,
  base = SITE_BASE,
  now = new Date(),
  timeoutMs = 15000,
  sources = SOURCES,
  bookFactLimit = 10,
  isBookUsed = () => false,
} = {}) {
  const result = {
    news: [],
    books: [],
    discussedBooks: [],
    discussions: { posts: 0, tags: [], books: [], coverage: { scope: 'all_approved_discussions', dated: false, windowDays: null } },
    errors: [],
  }
  const load = async (key, path) => {
    try {
      const response = await fetchImpl(`${base}${path}`, {
        headers: { accept: 'text/html' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response?.ok) {
        result.errors.push({ source: key, reason: `http_${response?.status ?? 'unknown'}` })
        return null
      }
      return await response.text()
    } catch (error) {
      result.errors.push({ source: key, reason: error?.cause?.code ?? error?.code ?? error?.name ?? 'fetch_failed' })
      return null
    }
  }

  const newsHtml = await load('news', sources.news)
  if (newsHtml) result.news = parseNews(newsHtml, { now, base })

  const booksHtml = await load('books', sources.books)
  if (booksHtml) result.books = parseBooks(booksHtml, { base })

  const discussionsHtml = await load('discussions', sources.discussions)
  if (discussionsHtml) result.discussions = parseDiscussionSignals(discussionsHtml)

  // Факты запрашиваются только по неиспользованным книгам и не больше
  // bookFactLimit запросов за прогон: следующая порция рейтинга берётся в
  // следующем прогоне, а не первые десять книг списка каждый раз.
  const bookIds = result.discussions.books.map((item) => item.id).filter((id) => !isBookUsed(id))
  const discussed = await collectBookFacts(bookIds, { fetchImpl, base, timeoutMs, limit: bookFactLimit })
  result.discussedBooks = discussed.books
  result.bookFactRequests = Math.min(bookIds.length, bookFactLimit)
  result.skippedUsedBooks = result.discussions.books.length - bookIds.length
  result.errors.push(...discussed.errors)
  return result
}
