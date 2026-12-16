// Тесты preflight ручной публикации (Phase 5C): свежий gate под draft-state
// блокировкой, связанный created-план, причины отказа и запись gate_decision.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MONTH_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const dayToken = (date = new Date()) => `${date.getUTCDate()} ${MONTH_SHORT[date.getUTCMonth()]}.`
const today = new Date().toISOString().slice(0, 10)
const POST_TEXT = 'Новый материал книжной ленты.\n\nЛента новостей: https://bukleb.ru/news\n\nЧто читаете?'
const OTHER_TEXT = (marker) => `${marker}.\n\nЛента новостей: https://bukleb.ru/news`

const NEWS_HTML = `<section><a href="https://lgz.ru/article/fresh-one/" target="_blank" rel="noopener noreferrer"><h2>Свежий материал книжного издания</h2><div>${dayToken()}·Литературная газета<span>Читать</span></div></a></section>`
const ARTICLE_HTML = `<html><head><meta property="og:site_name" content="«Литературная газета» – старейшее издание"><meta property="og:article:published_time" content="${today}T09:00:00+03:00"><meta property="article:tag" content="книги"></head><body>текст статьи</body></html>`
const PAGES = {
  'https://bukleb.ru/news': NEWS_HTML,
  'https://bukleb.ru/books': '<div></div>',
  'https://bukleb.ru/discussions': '<section></section>',
  'https://lgz.ru/article/fresh-one': ARTICLE_HTML,
}
const okFetch = async (url) => {
  const body = PAGES[String(url)]
  return { ok: true, status: 200, text: async () => body ?? '<html></html>' }
}

let dir = ''
let m = {}

const journalRecords = () => m.journal.tail(200)
const draftFile = (id) => join(dir, 'drafts', `${id}.json`)
const editDraft = (id, patch) => {
  const current = JSON.parse(readFileSync(draftFile(id), 'utf8'))
  writeFileSync(draftFile(id), JSON.stringify({ ...current, ...patch }, null, 2))
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'manual-check-'))
  process.env.SOCIAL_STATE_DIR = dir
  process.env.TELEGRAM_CHANNEL_ID = '@bukleb'
  process.env.TELEGRAM_CHANNEL_USERNAME = 'bukleb'
  delete process.env.SOCIAL_ENABLE_PUBLISH_TOOL
  delete process.env.SOCIAL_PUBLISH_ENABLED
  delete process.env.SOCIAL_AUTOPUBLISH_TELEGRAM
  m = {
    server: await import('../server.mjs'),
    editor: await import('../lib/editor.mjs'),
    drafts: await import('../lib/drafts.mjs'),
    journal: await import('../lib/journal.mjs'),
  }
})

