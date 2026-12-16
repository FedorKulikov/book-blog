// Тесты ручной регистрации публикаций (Phase 5A): успех, идемпотентность,
// дубли messageId, неверный hash, чужой target, статусы и учёт в gate.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

const LINK = 'https://bukleb.ru/books'
const POST = (marker = 'Пост') => `${marker} для ручной публикации.\n\nКаталог: ${LINK}`

let dir = ''
let m = {}

const journalRecords = () => m.journal.tail(100)
const setStatus = (draft, status) => {
  const file = join(dir, 'drafts', `${draft.id}.json`)
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status }, null, 2))
}
const mark = (draft, over = {}) => m.server.callTool('draft_mark_published', {
  draftId: draft.id,
  expectedPayloadHash: draft.payloadHash,
  messageId: 1001,
  publishedAt: new Date().toISOString(),
  ...over,
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'manual-publish-'))
  process.env.SOCIAL_STATE_DIR = dir
  process.env.TELEGRAM_CHANNEL_ID = '@bukleb'
  process.env.TELEGRAM_CHANNEL_USERNAME = 'bukleb'
  delete process.env.SOCIAL_ENABLE_PUBLISH_TOOL
  delete process.env.SOCIAL_PUBLISH_ENABLED
  delete process.env.SOCIAL_AUTOPUBLISH_TELEGRAM
  m = {
    server: await import('../server.mjs'),
    drafts: await import('../lib/drafts.mjs'),
    journal: await import('../lib/journal.mjs'),
    gate: await import('../lib/gate.mjs'),
  }
})

