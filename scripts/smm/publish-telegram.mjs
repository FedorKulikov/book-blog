#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { createClient } from '@supabase/supabase-js'

const MEDIA_BUCKET = 'smm-media'
const LEASE_SECONDS = 600
const MAX_CANONICAL_BYTES = 64 * 1024
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 20_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

class RunnerError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function compareCodePoints(left, right) {
  const a = Array.from(left, item => item.codePointAt(0) ?? 0)
  const b = Array.from(right, item => item.codePointAt(0) ?? 0)
  const count = Math.min(a.length, b.length)
  for (let index = 0; index < count; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return a.length - b.length
}

function canonicalizeJson(value, seen = new WeakSet(), depth = 0) {
  if (depth > 32) throw new RunnerError('payload_depth_invalid')
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      throw new RunnerError('payload_number_invalid')
    }
    return String(value)
  }
  if (typeof value !== 'object') throw new RunnerError('payload_value_invalid')
  if (seen.has(value)) throw new RunnerError('payload_circular')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items = []
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          throw new RunnerError('payload_sparse_array')
        }
        items.push(canonicalizeJson(value[index], seen, depth + 1))
      }
      return '[' + items.join(',') + ']'
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new RunnerError('payload_object_invalid')
    }
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.some(key => typeof key !== 'string')) {
      throw new RunnerError('payload_key_invalid')
    }
    const keys = ownKeys.sort(compareCodePoints)
    const fields = keys.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
        throw new RunnerError('payload_property_invalid')
      }
      return JSON.stringify(key) + ':' + canonicalizeJson(descriptor.value, seen, depth + 1)
    })
    return '{' + fields.join(',') + '}'
  } finally {
    seen.delete(value)
  }
}

function readConfig(env) {
  if (env.SMM_TELEGRAM_PUBLISH_ENABLED !== 'true') {
    throw new RunnerError('publisher_disabled')
  }

  const supabaseUrl = env.SUPABASE_URL || ''
  const secretKey = env.SUPABASE_SMM_RUNNER_SECRET_KEY || ''
  const botToken = env.TELEGRAM_BOT_TOKEN || ''
  const targetText = env.SMM_TELEGRAM_CHAT_ID || ''

  if (!/^https:\/\/[^/]+$/i.test(supabaseUrl)) throw new RunnerError('supabase_url_missing')
  if (!secretKey.startsWith('sb_secret_')) throw new RunnerError('runner_secret_missing')
  if (!botToken || botToken.length > 256 || /[\s/?#]/.test(botToken)) {
    throw new RunnerError('telegram_token_missing')
  }
  if (!/^-100\d+$/.test(targetText)) throw new RunnerError('telegram_target_invalid')

  const targetId = Number(targetText)
  if (!Number.isSafeInteger(targetId) || targetId >= 0) {
    throw new RunnerError('telegram_target_invalid')
  }

  return { supabaseUrl, secretKey, botToken, targetId }
}

function requireRecord(value, code) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RunnerError(code)
  }
  return value
}

function validUtcDate(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|\+00:00)$/.test(value)
  ) {
    return false
  }
  const date = new Date(value)
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 19) === value.slice(0, 19)
}

