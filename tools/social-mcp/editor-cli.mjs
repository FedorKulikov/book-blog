#!/usr/bin/env node
// Сухой редактор Telegram @bukleb (Phase 2A/2B).
//
// Сбор → отбор → оригинальный пост → gate в dry-run → артефакты.
// Публикации нет: draft_create и publish_draft не вызываются, publish-флаги не
// включаются, в журнал MCP ничего не пишется (гейт вызывается как модуль).
//
// Артефакты кладутся в рабочую папку вне репозитория:
//   <work-dir>/runs/<UTC-время>/candidate.json | post.txt | decision.json | run.json
//   <work-dir>/used-topics.json — ключи уже использованных тем;
//   <work-dir>/rotation.json    — тип темы прошлого прогона (ротация news/book).
//
// Коды выхода: 0 — тема найдена и решение гейта записано, 1 — свежей темы нет,
// 2 — рабочая папка внутри репозитория или недоступны все источники,
// 3 — used-topics.json повреждён (fail-closed: ничего не выбираем и не пишем).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { collectSite, collectSourceFacts } from './lib/collect.mjs'
import { KIND_ORDER, QUESTIONS, SITE_BASE, buildCandidates, composePost, selectTopic } from './lib/topics.mjs'
import { evaluate, sourceHash } from './lib/gate.mjs'

const argv = process.argv.slice(2)
const valueOf = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? null : (argv[index + 1] ?? null)
}

function fail(message, code) {
  process.stderr.write(`editor-cli: ${message}\n`)
  process.exit(code)
}

const workRoot = resolve(valueOf('--work-dir') ?? process.env.SOCIAL_DRY_RUN_DIR ?? join(homedir(), '.dsh', 'smm-dry-run'))
const cwd = resolve(process.cwd())
if (workRoot === cwd || workRoot.startsWith(cwd + sep)) {
  fail('рабочая папка должна быть вне репозитория', 2)
}

const freshDays = Number(valueOf('--fresh-days') ?? 3)
const fixturesDir = valueOf('--fixtures')
// Офлайн-прогон на фикстурах: проверка доступности ссылок отключается, иначе
// тесты зависели бы от сети.
const checkLinks = !argv.includes('--no-link-check')
const bookFactLimit = Number(valueOf('--book-fact-limit') ?? 10)
const postFile = valueOf('--post-file')
const topicKey = valueOf('--topic-key')
// Режим планирования: собрать источники и выбрать тему, но не запускать гейт и
// не трогать состояние (used-topics.json, rotation.json, initialized.json).
const planOnly = argv.includes('--plan-only')
if (planOnly && (postFile || topicKey)) {
  fail('--plan-only несовместим с --post-file/--topic-key: план и публикация текста — разные шаги', 2)
}
// Текст агента применяется только к явно указанной теме: без ключа прогон
// останавливается, чтобы текст не «прилип» к случайной теме ротации.
if (postFile && !topicKey) {
  fail('--post-file требует --topic-key: текст нельзя применить к произвольной теме — прогон остановлен', 5)
}

// Маркер инициализации: после первого успешного прогона хранилище считается
// созданным, и пропажа любого файла состояния означает потерю истории — это
// остановка, а не сброс счётчиков и не повтор уже использованных тем.
const usedFile = join(workRoot, 'used-topics.json')
const rotationFile = join(workRoot, 'rotation.json')
const markerFile = join(workRoot, 'initialized.json')
if (existsSync(markerFile) && (!existsSync(usedFile) || !existsSync(rotationFile))) {
  fail('хранилище инициализировано, но файл состояния пропал (used-topics.json или rotation.json): история потеряна, прогон остановлен', 4)
}

// Fail-closed: повреждённый список использованных тем нельзя трактовать как
// пустой — иначе возможен повтор темы. Ничего не выбираем, не пишем, выходим.
let used = []
if (existsSync(usedFile)) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(usedFile, 'utf8'))
  } catch (error) {
    fail(`used-topics.json повреждён (${error?.message ?? 'не разбирается'}) — прогон остановлен, файл не изменён`, 3)
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys) || parsed.keys.some((key) => typeof key !== 'string')) {
    fail('used-topics.json имеет неверный формат (ожидается {"keys": ["..."]}) — прогон остановлен, файл не изменён', 3)
  }
  used = parsed.keys
}

