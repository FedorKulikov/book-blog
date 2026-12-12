// Офлайн-тесты программного гейта: лимит 3/7 дней, дедупликация, состояния
// published/sending/unknown, запрет dry-run и журналирование решений.
// Реальная сеть не используется: проверка ссылок подменяется.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  contentHash, evaluate, normalizeSource, normalizeText, readJournalRecords, recordDecision, sourceHash,
} from '../lib/gate.mjs'

const LINK = 'https://bukleb.ru/books'
const TEXT = `Оригинальный редакционный пост\n\n${LINK}`
const okFetch = async () => ({ ok: true, status: 200 })

let dir = ''
const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()

const makeDraft = (over = {}) => ({
  id: over.id ?? randomUUID(),
  platform: 'telegram',
  text: over.text ?? TEXT,
  target: '@bukleb',
  status: over.status ?? 'published',
  createdAt: over.createdAt ?? daysAgo(1),
  ...(over.status === 'published' ? { publishedAt: over.publishedAt ?? daysAgo(1) } : {}),
  ...(over.status === 'sending' ? { sendingStartedAt: over.sendingStartedAt ?? daysAgo(1) } : {}),
  ...over,
})

const writeDraft = (draft) => {
  mkdirSync(join(dir, 'drafts'), { recursive: true })
  writeFileSync(join(dir, 'drafts', `${draft.id}.json`), JSON.stringify(draft, null, 2))
}

const writeJournal = (records) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'journal.jsonl'), records.map((record) => JSON.stringify(record) + '\n').join(''))
}

// Публикация всегда оставляет след в журнале (publish_result), поэтому тесты
// создают его вместе с черновиком: иначе магазин выглядит противоречивым.
const publish = (draft) => {
  writeDraft(draft)
  const file = join(dir, 'journal.jsonl')
  mkdirSync(dir, { recursive: true })
  const line = JSON.stringify({ op: 'publish_result', draftId: draft.id, outcome: draft.status, at: draft.publishedAt ?? draft.createdAt }) + '\n'
  writeFileSync(file, (existsSync(file) ? readFileSync(file, 'utf8') : '') + line)
  return draft
}

const judge = (options = {}) => evaluate({ text: TEXT, source: 'https://example.org/news/1', dryRun: false, fetchImpl: okFetch, checkLinks: false, ...options })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gate-'))
  process.env.SOCIAL_STATE_DIR = dir
})

