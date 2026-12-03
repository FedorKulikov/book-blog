import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))
const telegramScript = path.join(here, 'probe-telegram.mjs')
const vkScript = path.join(here, 'probe-vk.mjs')

// Every outbound request is intercepted; unknown endpoints throw to keep tests offline.
const mockFetch = [
  "const scenario = process.env.MOCK_SCENARIO || 'success'",
  'globalThis.fetch = async (input, init = {}) => {',
  '  const url = new URL(input)',
  "  const method = url.pathname.split('/').pop()",
  "  if (url.hostname === 'api.telegram.org') {",
  "    if (method === 'getMe') return new Response(JSON.stringify({ ok: true, result: { id: 101 } }), { status: 200 })",
  "    if (method === 'getChat') {",
  "      if (scenario === 'telegram-chat-failure') return new Response(JSON.stringify({ ok: false, error_code: 403 }), { status: 200 })",
  "      return new Response(JSON.stringify({ ok: true, result: { type: 'channel' } }), { status: 200 })",
  '    }',
  "    if (method === 'getChatMember') {",
  "      const result = scenario === 'telegram-no-post-right' ? { status: 'member' } : { status: 'administrator', can_post_messages: true }",
  '      return new Response(JSON.stringify({ ok: true, result }), { status: 200 })',
  '    }',
  '  }',
  "  if (url.hostname === 'api.vk.ru') {",
  "    if (method === 'groups.getById') {",
  "      if (scenario === 'vk-group-failure') return new Response(JSON.stringify({ error: { error_code: 5 } }), { status: 200 })",
  "      return new Response(JSON.stringify({ response: [{ id: 321, type: 'group' }] }), { status: 200 })",
  '    }',
  "    if (method === 'wall.get') {",
  "      if (scenario === 'vk-wall-failure') return new Response(JSON.stringify({ error: { error_code: 15 } }), { status: 200 })",
  "      return new Response(JSON.stringify({ response: { count: 8, items: [{ id: 1 }] } }), { status: 200 })",
  '    }',
  '  }',
  "  throw new Error('Unexpected or unapproved mocked API method')",
  '}',
].join('\n')
const preloadUrl = 'data:text/javascript,' + encodeURIComponent(mockFetch)

function run(scriptPath, env = {}, scenario = 'success') {
  const child = spawnSync(process.execPath, ['--import', preloadUrl, scriptPath], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      PATH: process.env.PATH || '',
      MOCK_SCENARIO: scenario,
      ...env,
    },
  })
  assert.equal(child.error, undefined, child.error?.message)
  assert.equal(child.signal, null)
  assert.equal(child.stderr, '')
  return {
    code: child.status,
    report: JSON.parse(child.stdout),
  }
}

test('Telegram: missing token returns 2 without a request', () => {
  const { code, report } = run(telegramScript)
  assert.equal(code, 2)
  assert.equal(report.telegram.getMe.status, 'skipped')
  assert.equal(report.telegram.getChat.status, 'skipped')
})

test('Telegram: missing channel ID returns 3 after getMe', () => {
  const { code, report } = run(telegramScript, { TELEGRAM_BOT_TOKEN: 'test-token' })
  assert.equal(code, 3)
  assert.equal(report.telegram.getMe.status, 'ok')
  assert.equal(report.telegram.getChat.reason, 'target_missing')
})

test('Telegram: all required read-only checks return 0', () => {
  const { code, report } = run(telegramScript, {
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '@private-test-channel',
  })
  assert.equal(code, 0)
  assert.equal(report.telegram.getChatMember.status, 'ok')
})

test('Telegram: API failure or missing posting right returns 1', () => {
  const failedChat = run(telegramScript, {
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '@private-test-channel',
  }, 'telegram-chat-failure')
  assert.equal(failedChat.code, 1)
  assert.equal(failedChat.report.telegram.getChatMember.status, 'skipped')

  const missingRight = run(telegramScript, {
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '@private-test-channel',
  }, 'telegram-no-post-right')
  assert.equal(missingRight.code, 1)
  assert.equal(missingRight.report.telegram.getChatMember.error_code, 'posting_permission_missing')
})

test('VK: missing token returns 2 without a request', () => {
  const { code, report } = run(vkScript)
  assert.equal(code, 2)
  assert.equal(report.vk['groups.getById'].status, 'skipped')
})

test('VK: missing group ID returns 3 without a request', () => {
  const { code, report } = run(vkScript, { VK_ACCESS_TOKEN: 'test-token' })
  assert.equal(code, 3)
  assert.equal(report.vk['groups.getById'].reason, 'target_missing')
})

test('VK: required read-only checks return 0 and partnerStats stays skipped', () => {
  const { code, report } = run(vkScript, {
    VK_ACCESS_TOKEN: 'test-token',
    VK_GROUP_ID: 'book-community',
  })
  assert.equal(code, 0)
  assert.equal(report.vk['groups.getById'].status, 'ok')
  assert.equal(report.vk['wall.get'].status, 'ok')
  assert.equal(report.vk.partnerStats.status, 'skipped')
})

test('VK: required method failures return 1', () => {
  const groupFailure = run(vkScript, {
    VK_ACCESS_TOKEN: 'test-token',
    VK_GROUP_ID: 'book-community',
  }, 'vk-group-failure')
  assert.equal(groupFailure.code, 1)
  assert.equal(groupFailure.report.vk['wall.get'].status, 'skipped')

  const wallFailure = run(vkScript, {
    VK_ACCESS_TOKEN: 'test-token',
    VK_GROUP_ID: 'book-community',
  }, 'vk-wall-failure')
  assert.equal(wallFailure.code, 1)
  assert.equal(wallFailure.report.vk['wall.get'].status, 'failed')
})