// Ротация тоже fail-closed: повреждённое состояние нельзя молча считать
// отсутствующим, иначе чередование типов ломается незаметно.
let lastKind = null
let lastQuestionIndex = null
if (existsSync(rotationFile)) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(rotationFile, 'utf8'))
  } catch (error) {
    fail(`rotation.json повреждён (${error?.message ?? 'не разбирается'}) — прогон остановлен, файл не изменён`, 3)
  }
  if (!parsed || typeof parsed !== 'object' || !KIND_ORDER.includes(parsed.lastKind)) {
    fail('rotation.json имеет неверный формат (ожидается {"lastKind": "news|book"}) — прогон остановлен, файл не изменён', 3)
  }
  lastKind = parsed.lastKind
  if (parsed.lastQuestionIndex !== undefined && parsed.lastQuestionIndex !== null) {
    if (!Number.isInteger(parsed.lastQuestionIndex) || parsed.lastQuestionIndex < 0 || parsed.lastQuestionIndex >= QUESTIONS.length) {
      fail('rotation.json: lastQuestionIndex должен быть целым числом в диапазоне вопросов — прогон остановлен, файл не изменён', 3)
    }
    lastQuestionIndex = parsed.lastQuestionIndex
  }
}

const usedSet = new Set(used)
const bookKey = (id) => sourceHash(`${SITE_BASE}/book/${id}`)

const runId = new Date().toISOString().replace(/[:.]/g, '-')
const runDir = join(workRoot, 'runs', runId)
// Каталог прогона создаётся только перед записью артефактов: fail-closed выходы
// не должны оставлять после себя ни файлов, ни следов в состоянии.
let runDirReady = false
const ensureRunDir = () => {
  if (!runDirReady) {
    mkdirSync(runDir, { recursive: true })
    runDirReady = true
  }
  return runDir
}

// Офлайн-режим: те же страницы, страницы книг и первоисточники из файлов
// <path>.html относительно каталога фикстур.
const fixtureFetch = (dir) => async (url) => {
  const path = new URL(url).pathname.replace(/^\//, '').replace(/\/+$/, '')
  const file = join(dir, `${path}.html`)
  if (!existsSync(file)) return { ok: false, status: 404, text: async () => '' }
  return { ok: true, status: 200, text: async () => readFileSync(file, 'utf8') }
}

const fetchImpl = fixturesDir ? fixtureFetch(resolve(fixturesDir)) : globalThis.fetch
const now = new Date()
const collected = await collectSite({
  fetchImpl,
  now,
  bookFactLimit,
  isBookUsed: (id) => usedSet.has(bookKey(id)),
})

// Первоисточники: изучаем не больше newsFactLimit свежих новостей и оставляем
// только те, у которых фактов достаточно для честного поста. Новость без
// проверяемых фактов пропускается, а не додумывается.
const newsFactLimit = Number(valueOf('--news-fact-limit') ?? 2)
const freshNews = collected.news
  .filter((item) => {
    const time = Date.parse(item.publishedAt ?? '')
    const age = now.getTime() - time
    return Number.isFinite(time) && age <= freshDays * 24 * 60 * 60 * 1000 && age >= -24 * 60 * 60 * 1000
  })
  .sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)))
  .slice(0, newsFactLimit)

const newsSkipped = []
const newsWithFacts = []
for (const item of freshNews) {
  const { facts, error } = await collectSourceFacts(item.source, { fetchImpl })
  if (!facts?.sufficient) {
    newsSkipped.push({ source: item.source, reason: error?.reason ?? 'source_facts_insufficient' })
    continue
  }
  newsWithFacts.push({ ...item, facts })
}

// Факты о книгах берём со страниц книг по ID из агрегатов обсуждений;
// первая страница каталога остаётся резервным источником фактов.
const factsById = new Map([...collected.books, ...collected.discussedBooks].map((book) => [book.id, book]))
const books = collected.discussions.books.map((item) => factsById.get(item.id)).filter(Boolean)

const candidates = buildCandidates({ news: newsWithFacts, books, discussions: collected.discussions, now, freshDays })
const selection = selectTopic({ candidates, used, lastKind })
let { topic, kind } = selection
const { skipped, order } = selection

// Привязка текста к конкретной теме: ключ обязан соответствовать существующему
// и ещё не использованному кандидату, иначе прогон останавливается без записей.
if (topicKey) {
  const bound = candidates.find((candidate) => candidate.key === topicKey)
  if (!bound) {
    fail('--topic-key: тема с таким ключом не найдена среди кандидатов (устаревший или неверный ключ) — прогон остановлен', 5)
  }
  if (usedSet.has(topicKey)) {
    fail('--topic-key: тема уже использована — прогон остановлен', 5)
  }
  topic = bound
  kind = bound.kind
}