afterEach(() => {
  delete process.env.SOCIAL_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

describe('11. Гейт публикации Telegram', () => {
  it('пустое хранилище и корректный пост: dry-run блокирует, --live разрешает', async () => {
    const blocked = await judge({ dryRun: true })
    assert.equal(blocked.allowed, false)
    assert.equal(blocked.code, 'dry_run')
    assert.deepEqual(blocked.reasons, ['dry_run'])

    const allowed = await judge({ dryRun: false })
    assert.equal(allowed.allowed, true)
    assert.equal(allowed.code, 'allowed')
  })

  it('лимит: третья публикация за 7 дней закрывает канал', async () => {
    for (const day of [1, 3, 6]) publish(makeDraft({ publishedAt: daysAgo(day), createdAt: daysAgo(day) }))
    const decision = await judge()
    assert.equal(decision.allowed, false)
    assert.equal(decision.code, 'weekly_limit_reached')
    assert.equal(decision.details.publishedInWindow, 3)
  })

  it('публикации старше 7 дней в лимит не входят', async () => {
    publish(makeDraft({ text: `Первый пост\n\n${LINK}`, publishedAt: daysAgo(1), createdAt: daysAgo(1) }))
    publish(makeDraft({ text: `Второй пост\n\n${LINK}`, publishedAt: daysAgo(2), createdAt: daysAgo(2) }))
    publish(makeDraft({ text: `Старый пост\n\n${LINK}`, publishedAt: daysAgo(10), createdAt: daysAgo(10) }))
    const decision = await judge()
    assert.equal(decision.allowed, true, JSON.stringify(decision.reasons))
    assert.equal(decision.details.publishedInWindow, 2)
  })

  it('дедупликация по нормализованному тексту', async () => {
    publish(makeDraft({ text: `Оригинальный   РЕДАКЦИОННЫЙ пост!\n\n${LINK}` }))
    const decision = await judge()
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('duplicate_text'), JSON.stringify(decision.reasons))
  })

  it('дедупликация по источнику переживает перезапуск (через журнал)', async () => {
    const draft = makeDraft()
    writeDraft(draft)
    writeJournal([{ op: 'gate_decision', draftId: draft.id, sourceHash: sourceHash('https://example.org/news/1'), at: daysAgo(1) }])
    const decision = await judge({ source: 'https://example.org/news/1?utm_source=telegram' })
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('duplicate_source'), JSON.stringify(decision.reasons))
  })

  it('другой текст и другой источник не считаются дублем', async () => {
    publish(makeDraft({ text: `Другой пост\n\nhttps://bukleb.ru/discussions` }))
    const decision = await judge({ text: TEXT, source: 'https://example.org/news/99' })
    assert.equal(decision.allowed, true, JSON.stringify(decision.reasons))
  })

  it('unknown или sending в истории блокирует новые публикации', async () => {
    publish(makeDraft({ status: 'unknown', createdAt: daysAgo(1) }))
    const decision = await judge()
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('pending_or_unknown_publication'))
  })

  it('повторная отправка своего черновика запрещена', async () => {
    const sending = await judge({ status: 'sending' })
    assert.equal(sending.code, 'publish_state_forbidden')
    const unknown = await judge({ status: 'unknown' })
    assert.equal(unknown.code, 'publish_state_forbidden')
    const published = await judge({ status: 'published' })
    assert.equal(published.code, 'already_published')
  })

  it('длина текста и требования к ссылке', async () => {
    const tooLong = await judge({ text: 'а'.repeat(4097) + '\n\n' + LINK })
    assert.ok(tooLong.reasons.includes('text_too_long'))

    const noLink = await judge({ text: 'Текст без ссылки' })
    assert.ok(noLink.reasons.includes('link_required'))

    const httpLink = await judge({ text: 'Текст\n\nhttp://bukleb.ru/books' })
    assert.ok(httpLink.reasons.includes('link_not_https'))
  })

  it('недоступная ссылка блокирует публикацию', async () => {
    const status500 = await judge({ checkLinks: true, fetchImpl: async () => ({ ok: false, status: 500 }) })
    assert.ok(status500.reasons.includes('link_unreachable'))
    assert.equal(status500.details.unreachableLinks.length, 1)

    const throws = await judge({ checkLinks: true, fetchImpl: async () => { throw new Error('fetch failed') } })
    assert.ok(throws.reasons.includes('link_unreachable'))
  })

  it('решение и причина отказа попадают в журнал без редакции хешей', async () => {
    publish(makeDraft({ publishedAt: daysAgo(1), createdAt: daysAgo(1) }))
    const decision = await judge()
    recordDecision(decision, { source: 'https://example.org/news/1', draftId: null })

    const last = readJournalRecords().at(-1)
    assert.equal(last.op, 'gate_decision')
    assert.equal(last.decision, 'blocked')
    assert.equal(last.code, decision.code)
    assert.deepEqual(last.reasons, decision.reasons)
    assert.ok(last.reasons.includes('duplicate_text'), JSON.stringify(last.reasons))
    assert.match(last.contentHash, /^[a-f0-9]{64}$/)
    assert.match(last.sourceHash, /^[a-f0-9]{64}$/)
    assert.notEqual(last.contentHash, '[redacted]')
  })

  it('нормализация текста и источника', () => {
    assert.equal(normalizeText(`Пост!\n\n${LINK}`), normalizeText('  пост   '))
    assert.equal(normalizeSource('https://Bukleb.RU/books/?utm=1#top'), 'https://bukleb.ru/books')
    assert.equal(normalizeSource('https://bukleb.ru/books'), 'https://bukleb.ru/books')
  })
})

describe('12. CLI гейта', () => {
  const cli = join(process.cwd(), 'gate-cli.mjs')
  const run = (args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, SOCIAL_STATE_DIR: dir },
  })

  it('по умолчанию dry-run: код выхода 1 и решение blocked', () => {
    const result = run(['--text', TEXT, '--source', 'https://example.org/news/1', '--no-link-check'])
    assert.equal(result.status, 1, result.stderr)
    const decision = JSON.parse(result.stdout)
    assert.equal(decision.allowed, false)
    assert.equal(decision.code, 'dry_run')
  })

  it('--live на чистом хранилище: код выхода 0', () => {
    const result = run(['--text', TEXT, '--source', 'https://example.org/news/1', '--no-link-check', '--live'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).allowed, true)
  })

  it('--live при исчерпанном лимите: код выхода 1 и причина в выводе', () => {
    for (const day of [1, 2, 3]) publish(makeDraft({ publishedAt: daysAgo(day), createdAt: daysAgo(day) }))
    const result = run(['--text', TEXT, '--source', 'https://example.org/news/2', '--no-link-check', '--live'])
    assert.equal(result.status, 1, result.stderr)
    assert.equal(JSON.parse(result.stdout).code, 'weekly_limit_reached')
  })

  it('CLI пишет решение в журнал', () => {
    run(['--text', TEXT, '--source', 'https://example.org/news/3', '--no-link-check'])
    const last = readJournalRecords().at(-1)
    assert.equal(last.op, 'gate_decision')
    assert.equal(last.dryRun, true)
  })
})

