// Черновики, состояния и гейт публикации.
//
// Состояния: draft → sending → published | failed | unknown
//  - повтор запрещён для sending, unknown, published;
//  - после failed нужна новая отметка владельца;
//  - предварительные проверки (права бота, domain сообщества) при сбое дают failed:
//    публикация ещё не выполнялась;
//  - unknown остаётся только для сетевого сбоя непосредственно при отправке.
// Идентификатор черновика проверяется как UUID до любой файловой операции.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { approvalsDir, append, draftsDir, stateDir } from './journal.mjs'
import { assertDraftId } from './ids.mjs'
import { evaluate, readJournal } from './gate.mjs'
import { readLockInfo, withLock, withLockSync } from './lock.mjs'
import { copyImageIntoDraftStorage, readVerifiedDraftImage } from './media.mjs'
import {
  SocialError, assertTelegramCanPost, assertTelegramTarget, assertVkTarget, config,
  telegram, telegramSendPhoto, vk, vkAssertDomain, vkUploadWallPhoto,
} from './api.mjs'

const FORBIDDEN_TO_REPEAT = new Set(['sending', 'unknown', 'published'])
const API_ERROR_CODES = new Set(['telegram_api_error', 'vk_api_error', 'telegram_post_right_missing'])
const draftLockDir = () => join(stateDir(), 'locks', 'draft-state')
const lockOptions = { code: 'draft_lock_busy', lockName: 'draft' }

export function readDraftLockInfo() {
  return readLockInfo(draftLockDir())
}

export async function withDraftStateLock(fn, options = {}) {
  return withLock(draftLockDir(), fn, { ...lockOptions, timeoutMs: options.lockTimeoutMs ?? 60000 })
}

// Любая операция с существующими черновиками требует целого журнала:
// отсутствие журнала при наличии черновиков или повреждённая строка — отказ.
export function assertJournalUsable() {
  const journal = readJournal()
  if (journal.present && !journal.complete) throw new SocialError('journal_incomplete')
  if (!journal.present && listDrafts().length > 0) throw new SocialError('journal_incomplete')
  return journal
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new SocialError('canonical_number_forbidden')
  return JSON.stringify(value === undefined ? null : value)
}

export const payloadHash = (payload) => createHash('sha256').update(canonical(payload), 'utf8').digest('hex')

const draftPath = (id) => join(draftsDir(), assertDraftId(id) + '.json')
const approvalPath = (id) => join(approvalsDir(), assertDraftId(id) + '.json')

function readJson(path, code) {
  if (!existsSync(path)) throw new SocialError(code)
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { throw new SocialError('state_corrupted') }
}

const writeDraft = (draft) => {
  mkdirSync(draftsDir(), { recursive: true })
  const path = draftPath(draft.id)
  const tmp = `${path}.tmp-${randomUUID()}`
  writeFileSync(tmp, JSON.stringify(draft, null, 2), 'utf8')
  renameSync(tmp, path)
  return draft
}

function createDraftBody(input = {}) {
  const platform = String(input.platform || '')
  if (platform !== 'telegram' && platform !== 'vk') throw new SocialError('platform_not_allowed')
  const text = String(input.text || '').trim()
  if (!text) throw new SocialError('text_required')
  if (text.length > 4096) throw new SocialError('text_too_long')
  // Telegram Bot API ограничивает подпись фотографии 1024 символами.
  // Array.from считает Unicode code points, не UTF-16 code units.
  const hasImageInput = Boolean(String(input.imagePath ?? '').trim())
  const captionLength = Array.from(text).length
  if (platform === 'telegram' && hasImageInput && captionLength > 1024) {
    throw new SocialError('telegram_caption_too_long', String(captionLength))
  }
  const attachments = input.attachments ?? []
  if (!Array.isArray(attachments) || attachments.length > 0) throw new SocialError('attachments_not_supported_yet')

  const id = randomUUID()
  // Копия делается до записи черновика: публикуется только сохранённый файл.
  const image = copyImageIntoDraftStorage(id, input.imagePath)
  const { telegramChatId, vkGroupId } = config()
  const payload = {
    platform,
    text,
    imageSha256: image?.sha256 ?? null,
    imageBytes: image?.bytes ?? null,
    scheduledAt: input.scheduledAt ? String(input.scheduledAt) : null,
    target: platform === 'telegram' ? String(telegramChatId || '') : `-${vkGroupId || ''}`,
  }
  const draft = {
    id,
    ...payload,
    imageStoredPath: image?.storedPath ?? null,
    payloadHash: payloadHash(payload),
    status: 'draft',
    createdAt: new Date().toISOString(),
  }
  writeDraft(draft)
  append({ op: 'draft_create', draftId: id, platform, textLength: text.length, imageSha256: image?.sha256 ?? null })
  return draft
}