function validateClaim(row, runId, config, now) {
  requireRecord(row, 'claim_invalid')
  if (
    typeof row.id !== 'string' ||
    !UUID_PATTERN.test(row.id) ||
    row.run_id !== runId ||
    row.status !== 'claimed' ||
    row.platform !== 'telegram' ||
    typeof row.payload_canonical !== 'string' ||
    Buffer.byteLength(row.payload_canonical, 'utf8') > MAX_CANONICAL_BYTES ||
    typeof row.payload_hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.payload_hash) ||
    !validUtcDate(row.scheduled_at)
  ) {
    throw new RunnerError('claim_invalid')
  }

  let payload
  try {
    payload = JSON.parse(row.payload_canonical)
  } catch {
    throw new RunnerError('payload_json_invalid')
  }
  requireRecord(payload, 'payload_invalid')

  if (
    Object.keys(payload).sort().join(',') !==
      'addressee,attachments,body,image,options,platform,scheduled_at' ||
    payload.platform !== 'telegram' ||
    !validUtcDate(payload.scheduled_at) ||
    Date.parse(payload.scheduled_at) !== Date.parse(row.scheduled_at) ||
    canonicalizeJson(payload) !== row.payload_canonical ||
    sha256Hex(row.payload_canonical) !== row.payload_hash
  ) {
    throw new RunnerError('payload_integrity_failed')
  }

  const addressee = requireRecord(payload.addressee, 'payload_addressee_invalid')
  if (
    typeof addressee.chat_id !== 'number' ||
    !Number.isSafeInteger(addressee.chat_id) ||
    addressee.chat_id !== config.targetId ||
    Object.keys(addressee).some(key => !['chat_id', 'chat_username'].includes(key))
  ) {
    throw new RunnerError('telegram_target_not_allowed')
  }
  if (
    addressee.chat_username !== undefined &&
    (typeof addressee.chat_username !== 'string' ||
      !/^@[A-Za-z0-9_]{5,32}$/.test(addressee.chat_username))
  ) {
    throw new RunnerError('telegram_username_invalid')
  }

  if (typeof payload.body !== 'string' || !payload.body.trim() || payload.body.includes('\u0000')) {
    throw new RunnerError('telegram_body_invalid')
  }
  if (!Array.isArray(payload.attachments) || payload.attachments.length > 10) {
    throw new RunnerError('attachments_invalid')
  }
  if (payload.attachments.length > 0) {
    throw new RunnerError('telegram_attachments_not_supported')
  }

  const options = requireRecord(payload.options, 'telegram_options_invalid')
  if (
    Object.keys(options).some(key => !['link_preview', 'disable_notification'].includes(key)) ||
    Object.values(options).some(value => typeof value !== 'boolean')
  ) {
    throw new RunnerError('telegram_options_invalid')
  }

  if (!validUtcDate(payload.scheduled_at)) throw new RunnerError('schedule_invalid')
  const scheduledAt = new Date(payload.scheduled_at).getTime()
  if (scheduledAt > now.getTime()) {
    return { deferred: true, postId: row.id }
  }

  if (payload.image !== null) {
    const image = requireRecord(payload.image, 'image_invalid')
    if (
      Object.keys(image).sort().join(',') !== 'bytes,path,sha256' ||
      typeof image.path !== 'string' ||
      image.path.length > 240 ||
      !image.path.startsWith('smm/') ||
      image.path.split('/').some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(part)) ||
      typeof image.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(image.sha256) ||
      !Number.isSafeInteger(image.bytes) ||
      image.bytes < 1 ||
      image.bytes > MAX_IMAGE_BYTES
    ) {
      throw new RunnerError('image_invalid')
    }
    if (Array.from(payload.body).length > 1024) {
      throw new RunnerError('telegram_caption_too_long')
    }
  } else if (Array.from(payload.body).length > 4096) {
    throw new RunnerError('telegram_text_too_long')
  }

  return { deferred: false, postId: row.id, payload }
}

function detectImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', extension: 'jpg' }
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', extension: 'png' }
  }
  throw new RunnerError('image_format_unsupported')
}

async function downloadAndVerifyImage(client, image) {
  let result
  try {
    result = await client.storage.from(MEDIA_BUCKET).download(image.path)
  } catch {
    throw new RunnerError('media_download_failed')
  }
  if (result?.error || !result?.data || typeof result.data.arrayBuffer !== 'function') {
    throw new RunnerError('media_download_failed')
  }

  if (
    !Number.isSafeInteger(result.data.size) ||
    result.data.size !== image.bytes ||
    result.data.size > MAX_IMAGE_BYTES
  ) {
    throw new RunnerError('media_size_mismatch')
  }

  let bytes
  try {
    bytes = new Uint8Array(await result.data.arrayBuffer())
  } catch {
    throw new RunnerError('media_download_failed')
  }
  if (sha256Hex(bytes) !== image.sha256) {
    throw new RunnerError('media_hash_mismatch')
  }

  const detected = detectImageMime(bytes)
  const storageMime = typeof result.data.type === 'string' ? result.data.type.toLowerCase() : ''
  if (storageMime && storageMime !== detected.mime) {
    throw new RunnerError('media_type_mismatch')
  }

  return { bytes, ...detected }
}

