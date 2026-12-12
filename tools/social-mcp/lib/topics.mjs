// Отбор одной темы и сборка оригинального текста поста.
//
// Ограничения: не более одной темы за прогон, только свежие даты, только
// проверяемый первоисточник, без повторов уже использованных тем. В тексте
// поста нет чужих формулировок: используются библиографические факты каталога,
// имя домена первоисточника и собственные шаблонные фразы проекта.
import { sourceHash } from './gate.mjs'

export const FRESH_DAYS = 3
export const MAX_TOPICS_PER_RUN = 1
export const SITE_BASE = 'https://bukleb.ru'

const NEWS_FRAMES = [
  'Книжная лента за сутки: в «Хлеба и букв» появился свежий материал из книжных изданий.',
  'Свежее в книжной ленте «Хлеба и букв» — один новый материал от профильного издания.',
]
const BOOK_FRAMES = [
  'Если выбираете, что почитать: в каталоге есть книга, вокруг которой уже идёт разговор.',
  'В каталоге «Хлеба и букв» есть книга, которую читатели обсуждают чаще других.',
]
const QUESTIONS = [
  'Что для вас важнее при выборе книги — тема, автор или рекомендация читателя?',
  'А вы уже читали что-то из этого — или только присматриваетесь?',
  'Какую книгу вы сейчас отложили «на потом» и почему?',
]

const pick = (list, key) => list[Number.parseInt(String(key).slice(0, 8), 16) % list.length]

export function buildCandidates({ news = [], books = [], discussions = null, now = new Date(), freshDays = FRESH_DAYS } = {}) {
  const booksById = new Map(books.map((book) => [book.id, book]))
  const candidates = []
  const window = freshDays * 24 * 60 * 60 * 1000

  for (const item of news) {
    const time = Date.parse(item.publishedAt ?? '')
    if (!Number.isFinite(time)) continue
    const age = now.getTime() - time
    if (age > window || age < -24 * 60 * 60 * 1000) continue
    candidates.push({
      kind: 'news',
      key: sourceHash(item.source),
      source: item.source,
      host: item.host,
      publisher: item.publisher || '',
      title: item.title,
      publishedAt: item.publishedAt,
      priority: 0,
    })
  }

  for (const signal of discussions?.books ?? []) {
    const book = booksById.get(signal.id)
    if (!book) continue
    candidates.push({
      kind: 'book',
      key: sourceHash(`${SITE_BASE}/book/${book.id}`),
      source: `${SITE_BASE}/book/${book.id}`,
      book,
      mentions: signal.count,
      priority: 1,
    })
  }

  candidates.sort((a, b) => a.priority - b.priority
    || (b.mentions ?? 0) - (a.mentions ?? 0)
    || String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? ''))
    || String(a.key).localeCompare(String(b.key)))
  return candidates
}

export function selectTopic({ candidates = [], used = [] } = {}) {
  const usedSet = new Set(used)
  const skipped = []
  for (const candidate of candidates) {
    if (usedSet.has(candidate.key)) {
      skipped.push({ key: candidate.key, reason: 'already_used' })
      continue
    }
    return { topic: candidate, skipped }
  }
  return { topic: null, skipped }
}

// Текст поста: только собственные формулировки, факты каталога и ссылка на
// канонический bukleb.ru. Заголовок внешнего материала в текст не попадает.
export function composePost(topic, { canonical = SITE_BASE } = {}) {
  const question = pick(QUESTIONS, topic.key)
  if (topic.kind === 'book') {
    const { book } = topic
    const author = book.author ? ` — ${book.author}` : ''
    const text = [
      pick(BOOK_FRAMES, topic.key),
      '',
      `«${book.title}»${author} — в каталоге «Хлеба и букв».`,
      '',
      `Каталог: ${topic.source}`,
      '',
      question,
    ].join('\n')
    return { text, link: topic.source, question }
  }

  const source = topic.host ? `Первоисточник — ${topic.host}: ссылка и дата видны в ленте.` : 'Первоисточник указан в ленте.'
  const text = [
    pick(NEWS_FRAMES, topic.key),
    '',
    source,
    'Чужие тексты мы не пересказываем и не копируем.',
    '',
    `Лента новостей: ${canonical}/news`,
    '',
    question,
  ].join('\n')
  return { text, link: `${canonical}/news`, question }
}
