// Отбор одной темы и сборка оригинального текста поста.
//
// Ограничения: не более одной темы за прогон, только свежие даты у новостей,
// только проверяемый первоисточник, без повторов уже использованных тем.
// Типы тем чередуются предсказуемо: свежая новость не вытесняет книжные темы
// навсегда, а книги ранжируются по числу упоминаний в обсуждениях.
//
// В тексте поста нет чужих формулировок: используются библиографические факты
// каталога, имя домена первоисточника и собственные шаблонные фразы проекта.
// Утверждения об активности книги делаются только по измеренному счётчику
// упоминаний: агрегаты обсуждений не содержат дат, поэтому «самая обсуждаемая»
// и «активно обсуждается» не пишутся никогда.
import { sourceHash } from './gate.mjs'

export const FRESH_DAYS = 3
export const MAX_TOPICS_PER_RUN = 1
export const SITE_BASE = 'https://bukleb.ru'
export const KIND_ORDER = ['news', 'book']

const NEWS_FRAMES = [
  'Книжная лента за сутки: в «Хлеба и букв» появился свежий материал из книжных изданий.',
  'Свежее в книжной ленте «Хлеба и букв» — один новый материал от профильного издания.',
]
const BOOK_FRAMES = [
  'Если выбираете, что почитать: в каталоге есть книга, которую стоит рассмотреть.',
  'Одна из книг каталога «Хлеба и букв» — для тех, кто выбирает следующее чтение.',
]
export const QUESTIONS = [
  'Что для вас важнее при выборе книги — тема, автор или рекомендация читателя?',
  'А вы уже читали что-то из этого — или только присматриваетесь?',
  'Какую книгу вы сейчас отложили «на потом» и почему?',
]

const pick = (list, key) => list[Number.parseInt(String(key).slice(0, 8), 16) % list.length]

// Финальный вопрос не повторяется в соседних прогонах: если выпал тот же
// индекс, берём следующий. lastQuestionIndex хранится в состоянии и переживает
// перезапуск процесса.
export function pickQuestion(key, lastQuestionIndex = null) {
  let index = Number.parseInt(String(key).slice(0, 8), 16) % QUESTIONS.length
  if (Number.isInteger(lastQuestionIndex) && lastQuestionIndex === index) index = (index + 1) % QUESTIONS.length
  return { index, text: QUESTIONS[index] }
}

const MONTHS_GENITIVE = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']

export const formatDateRu = (isoDate) => {
  const time = Date.parse(`${isoDate}T00:00:00Z`)
  if (!Number.isFinite(time)) return null
  const date = new Date(time)
  return `${date.getUTCDate()} ${MONTHS_GENITIVE[date.getUTCMonth()]} ${date.getUTCFullYear()}`
}

export function buildCandidates({ news = [], books = [], discussions = null, now = new Date(), freshDays = FRESH_DAYS } = {}) {
  const mentionsById = new Map((discussions?.books ?? []).map((item) => [item.id, item.count]))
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
      facts: item.facts ?? null,
    })
  }

  for (const book of books) {
    if (!book?.id) continue
    candidates.push({
      kind: 'book',
      key: sourceHash(`${SITE_BASE}/book/${book.id}`),
      source: `${SITE_BASE}/book/${book.id}`,
      book,
      mentions: mentionsById.get(book.id) ?? 0,
    })
  }

  return candidates
}

export function rankCandidates(candidates = [], kind) {
  return candidates.filter((candidate) => candidate.kind === kind).sort((a, b) => (kind === 'book'
    ? (b.mentions ?? 0) - (a.mentions ?? 0) || String(a.key).localeCompare(String(b.key))
    : String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')) || String(a.key).localeCompare(String(b.key))))
}

// Ротация типов: после новости приоритет у книги и наоборот. Первый прогон
// (состояния нет) начинает с новостей, потому что они чувствительны ко времени.
export function selectTopic({ candidates = [], used = [], lastKind = null } = {}) {
  const usedSet = new Set(used)
  const skipped = candidates
    .filter((candidate) => usedSet.has(candidate.key))
    .map((candidate) => ({ key: candidate.key, kind: candidate.kind, reason: 'already_used' }))
  const order = lastKind === 'news' ? ['book', 'news'] : ['news', 'book']

  for (const kind of order) {
    const pool = rankCandidates(candidates, kind).filter((candidate) => !usedSet.has(candidate.key))
    if (pool.length) return { topic: pool[0], kind, skipped, order }
  }
  return { topic: null, kind: null, skipped, order }
}

// Текст поста: собственные формулировки, факты каталога и ссылка на
// канонический bukleb.ru. Заголовок внешнего материала в текст не попадает.
// Счётчик mentions — число карточек обсуждений, в которых есть ссылка на книгу.
// В тексте не называем их отдельными обсуждениями: говорим об упоминаниях.
export function formatMentions(count) {
  if (!Number.isInteger(count) || count < 1) return null
  if (count === 1) return 'однажды'
  if (count === 2) return 'дважды'
  if (count === 3) return 'трижды'
  const lastTwo = count % 100
  const last = count % 10
  const word = last >= 2 && last <= 4 && !(lastTwo >= 12 && lastTwo <= 14) ? 'раза' : 'раз'
  return `${count} ${word}`
}

export function composePost(topic, { canonical = SITE_BASE, lastQuestionIndex = null } = {}) {
  const { index: questionIndex, text: question } = pickQuestion(topic.key, lastQuestionIndex)

  if (topic.kind === 'book') {
    const { book } = topic
    const author = book.author ? ` — ${book.author}` : ''
    const year = book.year ? `, ${book.year}` : ''
    const lines = [
      pick(BOOK_FRAMES, topic.key),
      '',
      `«${book.title}»${author}${year} — в каталоге «Хлеба и букв».`,
    ]
    // Только измеряемый факт: упоминания в обсуждениях, без приравнивания
    // их к числу отдельных обсуждений книги.
    const mentions = formatMentions(topic.mentions)
    if (mentions) lines.push('', `Книгу упоминали в обсуждениях ${mentions}.`)
    lines.push('', `Каталог: ${topic.source}`, '', question)
    return { text: lines.join('\n'), link: topic.source, question, questionIndex, claims: { mentions: topic.mentions } }
  }

  // Новостной пост строится только на проверяемых фактах первоисточника:
  // издание, дата публикации, рубрика и теги. Чужой заголовок, описание и
  // формулировки не используются, поэтому содержание не «пересказывается» —
  // детали остаются по ссылке у первоисточника.
  const facts = topic.facts ?? {}
  const date = facts.publishedAt ? formatDateRu(facts.publishedAt) : null
  const lines = [pick(NEWS_FRAMES, topic.key), '']
  lines.push(date ? `${facts.siteName} — материал от ${date}.` : `${facts.siteName} — новый материал.`)
  if (facts.section) lines.push(`Рубрика: ${facts.section}.`)
  if (facts.keywords?.length) lines.push(`Темы материала: ${facts.keywords.join(', ')}.`)
  lines.push(
    '',
    `Мы не пересказываем чужие тексты: детали — у первоисточника (${facts.host || topic.host}).`,
    '',
    `Лента новостей: ${canonical}/news`,
    '',
    question,
  )
  return {
    text: lines.join('\n'),
    link: `${canonical}/news`,
    question,
    questionIndex,
    claims: { site: facts.siteName ?? null, date: facts.publishedAt ?? null, keywords: facts.keywords ?? [] },
  }
}
