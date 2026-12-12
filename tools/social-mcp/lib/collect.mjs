// Сбор публичных сигналов сайта для сухого редактора Telegram.
//
// Пользовательские материалы не переносятся: из /discussions берутся только
// агрегаты (число постов, теги, упомянутые книги) — тексты постов и имена
// авторов не читаются и не сохраняются вовсе. Заголовки внешних новостей
// сохраняются только как служебные метки кандидата и никогда не попадают в
// текст поста (см. lib/topics.mjs).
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

// Книги каталога: заголовок берётся из aria-label обложки, автор — из текста
// карточки после заголовка (до счётчиков).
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
    books.push({ kind: 'book', id, title, author: author || null, source: `${base}/book/${id}` })
  }
  return books
}

// Обсуждения: только агрегаты. Тексты постов, заголовки и имена авторов не
// читаются — берутся лишь ссылки и счётчики.
export function parseDiscussionSignals(html) {
  const posts = new Set()
  const tags = new Set()
  const books = new Map()
  for (const { href } of extractAnchors(html)) {
    const post = new RegExp(`^/post/(${UUID})$`, 'i').exec(href)
    if (post) { posts.add(post[1].toLowerCase()); continue }
    const tag = /^\/tag\/([^/?#]+)$/.exec(href)
    if (tag) { tags.add(decodeURIComponent(tag[1])); continue }
    const book = new RegExp(`^/book/(${UUID})$`, 'i').exec(href)
    if (book) {
      const id = book[1].toLowerCase()
      books.set(id, (books.get(id) ?? 0) + 1)
    }
  }
  return {
    posts: posts.size,
    tags: [...tags].sort(),
    books: [...books.entries()].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
  }
}

export async function collectSite({ fetchImpl = globalThis.fetch, base = SITE_BASE, now = new Date(), timeoutMs = 15000, sources = SOURCES } = {}) {
  const result = { news: [], books: [], discussions: { posts: 0, tags: [], books: [] }, errors: [] }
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
  return result
}