const summary = {
  runId,
  workDir: runDir,
  fixtures: fixturesDir ? resolve(fixturesDir) : null,
  dryRun: true,
  linkCheck: checkLinks,
  sources: {
    news: collected.news.length,
    catalogPageBooks: collected.books.length,
    discussedBooks: collected.discussedBooks.length,
    discussions: collected.discussions,
  },
  sourceErrors: collected.errors,
  newsSkipped,
  candidates: candidates.length,
  candidatesByKind: KIND_ORDER.reduce((acc, item) => ({ ...acc, [item]: candidates.filter((candidate) => candidate.kind === item).length }), {}),
  rotation: { lastKind, order },
  bookFacts: { requests: collected.bookFactRequests, skippedUsedBooks: collected.skippedUsedBooks },
  skipped,
  usedTopics: used.length,
  topicKey: topicKey ?? null,
  topicKeyBound: Boolean(topicKey),
  selected: topic
    ? { kind: topic.kind, key: topic.key, source: topic.source, host: topic.host ?? null, publishedAt: topic.publishedAt ?? null, mentions: topic.mentions ?? null }
    : null,
  decision: null,
  post: null,
}

let exitCode = 1
if (collected.errors.filter((error) => ['news', 'books', 'discussions'].includes(error.source)).length >= 3) {
  exitCode = 2
} else if (planOnly && topic) {
  // План: сохраняем кандидата и его ключ, гейт не запускаем, состояние не меняем.
  ensureRunDir()
  writeFileSync(join(runDir, 'candidate.json'), JSON.stringify({ topic, considered: candidates }, null, 2))
  summary.planOnly = true
  summary.stateUnchanged = true
  summary.topicKeyForPost = topic.key
  exitCode = 0
} else if (!planOnly && topic) {
  // --post-file позволяет подставить текст, написанный агентом DSH (Phase 3):
  // он проходит тот же гейт и то же состояние, что и шаблонный текст.
  const composed = postFile
    ? {
      text: readFileSync(resolve(postFile), 'utf8').trim(),
      link: topic.source,
      question: null,
      questionIndex: null,
      claims: { composedBy: 'agent' },
    }
    : composePost(topic, { lastQuestionIndex })
  const decision = await evaluate({ text: composed.text, source: topic.source, dryRun: true, checkLinks })
  const policyReasons = decision.reasons.filter((reason) => reason !== 'dry_run')

  ensureRunDir()
  writeFileSync(join(runDir, 'candidate.json'), JSON.stringify({ topic, considered: candidates }, null, 2))
  writeFileSync(join(runDir, 'post.txt'), `${composed.text}\n`)
  writeFileSync(join(runDir, 'decision.json'), JSON.stringify(decision, null, 2))

  summary.decision = { allowed: decision.allowed, code: decision.code, reasons: decision.reasons }
  summary.post = { link: composed.link, length: composed.text.length, question: composed.question, questionIndex: composed.questionIndex, claims: composed.claims }

  // Состояние выбора (ротация типа и вопроса, список использованных тем) меняется
  // только при решении гейта без блокирующих причин. При min_interval_not_reached
  // и любых других отказах состояние остаётся прежним, чтобы повтор того же
  // текста шёл с той же темой и тем же вопросом.
  if (policyReasons.length === 0) {
    writeFileSync(rotationFile, JSON.stringify({
      lastKind: kind,
      lastQuestionIndex: composed.questionIndex ?? lastQuestionIndex,
      updatedAt: now.toISOString(),
    }, null, 2))
    writeFileSync(usedFile, JSON.stringify({ keys: [...new Set([...used, topic.key])].sort(), updatedAt: now.toISOString() }, null, 2))
    summary.topicMarkedUsed = true
  } else {
    summary.topicMarkedUsed = false
    summary.policyReasons = policyReasons
    summary.stateUnchanged = true
  }
  exitCode = 0
}

// Маркер инициализации появляется, когда оба файла состояния уже созданы:
// с этого момента их пропажа считается потерей истории. В режиме --plan-only
// состояние не трогаем вовсе.
if (!planOnly && existsSync(usedFile) && existsSync(rotationFile)) {
  writeFileSync(markerFile, JSON.stringify({ initializedAt: now.toISOString(), version: 1 }, null, 2))
}
summary.initialized = existsSync(markerFile)

writeFileSync(join(ensureRunDir(), 'run.json'), JSON.stringify(summary, null, 2))
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
process.exit(exitCode)