describe('13. История публикаций: слияние по draftId и защита от повторов', () => {
  const publishedDraft = (text, at) => publish(makeDraft({ text, status: 'published', publishedAt: at, createdAt: at }))

  it('один черновик с gate_decision и publish_result = ровно одна публикация', async () => {
    const at = daysAgo(2)
    const draft = publishedDraft(`Пост про книги\n\n${LINK}`, at)
    writeJournal([
      { op: 'draft_create', draftId: draft.id, platform: 'telegram', at },
      { op: 'gate_decision', draftId: draft.id, decision: 'allowed', code: 'allowed', sourceHash: sourceHash('https://example.org/news/1'), contentHash: contentHash(draft.text), at },
      { op: 'publish_result', draftId: draft.id, platform: 'telegram', outcome: 'published', externalId: 5, at },
    ])

    const decision = await judge({ text: `Совсем другой пост\n\n${LINK}`, source: 'https://example.org/news/2' })

    assert.equal(decision.details.historySize, 1, JSON.stringify(decision.details))
    assert.equal(decision.details.publishedInWindow, 1)
    assert.equal(decision.allowed, true, JSON.stringify(decision.reasons))
  })

  it('три таких публикации закрывают недельный лимит ровно на третьей', async () => {
    for (const [index, at] of [daysAgo(2), daysAgo(4), daysAgo(6)].entries()) {
      const draft = publishedDraft(`Пост номер ${index}\n\n${LINK}`, at)
      writeJournal([{ op: 'gate_decision', draftId: draft.id, decision: 'allowed', sourceHash: sourceHash(`https://example.org/news/${index}`), at }])
      const journalFile = join(dir, 'journal.jsonl')
      const previous = readFileSync(journalFile, 'utf8')
      writeFileSync(journalFile, previous + JSON.stringify({ op: 'publish_result', draftId: draft.id, outcome: 'published', at }) + '\n')
    }

    const decision = await judge({ text: `Новый пост\n\n${LINK}`, source: 'https://example.org/news/99' })
    assert.equal(decision.details.publishedInWindow, 3)
    assert.equal(decision.code, 'weekly_limit_reached')
  })

  it('дедупликация источника после успешной публикации и при повторном запуске', async () => {
    const at = daysAgo(3)
    const source = 'https://lgz.ru/article/example/'
    const draft = publishedDraft(`Новость дня\n\n${LINK}`, at)
    writeJournal([
      { op: 'gate_decision', draftId: draft.id, decision: 'allowed', sourceHash: sourceHash(source), at },
      { op: 'publish_result', draftId: draft.id, outcome: 'published', at },
    ])

    const first = await judge({ text: `Другой текст\n\n${LINK}`, source })
    assert.equal(first.allowed, false)
    assert.ok(first.reasons.includes('duplicate_source'), JSON.stringify(first.reasons))

    const second = await judge({ text: `Другой текст\n\n${LINK}`, source: `${source}?utm_source=telegram` })
    assert.equal(second.allowed, false)
    assert.ok(second.reasons.includes('duplicate_source'), JSON.stringify(second.reasons))
  })

  it('неполный журнал запрещает публикацию', async () => {
    publishedDraft(`Пост\n\n${LINK}`, daysAgo(2))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'journal.jsonl'), `${JSON.stringify({ op: 'publish_result', draftId: 'x' })}\n{broken json\n`)

    const decision = await judge()
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('journal_incomplete'), JSON.stringify(decision.reasons))
  })

  it('пропавший журнал при наличии активных черновиков запрещает публикацию', async () => {
    publishedDraft(`Пост\n\n${LINK}`, daysAgo(2))
    rmSync(join(dir, 'journal.jsonl'), { force: true })

    const decision = await judge()
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('journal_incomplete'), JSON.stringify(decision.reasons))
  })

  it('ссылка должна вести на канонический bukleb.ru', async () => {
    const foreign = await judge({ text: 'Пост\n\nhttps://example.org/article' })
    assert.ok(foreign.reasons.includes('link_not_canonical'), JSON.stringify(foreign.reasons))

    const canonical = await judge({ text: `Пост\n\n${LINK}` })
    assert.ok(!canonical.reasons.includes('link_not_canonical'))
    assert.equal(canonical.allowed, true, JSON.stringify(canonical.reasons))
  })

  it('вторая публикация в тот же день запрещена', async () => {
    publishedDraft(`Утренний пост\n\n${LINK}`, '2026-12-12T01:00:00.000Z')
    const decision = await judge({ now: new Date('2026-12-12T22:00:00.000Z'), text: `Вечерний пост\n\n${LINK}`, source: 'https://example.org/news/7' })
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('same_day_publication'), JSON.stringify(decision.reasons))
    assert.ok(!decision.reasons.includes('min_interval_not_reached'))
  })

  it('минимальный интервал между публикациями соблюдается', async () => {
    publishedDraft(`Ночной пост\n\n${LINK}`, '2026-12-11T22:00:00.000Z')
    const decision = await judge({ now: new Date('2026-12-12T03:00:00.000Z'), text: `Утренний пост\n\n${LINK}`, source: 'https://example.org/news/8' })
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('min_interval_not_reached'), JSON.stringify(decision.reasons))
    assert.ok(!decision.reasons.includes('same_day_publication'))
  })

  it('заблокированный черновик повторно не публикуется, а dry-run отказ не мешает', async () => {
    const draft = makeDraft({ text: `Черновик\n\n${LINK}`, status: 'draft', createdAt: new Date().toISOString() })
    writeDraft(draft)
    writeJournal([{ op: 'gate_decision', draftId: draft.id, decision: 'blocked', code: 'weekly_limit_reached', dryRun: false, at: new Date().toISOString() }])

    const blocked = await judge({ draftId: draft.id, text: draft.text })
    assert.equal(blocked.allowed, false)
    assert.ok(blocked.reasons.includes('draft_blocked_by_gate'), JSON.stringify(blocked.reasons))

    writeJournal([{ op: 'gate_decision', draftId: draft.id, decision: 'blocked', code: 'dry_run', dryRun: true, at: new Date().toISOString() }])
    const afterDryRun = await judge({ draftId: draft.id, text: draft.text })
    assert.ok(!afterDryRun.reasons.includes('draft_blocked_by_gate'))
    assert.equal(afterDryRun.allowed, true, JSON.stringify(afterDryRun.reasons))
  })
})