async function callRpc(client, name, args) {
  let result
  try {
    result = await client.rpc(name, args)
  } catch {
    throw new RunnerError('database_rpc_failed')
  }
  if (result?.error) throw new RunnerError('database_rpc_failed')
  return result?.data
}

async function sendTelegram(config, payload, image, fetchImpl) {
  const hasImage = image !== null
  const method = hasImage ? 'sendPhoto' : 'sendMessage'
  const url = 'https://api.telegram.org/bot' + config.botToken + '/' + method
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  try {
    let body
    const notification = payload.options.disable_notification === true

    if (hasImage) {
      body = new FormData()
      body.append('chat_id', String(config.targetId))
      body.append('caption', payload.body)
      body.append('disable_notification', String(notification))
      body.append(
        'photo',
        new Blob([image.bytes], { type: image.mime }),
        'approved-image.' + image.extension,
      )
    } else {
      const requestBody = {
        chat_id: config.targetId,
        text: payload.body,
        disable_notification: notification,
      }
      if (payload.options.link_preview === false) {
        requestBody.link_preview_options = { is_disabled: true }
      }
      body = JSON.stringify(requestBody)
    }

    const response = await fetchImpl(url, {
      method: 'POST',
      headers: hasImage ? undefined : { 'content-type': 'application/json' },
      body,
      signal: controller.signal,
    })
    const responseJson = await response.json().catch(() => null)

    if (response.status >= 500) {
      return { status: 'unknown', code: 'telegram_server_error' }
    }

    if (!response.ok || responseJson?.ok !== true) {
      const errorCode = Number.isInteger(responseJson?.error_code)
        ? responseJson.error_code
        : null
      if (
        response.status >= 500 ||
        (errorCode !== null && errorCode >= 500)
      ) {
        return { status: 'unknown', code: 'telegram_server_error' }
      }
      if (
        (response.status >= 400 && response.status < 500) ||
        (errorCode !== null && errorCode >= 400 && errorCode < 500)
      ) {
        return {
          status: 'failed',
          code: 'telegram_rejected_' + (errorCode ?? response.status),
        }
      }
      return { status: 'unknown', code: 'telegram_response_uncertain' }
    }

    const message = responseJson.result
    if (
      !message ||
      !Number.isSafeInteger(message.message_id) ||
      !message.chat ||
      message.chat.id !== config.targetId
    ) {
      return { status: 'unknown', code: 'telegram_receipt_invalid' }
    }

    const username = payload.addressee.chat_username?.replace(/^@/, '')
    const externalUrl = username
      ? 'https://t.me/' + username + '/' + message.message_id
      : null
    const responseForHash = {
      chat_id: message.chat.id,
      message_id: message.message_id,
      date: Number.isSafeInteger(message.date) ? message.date : null,
      method,
    }

    return {
      status: 'published',
      externalId: String(message.message_id),
      externalUrl,
      responseHash: sha256Hex(canonicalizeJson(responseForHash)),
    }
  } catch (error) {
    return {
      status: 'unknown',
      code: error?.name === 'AbortError' ? 'telegram_timeout' : 'telegram_network_error',
    }
  } finally {
    clearTimeout(timer)
  }
}

async function bestEffortUnknown(client, postId, runId, reason) {
  try {
    const marked = await callRpc(client, 'smm_mark_unknown', {
      p_post_id: postId,
      p_run_id: runId,
      p_reason: reason,
    })
    return marked === true
  } catch {
    // Expired sending leases are recovered to unknown by a separate claim run.
    return false
  }
}

async function finishFailed(client, postId, runId, code) {
  try {
    const finished = await callRpc(client, 'smm_finish_failed', {
      p_post_id: postId,
      p_run_id: runId,
      p_error_code: code,
      p_known_unsent: true,
    })
    return finished === true
  } catch {
    // An unfinalized claimed lease expires back to approved; a sending lease expires to unknown.
    return false
  }
}

