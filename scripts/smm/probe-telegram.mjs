#!/usr/bin/env node
// Read-only Telegram Bot API probe. Never logs the token or request URL.
const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim()
const CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim()
const API = 'https://api.telegram.org'
const TIMEOUT_MS = 15000

const report = { telegram: {} }

function skipped(reason) {
  return { status: 'skipped', reason }
}

function failed(errorCode, httpStatus) {
  const result = { status: 'failed', error_code: errorCode }
  if (Number.isInteger(httpStatus) && httpStatus > 0) result.http_status = httpStatus
  return result
}

async function call(method, params = {}) {
  const url = new URL(API + '/bot' + TOKEN + '/' + method)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(url, { signal: controller.signal })
    const payload = await response.json().catch(() => null)
    if (!response.ok || payload?.ok !== true) {
      return {
        ok: false,
        error: failed(
          Number.isInteger(payload?.error_code) ? payload.error_code : 'telegram_api_error',
          response.status,
        ),
      }
    }
    return { ok: true, payload }
  } catch (error) {
    return {
      ok: false,
      error: failed(error?.name === 'AbortError' ? 'timeout' : 'network_error'),
    }
  } finally {
    clearTimeout(timer)
  }
}

function emit(exitCode) {
  report.exit_code = exitCode
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = exitCode
}

async function main() {
  if (!TOKEN) {
    report.telegram.getMe = skipped('token_missing')
    report.telegram.getChat = skipped('token_missing')
    report.telegram.getChatMember = skipped('token_missing')
    emit(2)
    return
  }

  const me = await call('getMe')
  report.telegram.getMe = me.ok ? { status: 'ok' } : me.error

  if (!CHAT_ID) {
    report.telegram.getChat = skipped('target_missing')
    report.telegram.getChatMember = skipped('target_missing')
  } else if (!me.ok || !Number.isSafeInteger(me.payload?.result?.id)) {
    report.telegram.getChat = skipped('dependency_failed')
    report.telegram.getChatMember = skipped('dependency_failed')
  } else {
    const chat = await call('getChat', { chat_id: CHAT_ID })
    if (!chat.ok) {
      report.telegram.getChat = chat.error
      report.telegram.getChatMember = skipped('dependency_failed')
    } else if (chat.payload?.result?.type !== 'channel') {
      report.telegram.getChat = failed('target_not_channel')
      report.telegram.chat_type = chat.payload?.result?.type ?? null
      report.telegram.getChatMember = skipped('dependency_failed')
    } else {
      report.telegram.getChat = { status: 'ok' }
      report.telegram.chat_type = 'channel'

      const member = await call('getChatMember', {
        chat_id: CHAT_ID,
        user_id: me.payload.result.id,
      })
      if (!member.ok) {
        report.telegram.getChatMember = member.error
      } else {
        const memberStatus = member.payload?.result?.status ?? null
        const canPost = memberStatus === 'creator' ||
          (memberStatus === 'administrator' && member.payload?.result?.can_post_messages === true)
        report.telegram.getChatMember = canPost
          ? { status: 'ok' }
          : { status: 'failed', error_code: 'posting_permission_missing' }
        report.telegram.bot_rights = {
          status: memberStatus,
          can_post_messages: member.payload?.result?.can_post_messages === true,
        }
      }
    }
  }

  const required = [
    report.telegram.getMe,
    report.telegram.getChat,
    report.telegram.getChatMember,
  ]
  const exitCode = required.some((item) => item.status === 'failed')
    ? 1
    : required.some((item) => item.status === 'skipped')
      ? 3
      : 0
  emit(exitCode)
}

await main()