// Создание без захвата блокировки: вызывается только тем, кто уже держит
// draft-state lock (например, draftCreateChecked), чтобы избежать вложенного
// захвата одной и той же блокировки.
export function createDraftUnlocked(input = {}) {
  assertJournalUsable()
  return createDraftBody(input)
}

export function createDraft(input = {}) {
  return withLockSync(draftLockDir(), () => createDraftUnlocked(input), lockOptions)
}

export function listDrafts() {
  if (!existsSync(draftsDir())) return []
  return readdirSync(draftsDir()).filter((f) => f.endsWith('.json')).map((f) => readJson(join(draftsDir(), f), 'state_corrupted'))
}

export const readDraft = (id) => readJson(draftPath(id), 'draft_not_found')

// Редактировать можно только черновик в статусе draft: отправленные,
// отправляющиеся и неопределившиеся записи не меняются, чтобы текст черновика
// не разошёлся с тем, что уже могло уйти в канал.
export const EDITABLE_STATUSES = new Set(['draft'])

export async function updateDraft(id, text, options = {}) {
  return withLock(draftLockDir(), async () => {
    assertJournalUsable()
    const draftId = assertDraftId(id)
    const draft = readDraft(draftId)
  if (draft.platform !== 'telegram') throw new SocialError('platform_not_allowed')
  if (!EDITABLE_STATUSES.has(draft.status)) throw new SocialError('draft_update_status_forbidden', draft.status)

  const next = String(text ?? '').trim()
  if (!next) throw new SocialError('text_required')
  if (next.length > 4096) throw new SocialError('text_too_long')
  const captionLength = Array.from(next).length
  if (draft.imageStoredPath && captionLength > 1024) {
    throw new SocialError('telegram_caption_too_long', String(captionLength))
  }

  // Обновление проходит те же проверки, что и публикация, а сам черновик
  // исключается из истории, чтобы не конфликтовать со своей же записью.
  const decision = await evaluate({
    text: next,
    draftId,
    status: draft.status,
    hasImage: Boolean(draft.imageStoredPath),
    dryRun: true,
    checkLinks: options.checkLinks !== false,
    fetchImpl: options.fetchImpl,
  })
  const policyReasons = decision.reasons.filter((reason) => reason !== 'dry_run')
  if (policyReasons.length > 0) {
    throw new SocialError('draft_update_gate_blocked', policyReasons.join(','))
  }

  // payloadHash пересчитывается по тем же полям, что и при создании, поэтому
  // любое прежнее одобрение владельца перестаёт соответствовать черновику.
  const payload = {
    platform: draft.platform,
    text: next,
    imageSha256: draft.imageSha256 ?? null,
    imageBytes: draft.imageBytes ?? null,
    scheduledAt: draft.scheduledAt ?? null,
    target: draft.target,
  }
  const approvalExisted = existsSync(approvalPath(draftId))
  if (approvalExisted) rmSync(approvalPath(draftId))

  const updated = writeDraft({
    ...draft,
    text: next,
    payloadHash: payloadHash(payload),
    updatedAt: new Date().toISOString(),
  })
  // Текст в журнал не пишется — только идентификатор, длина и факт снятия одобрения.
    append({ op: 'draft_update', draftId, textLength: next.length, approvalCleared: approvalExisted })
    return updated
  }, { ...lockOptions, timeoutMs: options.lockTimeoutMs ?? 60000 })
}

function normalizeMessageId(value) {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value > 0) return value
    throw new SocialError('message_id_invalid')
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  throw new SocialError('message_id_invalid')
}

function normalizePublishedAt(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(time)) throw new SocialError('published_at_invalid')
  return new Date(time).toISOString()
}