describe('14. Целостность хранилища черновиков', () => {
  // Повреждённый файл черновика: валидный JSON заменяется обрывком.
  const corrupt = (draft) => {
    writeDraft(draft)
    writeFileSync(join(dir, 'drafts', `${draft.id}.json`), '{"op": "broken"')
    return draft
  }

  for (const status of ['sending', 'unknown', 'published']) {
    it(`повреждённый черновик (${status}) с корректным журналом блокирует публикацию`, async () => {
      const draft = corrupt(makeDraft({ status, publishedAt: daysAgo(1), sendingStartedAt: daysAgo(1), createdAt: daysAgo(1) }))
      writeJournal([{ op: 'publish_result', draftId: draft.id, outcome: status, at: daysAgo(1) }])

      const decision = await judge()

      assert.equal(decision.allowed, false)
      assert.equal(decision.code, 'draft_store_incomplete')
      assert.equal(decision.details.draftStoreComplete, false)
      assert.deepEqual(decision.details.draftStoreErrors, [`${draft.id}.json`])
    })

    it(`повреждённый черновик (${status}) без журнала блокирует публикацию`, async () => {
      corrupt(makeDraft({ status, publishedAt: daysAgo(1), sendingStartedAt: daysAgo(1), createdAt: daysAgo(1) }))
      rmSync(join(dir, 'journal.jsonl'), { force: true })

      const decision = await judge()

      assert.equal(decision.allowed, false)
      assert.equal(decision.code, 'draft_store_incomplete')
      assert.equal(decision.details.draftStorePresent, true)
      assert.equal(decision.details.draftStoreComplete, false)
    })
  }

  it('черновик с неизвестным состоянием блокирует публикацию', async () => {
    const draft = makeDraft({ status: 'teleported' })
    writeDraft(draft)

    const decision = await judge()

    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('draft_store_incomplete'), JSON.stringify(decision.reasons))
    assert.deepEqual(decision.details.draftStoreErrors, [`${draft.id}.json`])
  })

  it('черновик с id, не совпадающим с именем файла, блокирует публикацию', async () => {
    mkdirSync(join(dir, 'drafts'), { recursive: true })
    writeFileSync(join(dir, 'drafts', 'foreign.json'), JSON.stringify(makeDraft({ id: randomUUID() })))

    const decision = await judge()

    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('draft_store_incomplete'), JSON.stringify(decision.reasons))
    assert.deepEqual(decision.details.draftStoreErrors, ['foreign.json'])
  })

  it('отсутствие каталога черновиков в новом хранилище допустимо', async () => {
    rmSync(join(dir, 'drafts'), { recursive: true, force: true })

    const decision = await judge()

    assert.equal(decision.details.draftStorePresent, false)
    assert.equal(decision.details.draftStoreComplete, true)
    assert.equal(decision.allowed, true, JSON.stringify(decision.reasons))
  })
})
