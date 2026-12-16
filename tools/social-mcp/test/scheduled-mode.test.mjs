// Тесты режима scheduled editor (Phase 6B): только editor_plan,
// draft_create_checked и draft_show; остальные инструменты недоступны и при
// прямом вызове. Обычный MCP не меняется.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OVERLAY = fileURLToPath(new URL('../headless/smm-headless.patch.yml', import.meta.url))
const ALLOWED = ['editor_plan', 'draft_create_checked', 'draft_show']
const FORBIDDEN = [
  'draft_update', 'draft_mark_published', 'draft_manual_publish_check', 'draft_list',
  'journal_tail', 'social_status', 'telegram_bot_rights', 'telegram_channel_info',
  'draft_create', 'publish_draft',
]

let dir = ''
let m = {}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scheduled-mode-'))
  process.env.SOCIAL_STATE_DIR = dir
  process.env.TELEGRAM_CHANNEL_ID = '@bukleb'
  delete process.env.SOCIAL_ENABLE_PUBLISH_TOOL
  delete process.env.SOCIAL_PUBLISH_ENABLED
  delete process.env.SOCIAL_AUTOPUBLISH_TELEGRAM
  delete process.env.SOCIAL_EDITOR_MODE
  m = {
    server: await import('../server.mjs'),
    drafts: await import('../lib/drafts.mjs'),
  }
})

afterEach(() => {
  for (const key of ['SOCIAL_STATE_DIR', 'TELEGRAM_CHANNEL_ID', 'SOCIAL_ENABLE_PUBLISH_TOOL', 'SOCIAL_PUBLISH_ENABLED', 'SOCIAL_AUTOPUBLISH_TELEGRAM', 'SOCIAL_EDITOR_MODE']) {
    delete process.env[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('34. Scheduled editor MCP mode', () => {
  it('в scheduled-режиме tools/list содержит ровно три разрешённых инструмента', () => {
    process.env.SOCIAL_EDITOR_MODE = 'scheduled'
    const names = m.server.listTools().map((tool) => tool.name).sort()
    assert.deepEqual(names, [...ALLOWED].sort())
    for (const name of FORBIDDEN) assert.ok(!names.includes(name), name)
  })

  it('прямой вызов запрещённых инструментов отклоняется tool_not_allowed', async () => {
    process.env.SOCIAL_EDITOR_MODE = 'scheduled'
    for (const name of FORBIDDEN) {
      await assert.rejects(
        () => m.server.callTool(name, {}, async () => ({ ok: true, status: 200, text: async () => '' })),
        (error) => error.code === 'tool_not_allowed',
        name,
      )
    }
  })

  it('разрешённый draft_show работает в scheduled-режиме', async () => {
    process.env.SOCIAL_EDITOR_MODE = 'scheduled'
    const draft = m.drafts.createDraft({ platform: 'telegram', text: 'Тестовый черновик\n\nhttps://bukleb.ru/news' })
    const shown = await m.server.callTool('draft_show', { draftId: draft.id })
    assert.equal(shown.id, draft.id)
    assert.equal(shown.status, 'draft')
  })

  it('обычный MCP без режима сохраняет полный набор инструментов', () => {
    const names = m.server.listTools().map((tool) => tool.name)
    for (const name of ['draft_update', 'draft_mark_published', 'draft_manual_publish_check', 'draft_list', 'editor_plan', 'draft_create_checked', 'draft_show']) {
      assert.ok(names.includes(name), name)
    }
    assert.ok(!names.includes('publish_draft'))
    assert.ok(!names.includes('draft_create'))
  })

  it('headless-overlay включает scheduled-режим и выключает все publish-флаги', () => {
    const text = readFileSync(OVERLAY, 'utf8')
    assert.match(text, /SOCIAL_EDITOR_MODE:\s*"scheduled"/)
    for (const flag of ['SOCIAL_ENABLE_PUBLISH_TOOL', 'SOCIAL_PUBLISH_ENABLED', 'SOCIAL_AUTOPUBLISH_TELEGRAM']) {
      assert.match(text, new RegExp(`${flag}:\\s*"false"`))
    }
  })
})
