#!/usr/bin/env node
// CLI программного гейта Phase 1. Ничего не публикует: только решение и запись
// решения в существующий журнал MCP.
//
// Использование:
//   node gate-cli.mjs --source <url> --text-file <path> [--live] [--json]
//   node gate-cli.mjs --source <url> --text "<текст>" [--live]
//   node gate-cli.mjs --draft-id <uuid> [--source <url>] [--live]
//
// По умолчанию включён dry-run: решение всегда blocked, код выхода 1.
// Реальная отправка возможна только при --live, но и тогда её выполняет
// оркестратор, а не этот CLI.
//
// Коды выхода: 0 — allowed, 1 — blocked, 2 — ошибка использования.
import { readFileSync } from 'node:fs'
import { evaluate, recordDecision } from './lib/gate.mjs'
import { readDraft } from './lib/drafts.mjs'

const USAGE = [
  'gate-cli.mjs — независимая проверка перед публикацией в @bukleb',
  '',
  'Опции:',
  '  --text <строка>       текст поста',
  '  --text-file <путь>    файл с текстом поста',
  '  --draft-id <uuid>     взять текст и статус из существующего черновика',
  '  --source <url>        источник материала (для дедупликации)',
  '  --live                выключить dry-run (по умолчанию dry-run включён)',
  '  --no-link-check       не проверять доступность ссылок по сети',
  '  --json                печатать решение как JSON (по умолчанию)',
  '  --help                эта справка',
  '',
  'Коды выхода: 0 — allowed, 1 — blocked, 2 — ошибка использования.',
].join('\n')

const argv = process.argv.slice(2)
const has = (name) => argv.includes(name)
const valueOf = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? null : (argv[index + 1] ?? null)
}

function fail(message, code = 2) {
  process.stderr.write(`gate-cli: ${message}\n`)
  process.exit(code)
}

if (has('--help') || has('-h')) {
  process.stdout.write(USAGE + '\n')
  process.exit(0)
}

const draftId = valueOf('--draft-id')
const source = valueOf('--source') ?? ''
const dryRun = !has('--live')
let text = valueOf('--text')
let status = null
let hasImage = false

try {
  if (draftId) {
    const draft = readDraft(draftId)
    text = draft.text
    status = draft.status
    hasImage = Boolean(draft.imageStoredPath)
  } else if (valueOf('--text-file')) {
    text = readFileSync(valueOf('--text-file'), 'utf8')
  }
} catch (error) {
  fail(`не удалось прочитать исходные данные: ${error?.code ?? error?.message ?? error}`)
}

if (!text) fail('нужен --text, --text-file или --draft-id')

const decision = await evaluate({
  text,
  source,
  draftId,
  status,
  hasImage,
  dryRun,
  checkLinks: !has('--no-link-check'),
})

recordDecision(decision, { source, draftId })

process.stdout.write(JSON.stringify(decision, null, 2) + '\n')
process.exit(decision.allowed ? 0 : 1)