afterEach(() => {
  for (const key of ['SOCIAL_STATE_DIR', 'TELEGRAM_CHANNEL_ID', 'TELEGRAM_CHANNEL_USERNAME', 'SOCIAL_ENABLE_PUBLISH_TOOL', 'SOCIAL_PUBLISH_ENABLED', 'SOCIAL_AUTOPUBLISH_TELEGRAM']) {
    delete process.env[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('29. draft_mark_published: ручная регистрация публикаций', () => {
  it('успешно переводит черновик в published и пишет publish_result с manual', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Успех') })
    const publishedAt = '2026-12-16T10:00:00.000Z'

    const updated = await mark(draft, { messageId: 2001, publishedAt })

    assert.equal(updated.status, 'published')
    assert.equal(updated.externalId, 2001)
    assert.equal(updated.manual, true)
    assert.equal(updated.target, '@bukleb')
    assert.equal(updated.publishedAt, publishedAt)
    assert.equal(updated.postUrl, 'https://t.me/bukleb/2001')
    assert.equal(m.drafts.readDraft(draft.id).status, 'published')

    const record = journalRecords().find((item) => item.op === 'publish_result')
    assert.equal(record.manual, true)
    assert.equal(record.externalId, 2001)
    assert.equal(record.draftId, draft.id)
    assert.equal(record.outcome, 'published')
    assert.equal('text' in record, false)
    assert.ok(!JSON.stringify(record).includes('Успех для ручной публикации'))
  })

  it('повтор с тем же messageId идемпотентен и не создаёт вторую запись', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Повтор') })
    const first = await mark(draft, { messageId: 2002, publishedAt: '2026-12-16T10:00:00.000Z' })
    const second = await mark(draft, { messageId: 2002, publishedAt: '2026-12-16T10:00:00.000Z' })

    assert.equal(second.id, first.id)
    assert.equal(second.status, 'published')
    assert.equal(journalRecords().filter((item) => item.op === 'publish_result' && item.draftId === draft.id).length, 1)
  })

  it('один messageId нельзя привязать к двум черновикам', async () => {
    const first = m.drafts.createDraft({ platform: 'telegram', text: POST('Первый') })
    const second = m.drafts.createDraft({ platform: 'telegram', text: POST('Второй') })
    await mark(first, { messageId: 3001 })

    await assert.rejects(() => mark(second, { messageId: 3001 }), /message_id_already_used/)
    assert.equal(m.drafts.readDraft(second.id).status, 'draft')
    assert.equal(m.drafts.readDraft(first.id).status, 'published')
  })

  it('неверный payloadHash отклоняется, черновик остаётся draft', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Хеш') })
    await assert.rejects(() => mark(draft, { expectedPayloadHash: '0'.repeat(64), messageId: 4001 }), /draft_payload_hash_mismatch/)
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
    assert.equal(journalRecords().some((item) => item.op === 'publish_result'), false)
  })

  it('чужой target отклоняется', async () => {
    process.env.TELEGRAM_CHANNEL_ID = '@other'
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Чужой') })
    process.env.TELEGRAM_CHANNEL_ID = '@bukleb'

    await assert.rejects(() => mark(draft, { messageId: 5001 }), /draft_target_mismatch/)
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
  })

  it('не-draft статусы и повтор с другим messageId отклоняются', async () => {
    for (const status of ['sending', 'unknown', 'failed']) {
      const draft = m.drafts.createDraft({ platform: 'telegram', text: POST(status) })
      setStatus(draft, status)
      await assert.rejects(() => mark(draft, { messageId: 6001 }), /draft_mark_status_forbidden/)
      assert.equal(m.drafts.readDraft(draft.id).status, status)
    }

    const published = m.drafts.createDraft({ platform: 'telegram', text: POST('Опубликован') })
    await mark(published, { messageId: 6002 })
    await assert.rejects(() => mark(published, { messageId: 6003 }), /draft_already_published/)
  })

  it('некорректные messageId и publishedAt отклоняются', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Некорректные') })
    await assert.rejects(() => mark(draft, { messageId: 0 }), /message_id_invalid/)
    await assert.rejects(() => mark(draft, { messageId: 'abc' }), /message_id_invalid/)
    await assert.rejects(() => mark(draft, { messageId: 7001, publishedAt: 'not-a-date' }), /published_at_invalid/)
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
  })

  it('ручные публикации учитываются недельным лимитом 3/7 дней', async () => {
    const now = new Date()
    const daysAgo = (days) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString()
    for (const [index, day] of [1, 2, 3].entries()) {
      const draft = m.drafts.createDraft({ platform: 'telegram', text: POST(`Лимит ${index}`) })
      await mark(draft, { messageId: 8001 + index, publishedAt: daysAgo(day) })
    }

    const decision = await m.gate.evaluate({
      text: `${POST('Новый')}\n\nЕщё текст.`,
      source: 'https://example.org/new-source',
      dryRun: false,
      checkLinks: false,
      now,
    })
    assert.equal(decision.details.publishedInWindow, 3)
    assert.ok(decision.reasons.includes('weekly_limit_reached'), JSON.stringify(decision.reasons))
  })

  it('ручная публикация учитывает минимальный интервал и запрет повторов', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Интервал') })
    await mark(draft, { messageId: 9001, publishedAt: '2026-12-15T22:00:00.000Z' })

    const interval = await m.gate.evaluate({
      text: POST('Другой текст'),
      source: 'https://example.org/other',
      dryRun: false,
      checkLinks: false,
      now: new Date('2026-12-16T03:00:00.000Z'),
    })
    assert.ok(interval.reasons.includes('min_interval_not_reached'), JSON.stringify(interval.reasons))
    assert.ok(!interval.reasons.includes('same_day_publication'))

    const duplicate = await m.gate.evaluate({
      text: POST('Интервал'),
      source: 'https://example.org/new',
      dryRun: false,
      checkLinks: false,
      now: new Date('2026-12-20T00:00:00.000Z'),
    })
    assert.ok(duplicate.reasons.includes('duplicate_text'), JSON.stringify(duplicate.reasons))
  })

  it('источник ручной публикации участвует в дедупликации', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Источник') })
    await mark(draft, { messageId: 9002 })
    m.journal.append({
      op: 'editor_plan_used',
      planId: '00000000-0000-4000-8000-000000000000',
      topicKey: 'x',
      sourceHash: m.gate.sourceHash('https://example.org/source'),
      draftId: draft.id,
      textLength: 1,
    })

    const decision = await m.gate.evaluate({
      text: POST('Другой текст про источник'),
      source: 'https://example.org/source',
      dryRun: false,
      checkLinks: false,
    })
    assert.ok(decision.reasons.includes('duplicate_source'), JSON.stringify(decision.reasons))
  })

  it('инструмент зарегистрирован, publish_draft отсутствует при выключенных флагах', async () => {
    const names = m.server.listTools().map((tool) => tool.name)
    assert.ok(names.includes('draft_mark_published'))
    assert.ok(!names.includes('publish_draft'))
    await assert.rejects(() => m.server.callTool('publish_draft', { draftId: 'x' }), /publish_tool_disabled/)
  })
})