afterEach(() => {
  for (const key of ['SOCIAL_STATE_DIR', 'TELEGRAM_CHANNEL_ID', 'TELEGRAM_CHANNEL_USERNAME', 'SOCIAL_ENABLE_PUBLISH_TOOL', 'SOCIAL_PUBLISH_ENABLED', 'SOCIAL_AUTOPUBLISH_TELEGRAM']) {
    delete process.env[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

async function setupDraftWithPlan() {
  const plan = await m.server.callTool('editor_plan', {}, okFetch)
  const draft = await m.server.callTool('draft_create_checked', { planId: plan.planId, text: POST_TEXT }, okFetch)
  return { plan, draft }
}

async function markPublished(draft, messageId, publishedAt = new Date().toISOString()) {
  return m.drafts.markDraftPublished({
    draftId: draft.id,
    expectedPayloadHash: draft.payloadHash,
    messageId,
    publishedAt,
  })
}

describe('31. draft_manual_publish_check: preflight ручной публикации', () => {
  it('успешный preflight: allowed, reasons пусты, gate_decision без текста', async () => {
    const { plan, draft } = await setupDraftWithPlan()
    const checkedAt = new Date()

    const result = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch, now: checkedAt })

    assert.equal(result.allowed, true)
    assert.deepEqual(result.reasons, [])
    assert.equal(result.checkedAt, checkedAt.toISOString())
    assert.equal(result.planId, plan.planId)
    assert.equal(result.sourceUrl, plan.source)
    assert.equal(m.drafts.readDraft(draft.id).status, 'draft', 'preflight не публикует черновик')

    const decision = journalRecords().find((item) => item.op === 'gate_decision')
    assert.ok(decision)
    assert.equal(decision.decision, 'allowed')
    assert.deepEqual(decision.reasons, [])
    assert.equal(decision.draftId, draft.id)
    assert.equal(decision.preflight, true)
    assert.equal(decision.check, 'manual_publish_preflight')
    assert.equal('text' in decision, false)
    assert.ok(!JSON.stringify(decision).includes(POST_TEXT))
  })

  it('неверный payloadHash отклоняется до gate', async () => {
    const { draft } = await setupDraftWithPlan()
    const before = journalRecords().filter((item) => item.op === 'gate_decision').length
    await assert.rejects(
      () => m.editor.manualPublishCheck(draft.id, '0'.repeat(64), { fetchImpl: okFetch }),
      /draft_payload_hash_mismatch/,
    )
    assert.equal(journalRecords().filter((item) => item.op === 'gate_decision').length, before)
  })

  it('чужой target и не-telegram платформа отклоняются', async () => {
    const { draft } = await setupDraftWithPlan()
    editDraft(draft.id, { target: '@other' })
    await assert.rejects(() => m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch }), /draft_target_mismatch/)

    editDraft(draft.id, { target: '@bukleb', platform: 'vk' })
    await assert.rejects(() => m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch }), /draft_platform_mismatch/)
  })

  it('отсутствующий связанный план — fail-closed', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: POST_TEXT })
    await assert.rejects(
      () => m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch }),
      /plan_not_found_for_draft/,
    )
  })

  it('повреждённый журнал — fail-closed', async () => {
    const { draft } = await setupDraftWithPlan()
    writeFileSync(join(dir, 'journal.jsonl'), '{broken json\n')
    await assert.rejects(
      () => m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch }),
      /journal_incomplete/,
    )
  })

  it('недельный лимит 3/7 дней учитывается в preflight', async () => {
    const { draft } = await setupDraftWithPlan()
    const now = new Date()
    const daysAgo = (days) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString()
    for (const [index, day] of [1, 2, 3].entries()) {
      const other = m.drafts.createDraft({ platform: 'telegram', text: OTHER_TEXT(`Пост ${index}`) })
      await markPublished(other, 21001 + index, daysAgo(day))
    }

    const result = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch, now })
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('weekly_limit_reached'), JSON.stringify(result.reasons))
  })

  it('минимальный интервал учитывается в preflight', async () => {
    const { draft } = await setupDraftWithPlan()
    const other = m.drafts.createDraft({ platform: 'telegram', text: OTHER_TEXT('Интервал') })
    await markPublished(other, 22001, '2026-12-15T22:00:00.000Z')

    const result = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, {
      fetchImpl: okFetch,
      now: new Date('2026-12-16T03:00:00.000Z'),
    })
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('min_interval_not_reached'), JSON.stringify(result.reasons))
    assert.ok(!result.reasons.includes('same_day_publication'))
  })

  it('публикация в тот же день учитывается в preflight', async () => {
    const { draft } = await setupDraftWithPlan()
    const other = m.drafts.createDraft({ platform: 'telegram', text: OTHER_TEXT('Тот же день') })
    await markPublished(other, 23001, '2026-12-16T01:00:00.000Z')

    const result = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, {
      fetchImpl: okFetch,
      now: new Date('2026-12-16T22:00:00.000Z'),
    })
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('same_day_publication'), JSON.stringify(result.reasons))
    assert.ok(!result.reasons.includes('min_interval_not_reached'))
  })

  it('дубль текста учитывается в preflight', async () => {
    const { draft } = await setupDraftWithPlan()
    const other = m.drafts.createDraft({ platform: 'telegram', text: POST_TEXT })
    await markPublished(other, 24001)

    const result = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch })
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('duplicate_text'), JSON.stringify(result.reasons))
  })

  it('дубль источника учитывается в preflight', async () => {
    const { plan, draft } = await setupDraftWithPlan()
    const other = m.drafts.createDraft({ platform: 'telegram', text: OTHER_TEXT('Другой текст') })
    await markPublished(other, 25001)
    m.journal.append({
      op: 'editor_plan_used',
      planId: plan.planId,
      topicKey: 'x',
      sourceHash: plan.topicKey,
      draftId: other.id,
      textLength: 1,
    })

    const result = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch })
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('duplicate_source'), JSON.stringify(result.reasons))
  })

  it('параллельная регистрация публикации сериализуется с preflight', async () => {
    const { draft } = await setupDraftWithPlan()
    const [checkResult, markResult] = await Promise.allSettled([
      m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch }),
      markPublished(draft, 26001),
    ])
    assert.equal(markResult.status, 'fulfilled')
    assert.equal(m.drafts.readDraft(draft.id).status, 'published')
    assert.ok(checkResult.status === 'fulfilled' || /draft_check_status_forbidden/.test(String(checkResult.reason)))
    assert.equal(existsSync(join(dir, 'locks', 'draft-state')), false)
  })

  it('инструмент зарегистрирован', () => {
    const names = m.server.listTools().map((tool) => tool.name)
    assert.ok(names.includes('draft_manual_publish_check'))
    const tool = m.server.listTools().find((item) => item.name === 'draft_manual_publish_check')
    assert.match(tool.description, /не резервирует слот/)
    assert.match(tool.description, /только на момент проверки/)
  })
})

