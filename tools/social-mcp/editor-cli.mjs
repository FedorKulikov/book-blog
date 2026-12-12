#!/usr/bin/env node
// Сухой редактор Telegram @bukleb (Phase 2A).
//
// Сбор → отбор → оригинальный пост → gate в dry-run → артефакты.
// Публикации нет: draft_create и publish_draft не вызываются, publish-флаги не
// включаются, в журнал MCP ничего не пишется (гейт вызывается как модуль).
//
// Артефакты кладутся в рабочую папку вне репозитория:
//   <work-dir>/runs/<UTC-время>/candidate.json | post.txt | decision.json | run.json
//   <work-dir>/used-topics.json — ключи уже использованных тем.
//
// Коды выхода: 0 — тема найдена и решение гейта записано, 1 — свежей темы нет,
// 2 — рабочая папка внутри репозитория или недоступны все источники.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { collectSite } from './lib/collect.mjs'
import { buildCandidates, composePost, selectTopic } from './lib/topics.mjs'
import { evaluate } from './lib/gate.mjs'

const argv = process.argv.slice(2)
const valueOf = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? null : (argv[index + 1] ?? null)
}

const workRoot = resolve(valueOf('--work-dir') ?? process.env.SOCIAL_DRY_RUN_DIR ?? join(homedir(), '.dsh', 'smm-dry-run'))
const cwd = resolve(process.cwd())
if (workRoot === cwd || workRoot.startsWith(cwd + sep)) {
  process.stderr.write('editor-cli: рабочая папка должна быть вне репозитория\n')
  process.exit(2)
}

const freshDays = Number(valueOf('--fresh-days') ?? 3)
const fixturesDir = valueOf('--fixtures')
// Офлайн-прогон на фикстурах: проверка доступности ссылок отключается, иначе
// тесты зависели бы от сети.
const checkLinks = !argv.includes('--no-link-check')

// Офлайн-режим: те же три страницы, но из файлов news.html/books.html/discussions.html.
const fixtureFetch = (dir) => async (url) => {
  const file = join(dir, `${new URL(url).pathname.replace(/^\//, '')}.html`)
  if (!existsSync(file)) return { ok: false, status: 404, text: async () => '' }
  return { ok: true, status: 200, text: async () => readFileSync(file, 'utf8') }
}

const runId = new Date().toISOString().replace(/[:.]/g, '-')
const runDir = join(workRoot, 'runs', runId)
mkdirSync(runDir, { recursive: true })

const usedFile = join(workRoot, 'used-topics.json')
let used = []
let usedCorrupted = false
if (existsSync(usedFile)) {
  try {
    const parsed = JSON.parse(readFileSync(usedFile, 'utf8'))
    used = Array.isArray(parsed?.keys) ? parsed.keys : []
  } catch {
    // Повреждённый список тем не должен ронять прогон: работаем как с пустым.
    usedCorrupted = true
  }
}

const now = new Date()
const collected = await collectSite({
  fetchImpl: fixturesDir ? fixtureFetch(resolve(fixturesDir)) : globalThis.fetch,
  now,
})
const candidates = buildCandidates({ ...collected, now, freshDays })
const { topic, skipped } = selectTopic({ candidates, used })

const summary = {
  runId,
  workDir: runDir,
  fixtures: fixturesDir ? resolve(fixturesDir) : null,
  dryRun: true,
  linkCheck: checkLinks,
  sources: {
    news: collected.news.length,
    books: collected.books.length,
    discussions: collected.discussions,
  },
  sourceErrors: collected.errors,
  candidates: candidates.length,
  skipped,
  usedTopicsCorrupted: usedCorrupted,
  selected: topic
    ? { kind: topic.kind, key: topic.key, source: topic.source, host: topic.host ?? null, publishedAt: topic.publishedAt ?? null }
    : null,
  decision: null,
  post: null,
}

let exitCode = 1
if (collected.errors.length >= 3) {
  exitCode = 2
} else if (topic) {
  const composed = composePost(topic)
  const decision = await evaluate({ text: composed.text, source: topic.source, dryRun: true, checkLinks })

  writeFileSync(join(runDir, 'candidate.json'), JSON.stringify({ topic, considered: candidates }, null, 2))
  writeFileSync(join(runDir, 'post.txt'), `${composed.text}\n`)
  writeFileSync(join(runDir, 'decision.json'), JSON.stringify(decision, null, 2))

  summary.decision = { allowed: decision.allowed, code: decision.code, reasons: decision.reasons }
  summary.post = { link: composed.link, length: composed.text.length, question: composed.question }

  // Тема считается использованной, если единственная причина отказа — dry-run.
  const policyReasons = decision.reasons.filter((reason) => reason !== 'dry_run')
  if (policyReasons.length === 0) {
    writeFileSync(usedFile, JSON.stringify({ keys: [...new Set([...used, topic.key])].sort(), updatedAt: now.toISOString() }, null, 2))
    summary.topicMarkedUsed = true
  } else {
    summary.topicMarkedUsed = false
    summary.policyReasons = policyReasons
  }
  exitCode = 0
}

writeFileSync(join(runDir, 'run.json'), JSON.stringify(summary, null, 2))
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
process.exit(exitCode)