export async function publishTelegramOnce(dependencies = {}) {
  const env = dependencies.env || process.env
  if (env.SMM_TELEGRAM_PUBLISH_ENABLED !== 'true') {
    return { status: 'disabled' }
  }

  let config
  try {
    config = readConfig(env)
  } catch (error) {
    return { status: 'configuration_error', code: error?.code || 'configuration_invalid' }
  }

  const createSupabaseClient = dependencies.createSupabaseClient || createClient
  const fetchImpl = dependencies.fetchImpl || fetch
  const now = dependencies.now ? dependencies.now() : new Date()
  const runId = dependencies.runId || randomUUID()

  let client
  try {
    client = createSupabaseClient(config.supabaseUrl, config.secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: { fetch: fetchImpl },
    })
  } catch {
    return { status: 'database_unavailable', code: 'client_initialization_failed' }
  }

  try {
    await callRpc(client, 'smm_recover_expired_leases', {})
  } catch {
    return { status: 'database_unavailable', code: 'lease_recovery_failed' }
  }

  let claimed
  try {
    claimed = await callRpc(client, 'smm_claim_post', {
      p_run_id: runId,
      p_platform: 'telegram',
      p_lease_seconds: LEASE_SECONDS,
    })
  } catch {
    return { status: 'database_unavailable', code: 'claim_failed' }
  }

  if (!Array.isArray(claimed)) {
    return { status: 'database_unavailable', code: 'claim_response_invalid' }
  }
  if (claimed.length === 0) return { status: 'idle' }
  if (claimed.length !== 1) {
    return { status: 'invariant_error', code: 'claim_returned_multiple_rows' }
  }

  const row = claimed[0]
  const postId = row?.id
  if (typeof postId !== 'string' || !UUID_PATTERN.test(postId)) {
    return { status: 'invariant_error', code: 'claim_row_invalid' }
  }

  let validated
  let image = null
  try {
    validated = validateClaim(row, runId, config, now)
    if (validated.deferred) {
      try {
        await callRpc(client, 'smm_release_claim', {
          p_post_id: postId,
          p_run_id: runId,
        })
      } catch {
        // Lease recovery will return an expired claimed post to approved.
      }
      return { status: 'deferred', postId }
    }
    if (validated.payload.image !== null) {
      image = await downloadAndVerifyImage(client, validated.payload.image)
    }
  } catch (error) {
    const code = error?.code || 'preflight_failed'
    const finalized = await finishFailed(client, postId, runId, code)
    return {
      status: 'failed',
      code,
      postId,
      finalized,
    }
  }

  let started
  try {
    started = await callRpc(client, 'smm_start_sending', {
      p_post_id: postId,
      p_run_id: runId,
      p_lease_seconds: LEASE_SECONDS,
    })
  } catch {
    // The RPC response may be lost after the DB transition. No Telegram request was sent;
    // leave lease recovery to distinguish claimed (approved again) from sending (unknown).
    return { status: 'state_uncertain_before_send', code: 'sending_claim_failed', postId }
  }
  if (started !== true) {
    try {
      await callRpc(client, 'smm_release_claim', {
        p_post_id: postId,
        p_run_id: runId,
      })
    } catch {
      // If the release response is lost, expired claimed-lease recovery remains safe.
    }
    return { status: 'not_sent', code: 'sending_claim_lost', postId }
  }

  const outcome = await sendTelegram(config, validated.payload, image, fetchImpl)

  if (outcome.status === 'published') {
    try {
      const saved = await callRpc(client, 'smm_finish_published', {
        p_post_id: postId,
        p_run_id: runId,
        p_external_id: outcome.externalId,
        p_external_url: outcome.externalUrl,
        p_response_hash: outcome.responseHash,
      })
      if (saved === true) return { status: 'published', postId }
    } catch {
      // The Telegram call succeeded but the receipt could not be saved: never resend.
    }
    const marked = await bestEffortUnknown(client, postId, runId, 'receipt_write_failed')
    return {
      status: 'unknown',
      code: 'receipt_write_failed',
      postId,
      marked,
    }
  }

  if (outcome.status === 'failed') {
    const finalized = await finishFailed(client, postId, runId, outcome.code)
    return { status: 'failed', code: outcome.code, postId, finalized }
  }

  const marked = await bestEffortUnknown(client, postId, runId, outcome.code)
  return { status: 'unknown', code: outcome.code, postId, marked }
}

async function main() {
  const result = await publishTelegramOnce()
  console.log(JSON.stringify(result))
  if (!['idle', 'published', 'deferred', 'disabled'].includes(result.status)) {
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