// Регистрация публикации, выполненной вручную в Telegram. Сетевых вызовов нет:
// инструмент только фиксирует подтверждённый факт. Черновик переводится в
// published атомарно под общей блокировкой; messageId уникален между черновиками.
export async function markDraftPublished(input = {}) {
  return withLock(draftLockDir(), async () => {
    const id = assertDraftId(input.draftId)
    const draft = readDraft(id)
    if (draft.platform !== 'telegram') throw new SocialError('draft_platform_mismatch')
    if (draft.target !== '@bukleb') throw new SocialError('draft_target_mismatch')
    if (typeof input.expectedPayloadHash !== 'string' || !input.expectedPayloadHash
      || draft.payloadHash !== input.expectedPayloadHash) {
      throw new SocialError('draft_payload_hash_mismatch')
    }
    const messageId = normalizeMessageId(input.messageId)
    const publishedAt = normalizePublishedAt(input.publishedAt)

    const journal = assertJournalUsable()
    for (const other of listDrafts()) {
      if (other.id !== id && other.externalId != null && String(other.externalId) === String(messageId)) {
        throw new SocialError('message_id_already_used')
      }
    }
    for (const record of journal.records) {
      if (record.op === 'publish_result' && record.draftId !== id
        && record.externalId != null && String(record.externalId) === String(messageId)) {
        throw new SocialError('message_id_already_used')
      }
    }

    const existing = journal.records.find((record) => record.op === 'publish_result'
      && record.draftId === id && record.outcome === 'published')

    if (draft.status === 'published') {
      if (draft.manual !== true || draft.externalId == null || String(draft.externalId) !== String(messageId)) {
        throw new SocialError('draft_already_published')
      }
      if (existing) {
        if (existing.manual !== true || String(existing.externalId) !== String(messageId)) {
          throw new SocialError('draft_state_inconsistent')
        }
        return draft
      }
      // Черновик уже published, но событие в журнале отсутствует: безопасно
      // восстанавливаем его ровно один раз (повторный вызов увидит запись).
      append({
        op: 'publish_result',
        draftId: id,
        platform: 'telegram',
        outcome: 'published',
        manual: true,
        externalId: messageId,
        postUrl: draft.postUrl ?? telegramLink(messageId),
        publishedAt: draft.publishedAt ?? publishedAt,
      })
      return draft
    }
    if (draft.status !== 'draft') throw new SocialError('draft_mark_status_forbidden', draft.status)
    if (existing) throw new SocialError('draft_state_inconsistent')

    const updated = writeDraft({
      ...draft,
      status: 'published',
      externalId: messageId,
      postUrl: telegramLink(messageId),
      publishedAt,
      manual: true,
      updatedAt: new Date().toISOString(),
    })
    // Текст поста в журнал не пишется — только идентификаторы и факт публикации.
    append({
      op: 'publish_result',
      draftId: id,
      platform: 'telegram',
      outcome: 'published',
      manual: true,
      externalId: messageId,
      postUrl: updated.postUrl,
      publishedAt,
    })
    return updated
  }, { ...lockOptions, timeoutMs: input.lockTimeoutMs ?? 60000 })
}