describe('32. Повторный preflight и реальные блокировки (Phase 5D)', () => {
  it('отказ по недельному лимиту не блокирует черновик навсегда: повтор после освобождения лимита', async () => {
    const { draft } = await setupDraftWithPlan()
    const now = new Date()
    const daysAgo = (days) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString()
    const others = []
    for (const [index, day] of [1, 2, 3].entries()) {
      const other = m.drafts.createDraft({ platform: 'telegram', text: OTHER_TEXT(`Лимит ${index}`) })
      await markPublished(other, 30001 + index, daysAgo(day))
      others.push(other)
    }

    const blocked = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch, now })
    assert.equal(blocked.allowed, false)
    assert.ok(blocked.reasons.includes('weekly_limit_reached'), JSON.stringify(blocked.reasons))
    assert.ok(!blocked.reasons.includes('draft_blocked_by_gate'))

    for (const other of others) editDraft(other.id, { publishedAt: daysAgo(10) })
    const retried = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch, now })
    assert.equal(retried.allowed, true, JSON.stringify(retried.reasons))
    assert.deepEqual(retried.reasons, [])
  })

  it('отказ по интервалу снимается после 20 часов', async () => {
    const { draft } = await setupDraftWithPlan()
    const other = m.drafts.createDraft({ platform: 'telegram', text: OTHER_TEXT('Интервал') })
    await markPublished(other, 31001, '2026-12-15T22:00:00.000Z')

    const blocked = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, {
      fetchImpl: okFetch,
      now: new Date('2026-12-16T03:00:00.000Z'),
    })
    assert.equal(blocked.allowed, false)
    assert.ok(blocked.reasons.includes('min_interval_not_reached'), JSON.stringify(blocked.reasons))

    const retried = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, {
      fetchImpl: okFetch,
      now: new Date('2026-12-16T19:30:00.000Z'),
    })
    assert.equal(retried.allowed, true, JSON.stringify(retried.reasons))
    assert.deepEqual(retried.reasons, [])
  })

  it('временная недоступность ссылки не блокирует навсегда: повтор после восстановления', async () => {
    const { draft } = await setupDraftWithPlan()
    const failingFetch = async (url) => {
      if (String(url).includes('bukleb.ru/news')) return { ok: false, status: 500 }
      return { ok: true, status: 200, text: async () => '<html></html>' }
    }

    const blocked = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: failingFetch })
    assert.equal(blocked.allowed, false)
    assert.ok(blocked.reasons.includes('link_unreachable'), JSON.stringify(blocked.reasons))
    assert.ok(!blocked.reasons.includes('draft_blocked_by_gate'))

    const retried = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch })
    assert.equal(retried.allowed, true, JSON.stringify(retried.reasons))
    assert.deepEqual(retried.reasons, [])
  })

  it('реальная блокировка публикации (не preflight) продолжает работать', async () => {
    const { draft } = await setupDraftWithPlan()
    m.journal.append({
      op: 'gate_decision',
      draftId: draft.id,
      decision: 'blocked',
      code: 'weekly_limit_reached',
      reasons: ['weekly_limit_reached'],
      dryRun: false,
    })

    const result = await m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch })
    assert.equal(result.allowed, false)
    assert.ok(result.reasons.includes('draft_blocked_by_gate'), JSON.stringify(result.reasons))
  })

  it('preflight не ослабляет защиту от повторной отправки published/sending/unknown', async () => {
    const { draft } = await setupDraftWithPlan()
    for (const status of ['published', 'sending', 'unknown']) {
      editDraft(draft.id, { status })
      await assert.rejects(
        () => m.editor.manualPublishCheck(draft.id, draft.payloadHash, { fetchImpl: okFetch }),
        /draft_check_status_forbidden/,
      )
    }
  })
})
