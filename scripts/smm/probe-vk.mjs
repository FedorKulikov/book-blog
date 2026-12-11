#!/usr/bin/env node
// Read-only VK API probe. Never logs the token or request body.
const TOKEN = (process.env.VK_ACCESS_TOKEN || '').trim()
const GROUP = (process.env.VK_GROUP_ID || '').trim()
const API = 'https://api.vk.ru/method'
const VERSION = '5.199'
const TIMEOUT_MS = 15000

const report = { vk: {} }

function skipped(reason) {
  return { status: 'skipped', reason }
}

function failed(errorCode, httpStatus) {
  const result = { status: 'failed', error_code: errorCode }
  if (Number.isInteger(httpStatus) && httpStatus > 0) result.http_status = httpStatus
  return result
}

async function call(method, params = {}) {
  const body = new URLSearchParams({
    ...params,
    access_token: TOKEN,
    v: VERSION,
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(API + '/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      return { ok: false, error: failed('http_error', response.status) }
    }
    if (payload?.error) {
      return {
        ok: false,
        error: failed(
          Number.isInteger(payload.error.error_code) ? payload.error.error_code : 'vk_api_error',
          response.status,
        ),
      }
    }
    if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'response')) {
      return { ok: false, error: failed('invalid_response', response.status) }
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

function extractGroup(response) {
  if (Array.isArray(response)) return response[0] ?? null
  if (Array.isArray(response?.groups)) return response.groups[0] ?? null
  if (response?.groups && typeof response.groups === 'object') return response.groups
  return response && typeof response === 'object' ? response : null
}

async function main() {
  if (!TOKEN) {
    report.vk['groups.getById'] = skipped('token_missing')
    report.vk['wall.get'] = skipped('token_missing')
    report.vk.partnerStats = skipped('token_missing')
    emit(2)
    return
  }

  if (!GROUP) {
    report.vk['groups.getById'] = skipped('target_missing')
    report.vk['wall.get'] = skipped('target_missing')
    report.vk.partnerStats = skipped('method_not_verified')
    emit(3)
    return
  }

  const groups = await call('groups.getById', { group_id: GROUP })
  if (!groups.ok) {
    report.vk['groups.getById'] = groups.error
    report.vk['wall.get'] = skipped('dependency_failed')
  } else {
    const group = extractGroup(groups.payload.response)
    const groupId = Number(group?.id)
    if (!Number.isSafeInteger(groupId) || groupId <= 0) {
      report.vk['groups.getById'] = failed('invalid_group_response')
      report.vk['wall.get'] = skipped('dependency_failed')
    } else {
      report.vk['groups.getById'] = { status: 'ok' }
      report.vk.group = { id: groupId, type: group.type ?? null }

      const wall = await call('wall.get', {
        owner_id: String(-groupId),
        count: '1',
      })
      if (!wall.ok) {
        report.vk['wall.get'] = wall.error
      } else {
        const wallData = wall.payload.response
        report.vk['wall.get'] = { status: 'ok' }
        report.vk.wall = {
          total_count: Number.isInteger(wallData?.count) ? wallData.count : null,
          sample_items_count: Array.isArray(wallData?.items) ? wallData.items.length : null,
        }
      }
    }
  }

  // "partnerStats" is not a complete method name. Do not send an unverified API call.
  report.vk.partnerStats = skipped('exact_method_and_parameters_not_verified')

  const required = [
    report.vk['groups.getById'],
    report.vk['wall.get'],
  ]
  const exitCode = required.some((item) => item.status === 'failed')
    ? 1
    : required.some((item) => item.status === 'skipped')
      ? 3
      : 0
  emit(exitCode)
}

await main()