export function approvalState(id) {
  const path = approvalPath(id)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

export function approveDraft(id, owner) {
  return withLockSync(draftLockDir(), () => {
    assertJournalUsable()
    const draft = readDraft(id)
    const approval = { draftId: draft.id, payloadHash: draft.payloadHash, approvedBy: String(owner || 'owner'), approvedAt: new Date().toISOString() }
    mkdirSync(approvalsDir(), { recursive: true })
    writeFileSync(approvalPath(draft.id), JSON.stringify(approval, null, 2), 'utf8')
    append({ op: 'draft_approve', draftId: draft.id, approvedBy: approval.approvedBy })
    return approval
  }, lockOptions)
}

export function revokeDraft(id) {
  return withLockSync(draftLockDir(), () => {
    assertJournalUsable()
    const draftId = assertDraftId(id)
    const path = approvalPath(draftId)
    if (existsSync(path)) rmSync(path)
    append({ op: 'draft_revoke', draftId })
    return { draftId, approved: false }
  }, lockOptions)
}

export function resolveUnknown(id, resolution, data = {}) {
  return withLockSync(draftLockDir(), () => {
    assertJournalUsable()
    const draftId = assertDraftId(id)
    const draft = readDraft(draftId)
    if (draft.status !== 'unknown') throw new SocialError('draft_not_unknown', draft.status)
    if (resolution === 'published') {
      const updated = writeDraft({ ...draft, status: 'published', externalId: data.externalId ?? null, postUrl: data.postUrl ?? null, resolvedAt: new Date().toISOString(), resolvedBy: data.owner || 'owner' })
      append({ op: 'resolve_unknown', draftId, result: 'published' })
      return updated
    }
    if (resolution === 'absent') {
      const updated = writeDraft({ ...draft, status: 'failed', failedAt: new Date().toISOString(), lastError: 'unknown_confirmed_absent', resolvedBy: data.owner || 'owner' })
      append({ op: 'resolve_unknown', draftId, result: 'absent' })
      return updated
    }
    throw new SocialError('resolve_mode_invalid', String(resolution))
  }, lockOptions)
}

function telegramLink(messageId) {
  const username = process.env.TELEGRAM_CHANNEL_USERNAME || ''
  const chatId = config().telegramChatId.replace('-100', '')
  return username ? `https://t.me/${username}/${messageId}` : `https://t.me/c/${chatId}/${messageId}`
}

export async function publishDraft(id, fetchImpl) {
  return withLock(draftLockDir(), async () => {
    assertJournalUsable()
    const draft = readDraft(id)
    if (FORBIDDEN_TO_REPEAT.has(draft.status)) throw new SocialError('publish_state_forbidden', draft.status)

  // Автопубликация включается владельцем отдельным флагом и действует только
  // для Telegram. VK и ручной режим по-прежнему требуют отметку владельца.
  const autonomousTelegram = draft.platform === 'telegram'
    && process.env.SOCIAL_AUTOPUBLISH_TELEGRAM === 'true'
  if (!autonomousTelegram) {
    const approval = approvalState(draft.id)
    if (!approval) throw new SocialError('publish_requires_owner_approval')
    if (approval.payloadHash !== draft.payloadHash) throw new SocialError('approval_hash_mismatch')
    if (draft.status === 'failed' && !(Date.parse(approval.approvedAt) > Date.parse(draft.failedAt || 0))) {
      throw new SocialError('publish_requires_fresh_approval')
    }
  }
  // Это общий сетевой выключатель: автопубликация невозможна без него.
  if (process.env.SOCIAL_PUBLISH_ENABLED !== 'true') throw new SocialError('publish_disabled')

  let sending = null
  let phase = 'preflight'
  try {
    sending = writeDraft({ ...draft, status: 'sending', sendingStartedAt: new Date().toISOString(), attempts: (draft.attempts || 0) + 1 })
    const verifiedImage = readVerifiedDraftImage(draft.imageStoredPath, draft.imageSha256, draft.imageBytes)

    if (draft.platform === 'telegram') {
      assertTelegramTarget(draft.target)
      await assertTelegramCanPost(fetchImpl)
      phase = 'send'
      const result = draft.imageStoredPath
        ? await telegramSendPhoto(draft.target, draft.imageStoredPath, draft.text, fetchImpl, verifiedImage)
        : await telegram('sendMessage', { chat_id: draft.target, text: draft.text }, fetchImpl)
      const messageId = result?.message_id ?? null
      const updated = writeDraft({ ...sending, status: 'published', externalId: messageId, postUrl: messageId ? telegramLink(messageId) : null, publishedAt: new Date().toISOString() })
      append({ op: 'publish_result', draftId: draft.id, platform: 'telegram', outcome: 'published', externalId: messageId, postUrl: updated.postUrl })
      return updated
    }

    assertVkTarget(draft.target)
    await vkAssertDomain(fetchImpl)
    const params = { owner_id: draft.target, from_group: 1, message: draft.text }
    if (draft.scheduledAt) params.publish_date = Math.floor(Date.parse(draft.scheduledAt) / 1000)
    if (draft.imageStoredPath) params.attachments = await vkUploadWallPhoto(draft.imageStoredPath, fetchImpl, verifiedImage)
    // До wall.post сетевой сбой означает failed: запись ещё не отправлялась.
    phase = 'send'
    const result = await vk('wall.post', params, fetchImpl)
    const postId = result?.post_id ?? null
    const updated = writeDraft({ ...sending, status: 'published', externalId: postId, postUrl: postId ? `https://vk.com/wall${draft.target}_${postId}` : null, publishedAt: new Date().toISOString() })
    append({ op: 'publish_result', draftId: draft.id, platform: 'vk', outcome: 'published', externalId: postId, postUrl: updated.postUrl })
    return updated
  } catch (error) {
    // До отправки — failed (ничего не ушло). Ошибка API — failed. Только сетевой
    // сбой во время самой отправки даёт unknown.
    const definite = phase === 'preflight' || API_ERROR_CODES.has(error?.code)
    const status = definite ? 'failed' : 'unknown'
    writeDraft({ ...sending, status, ...(status === 'failed' ? { failedAt: new Date().toISOString() } : {}), lastError: error?.code ?? 'error' })
    append({ op: 'publish_result', draftId: draft.id, platform: draft.platform, outcome: status, phase, code: error?.code ?? 'error' })
    throw error
  }
  }, lockOptions)
}