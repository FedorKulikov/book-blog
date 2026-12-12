// Тесты редактирования черновиков (Phase 3C): статусы, валидация, payloadHash,
// журнал, снятие одобрения и проверка гейта. Реальная сеть не используется:
// проверка ссылок отключается или fetch подменяется.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const okFetch = async () => ({ ok: true, status: 200 })
const TEXT = (marker = 'Первый') => `${marker} вариант текста.\n\nКаталог: https://bukleb.ru/books`

let dir = ''
let m = {}

const setStatus = (draft, status) => {
  const file = join(dir, 'drafts', `${draft.id}.json`)
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status }, null, 2))
}

const writeJournal = (records) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'journal.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)
}

const journalRecords = () => m.journal.tail(50)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'draft-update-'))
  process.env.SOCIAL_STATE_DIR = dir
  process.env.SOCIAL_MEDIA_INBOX = join(dir, 'inbox')
  process.env.TELEGRAM_CHANNEL_ID = '@bukleb'
  mkdirSync(process.env.SOCIAL_MEDIA_INBOX, { recursive: true })
  m = {
    drafts: await import('../lib/drafts.mjs'),
    gate: await import('../lib/gate.mjs'),
    journal: await import('../lib/journal.mjs'),
    server: await import('../server.mjs'),
  }
})

afterEach(() => {
  for (const key of ['SOCIAL_STATE_DIR', 'SOCIAL_MEDIA_INBOX', 'TELEGRAM_CHANNEL_ID']) delete process.env[key]
  rmSync(dir, { recursive: true, force: true })
})