describe('30. Согласованность состояния публикаций (Phase 5B)', () => {
  const draftLockDir = () => join(dir, 'locks', 'draft-state')
  const writeLockOwner = (owner) => {
    mkdirSync(draftLockDir(), { recursive: true })
    writeFileSync(join(draftLockDir(), 'owner.json'), typeof owner === 'string' ? owner : JSON.stringify(owner, null, 2))
  }
  const lockOwner = (over = {}) => ({
    pid: process.pid,
    hostname: hostname(),
    acquiredAt: new Date().toISOString(),
    token: 'draft-lock-token',
    ...over,
  })
  const setDraft = (draft, patch) => {
    const file = join(dir, 'drafts', `${draft.id}.json`)
    const current = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...current, ...patch }, null, 2))
    return { ...current, ...patch }
  }

  it('параллельные draft_update и draft_mark_published сериализуются без гонки', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Исходный') })
    const newText = POST('Новый текст')
    const [updateResult, markResult] = await Promise.allSettled([
      m.drafts.updateDraft(draft.id, newText, { fetchImpl: async () => ({ ok: true, status: 200 }), checkLinks: false }),
      mark(draft, { messageId: 11001 }),
    ])
    const fulfilled = [updateResult, markResult].filter((item) => item.status === 'fulfilled').length
    assert.equal(fulfilled, 1, 'одновременно может завершиться только одна операция')
    const stored = m.drafts.readDraft(draft.id)
    if (stored.status === 'published') {
      assert.equal(stored.text, POST('Исходный'))
    } else {
      assert.equal(stored.text, newText)
    }
    assert.equal(existsSync(draftLockDir()), false, 'блокировка снята после завершения')
  })

  it('аварийно оставшаяся блокировка обнаруживается и не снимается по TTL', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Блокировка') })
    const owner = lockOwner({ pid: 999999, acquiredAt: '2020-01-01T00:00:00.000Z', token: 'stale' })
    writeLockOwner(owner)

    await assert.rejects(
      () => m.drafts.updateDraft(draft.id, POST('Другой'), { lockTimeoutMs: 60, fetchImpl: async () => ({ ok: true, status: 200 }), checkLinks: false }),
      (error) => {
        assert.equal(error.code, 'draft_lock_busy')
        assert.equal(error.detail.owner.pid, 999999)
        assert.equal(error.detail.metadata, 'ok')
        return true
      },
    )
    assert.ok(existsSync(draftLockDir()))
    assert.equal(JSON.parse(readFileSync(join(draftLockDir(), 'owner.json'), 'utf8')).token, 'stale')
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
  })

  it('повреждённые метаданные блокировки не позволяют снять её', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Метаданные') })
    writeLockOwner('{broken json')

    await assert.rejects(
      () => mark(draft, { messageId: 12001, lockTimeoutMs: 60 }),
      (error) => {
        assert.equal(error.code, 'draft_lock_busy')
        assert.equal(error.detail.owner, null)
        assert.equal(error.detail.metadata, 'unreadable')
        return true
      },
    )
    assert.ok(existsSync(draftLockDir()))
    assert.equal(readFileSync(join(draftLockDir(), 'owner.json'), 'utf8'), '{broken json')
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
  })

  it('отсутствующий журнал при существующих черновиках — fail-closed', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Без журнала') })
    rmSync(join(dir, 'journal.jsonl'), { force: true })

    await assert.rejects(() => mark(draft, { messageId: 13001 }), /journal_incomplete/)
    await assert.rejects(
      () => m.drafts.updateDraft(draft.id, POST('Новый'), { fetchImpl: async () => ({ ok: true, status: 200 }), checkLinks: false }),
      /journal_incomplete/,
    )
    const decision = await m.gate.evaluate({ text: POST('Проверка'), source: 'https://example.org/x', dryRun: false, checkLinks: false })
    assert.ok(decision.reasons.includes('journal_incomplete'), JSON.stringify(decision.reasons))
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
  })

  it('повреждённый журнал при существующих черновиках — fail-closed', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Повреждённый журнал') })
    writeFileSync(join(dir, 'journal.jsonl'), '{broken json\n')

    await assert.rejects(() => mark(draft, { messageId: 14001 }), /journal_incomplete/)
    await assert.rejects(
      () => m.drafts.updateDraft(draft.id, POST('Новый'), { fetchImpl: async () => ({ ok: true, status: 200 }), checkLinks: false }),
      /journal_incomplete/,
    )
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
  })

  it('черновик уже published без publish_result: событие восстанавливается ровно один раз', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Восстановление') })
    setDraft(draft, {
      status: 'published',
      manual: true,
      externalId: 15001,
      postUrl: 'https://t.me/bukleb/15001',
      publishedAt: '2026-12-16T10:00:00.000Z',
    })
    const before = journalRecords().filter((item) => item.op === 'publish_result' && item.draftId === draft.id)
    assert.equal(before.length, 0)

    const first = await mark(draft, { messageId: 15001, publishedAt: '2026-12-16T10:00:00.000Z' })
    assert.equal(first.status, 'published')
    const afterFirst = journalRecords().filter((item) => item.op === 'publish_result' && item.draftId === draft.id)
    assert.equal(afterFirst.length, 1)
    assert.equal(afterFirst[0].manual, true)

    await mark(draft, { messageId: 15001, publishedAt: '2026-12-16T10:00:00.000Z' })
    const afterSecond = journalRecords().filter((item) => item.op === 'publish_result' && item.draftId === draft.id)
    assert.equal(afterSecond.length, 1, 'событие не дублируется при повторе')
  })

  it('уже published без журнала не восстанавливается, а возвращает ошибку', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Нет журнала') })
    setDraft(draft, {
      status: 'published',
      manual: true,
      externalId: 16001,
      postUrl: 'https://t.me/bukleb/16001',
      publishedAt: '2026-12-16T10:00:00.000Z',
    })
    rmSync(join(dir, 'journal.jsonl'), { force: true })

    await assert.rejects(() => mark(draft, { messageId: 16001 }), /journal_incomplete/)
    assert.equal(m.drafts.readDraft(draft.id).status, 'published')
  })

  it('platform=telegram проверяется отдельно', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST('Платформа') })
    setDraft(draft, { platform: 'vk' })
    await assert.rejects(() => mark(draft, { messageId: 17001 }), /draft_platform_mismatch/)
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft')
  })
})