describe('22. draft_update: редактирование черновиков', () => {
  it('меняет текст, сохраняя target, platform, изображение и прочие поля', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    const before = m.drafts.readDraft(draft.id)

    const updated = await m.drafts.updateDraft(draft.id, TEXT('Второй'), { fetchImpl: okFetch })

    assert.equal(updated.id, before.id)
    assert.equal(updated.status, 'draft')
    assert.equal(updated.platform, 'telegram')
    assert.equal(updated.target, '@bukleb')
    assert.equal(updated.createdAt, before.createdAt)
    assert.equal(updated.scheduledAt, before.scheduledAt)
    assert.equal(updated.imageStoredPath, before.imageStoredPath)
    assert.equal(updated.imageSha256, before.imageSha256)
    assert.equal(updated.text, TEXT('Второй'))
    assert.notEqual(updated.payloadHash, before.payloadHash)
    assert.ok(updated.updatedAt)
    assert.equal(m.drafts.readDraft(draft.id).text, TEXT('Второй'))
  })

  it('payloadHash совпадает с хешем, который дало бы создание с новым текстом', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    const updated = await m.drafts.updateDraft(draft.id, TEXT('Третий'), { fetchImpl: okFetch })

    const twin = m.drafts.createDraft({ platform: 'telegram', text: TEXT('Третий') })
    assert.equal(updated.payloadHash, twin.payloadHash)
  })

  it('отвергает неверный идентификатор', async () => {
    for (const bad of ['not-a-uuid', '../x', '', '00000000-0000-0000-0000-000000000000']) {
      await assert.rejects(() => m.drafts.updateDraft(bad, TEXT()), /invalid_draft_id/, String(bad))
    }
  })

  it('запрещает редактирование published, sending, unknown и failed', async () => {
    for (const status of ['published', 'sending', 'unknown', 'failed']) {
      const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
      setStatus(draft, status)
      await assert.rejects(
        () => m.drafts.updateDraft(draft.id, TEXT('Новый'), { fetchImpl: okFetch }),
        /draft_update_status_forbidden/,
        status,
      )
      assert.equal(m.drafts.readDraft(draft.id).text, TEXT(), `${status}: текст не должен меняться`)
    }
  })

  it('проверяет пустой текст, длину и лимит подписи изображения', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    await assert.rejects(() => m.drafts.updateDraft(draft.id, '   ', { fetchImpl: okFetch }), /text_required/)
    await assert.rejects(() => m.drafts.updateDraft(draft.id, 'а'.repeat(4097), { fetchImpl: okFetch }), /text_too_long/)

    const image = join(process.env.SOCIAL_MEDIA_INBOX, 'cover.png')
    writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
    const withImage = m.drafts.createDraft({ platform: 'telegram', text: TEXT('С картинкой'), imagePath: image })
    await assert.rejects(
      () => m.drafts.updateDraft(withImage.id, 'а'.repeat(1025), { fetchImpl: okFetch }),
      /telegram_caption_too_long/,
    )
  })

  it('пишет в журнал одну запись draft_update без текста', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    await m.drafts.updateDraft(draft.id, TEXT('Второй'), { fetchImpl: okFetch })

    const updates = journalRecords().filter((record) => record.op === 'draft_update')
    assert.equal(updates.length, 1)
    assert.equal(updates[0].draftId, draft.id)
    assert.equal(updates[0].textLength, TEXT('Второй').length)
    assert.equal('text' in updates[0], false)
  })

  it('снимает устаревшее одобрение владельца', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    m.drafts.approveDraft(draft.id, 'owner')
    assert.ok(m.drafts.approvalState(draft.id))

    await m.drafts.updateDraft(draft.id, TEXT('Второй'), { fetchImpl: okFetch })

    assert.equal(m.drafts.approvalState(draft.id), null)
    const update = journalRecords().find((record) => record.op === 'draft_update')
    assert.equal(update.approvalCleared, true)
  })

  it('гейт блокирует обновление при дубле опубликованного текста', async () => {
    const published = m.drafts.createDraft({ platform: 'telegram', text: TEXT('Опубликованный') })
    setStatus(published, 'published')
    writeJournal([{ op: 'publish_result', draftId: published.id, outcome: 'published', at: new Date().toISOString() }])

    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    await assert.rejects(
      () => m.drafts.updateDraft(draft.id, TEXT('Опубликованный'), { fetchImpl: okFetch }),
      (error) => error.code === 'draft_update_gate_blocked' && String(error.detail).includes('duplicate_text'),
    )
    assert.equal(m.drafts.readDraft(draft.id).text, TEXT(), 'текст не должен меняться при блокировке')
  })

  it('гейт блокирует обновление, пока в истории есть unknown', async () => {
    const pending = m.drafts.createDraft({ platform: 'telegram', text: TEXT('Неопределённый') })
    setStatus(pending, 'unknown')
    writeJournal([{ op: 'publish_result', draftId: pending.id, outcome: 'unknown', at: new Date().toISOString() }])

    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    await assert.rejects(
      () => m.drafts.updateDraft(draft.id, TEXT('Новый'), { fetchImpl: okFetch }),
      (error) => error.code === 'draft_update_gate_blocked' && String(error.detail).includes('pending_or_unknown_publication'),
    )
  })

  it('гейт исключает собственный черновик из истории', async () => {
    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT('Свой текст') })
    setStatus(draft, 'published')
    writeJournal([
      { op: 'gate_decision', draftId: draft.id, decision: 'allowed', sourceHash: '', contentHash: m.gate.contentHash(draft.text), at: new Date().toISOString() },
      { op: 'publish_result', draftId: draft.id, outcome: 'published', at: new Date().toISOString() },
    ])

    const withSelf = await m.gate.evaluate({ text: draft.text, draftId: draft.id, dryRun: false, checkLinks: false })
    assert.equal(withSelf.details.historySize, 0, 'своя запись не попадает в историю')

    const withoutSelf = await m.gate.evaluate({ text: draft.text, dryRun: false, checkLinks: false })
    assert.ok(withoutSelf.reasons.includes('duplicate_text'), JSON.stringify(withoutSelf.reasons))
  })

  it('не редактирует VK-черновик через Telegram-MCP', async () => {
    const draft = m.drafts.createDraft({ platform: 'vk', text: TEXT() })
    await assert.rejects(() => m.drafts.updateDraft(draft.id, TEXT('Новый'), { fetchImpl: okFetch }), /platform_not_allowed/)
  })

  it('инструмент draft_update зарегистрирован и связан с хранилищем', async () => {
    const tool = m.server.listTools().find((item) => item.name === 'draft_update')
    assert.ok(tool, 'draft_update должен быть в списке инструментов')
    assert.deepEqual(tool.inputSchema.required, ['draftId', 'text'])
    assert.equal(tool.inputSchema.additionalProperties, false)

    // Диспетчеризация без сети: неверный id и текст без ссылки (link_required).
    await assert.rejects(() => m.server.callTool('draft_update', { draftId: 'not-a-uuid', text: TEXT() }), /invalid_draft_id/)
    const draft = m.drafts.createDraft({ platform: 'telegram', text: TEXT() })
    await assert.rejects(
      () => m.server.callTool('draft_update', { draftId: draft.id, text: 'Текст без ссылки' }),
      /draft_update_gate_blocked/,
    )
  })
})
