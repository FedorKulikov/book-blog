// Черновики, состояния и гейт публикации.
//
// Состояния: draft → sending → published | failed | unknown
//  - повторный вызов запрещён для sending, unknown и published;
//  - после failed нужна новая отметка владельца (approval.approvedAt > failedAt);
//  - после unknown публикация не повторяется вообще: сначала владелец проверяет
//    платформу и вызывает owner.mjs resolve;
//  - перед сетевым вызовом запись атомарно переводится в sending, а параллельные
//    вызовы одного draftId отсекаются блокировкой каталога (mkdir атомарен).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { approvalsDir, append, draftsDir, stateDir } from './journal.mjs'
import {
  SocialError, assertTelegramCanPost, assertTelegramTarget, assertVkTarget, config,
  telegram, telegramPhotoField, telegramSendPhoto, vk, vkUploadWallPhoto,
} from './api.mjs'

const FORBIDDEN_TO_REPEAT = new Set(['sending', 'unknown', 'published'])

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new SocialError('canonical_number_forbidden')
  return JSON.stringify(value === undefined ? null : value)
}

export const payloadHash = (payload) => createHash('sha256').update(canonical(payload), 'utf8').digest('hex')

const draftPath = (id) => join(draftsDir(), String(id) + '.json')
const approvalPath = (id) => join(approvalsDir(), String(id) + '.json')

function readJson(path, code) {
  if (!existsSync(path)) throw new SocialError(code)
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { throw new SocialError('state_corrupted') }
}

const writeDraft = (draft) => {
  mkdirSync(draftsDir(), { recursive: true })
  writeFileSync(draftPath(draft.id), JSON.stringify(draft, null, 2), 'utf8')
  return draft
}

// Проверка изображения на входе: локальный путь должен существовать, иначе черновик
// создавать нельзя — он всё равно не отправится.
function validateImage(platform, imagePath) {
  if (!imagePath) return null
  const value = String(imagePath)
  if (platform === 'telegram') {
    const field = telegramPhotoField(value, config().telegramChatId)
    if (field.kind === 'upload') {
      if (!existsSync(value)) throw new SocialError('image_not_found', value)
      if (statSync(value).size > 10 * 1024 * 1024) throw new SocialError('image_too_large', value)
    }
    return value
  }
  if (!existsSync(value)) throw new SocialError('image_not_found', value)
  if (statSync(value).size > 10 * 1024 * 1024) throw new SocialError('image_too_large', value)
  return value
}

export function createDraft(input = {}) {
  const platform = String(input.platform || '')
  if (platform !== 'telegram' && platform !== 'vk') throw new SocialError('platform_not_allowed')
  const text = String(input.text || '').trim()
  if (!text) throw new SocialError('text_required')
  if (text.length > 4096) throw new SocialError('text_too_long')
  const attachments = input.attachments ?? []
  if (!Array.isArray(attachments) || attachments.length > 0) throw new SocialError('attachments_not_supported_yet')
  const imagePath = validateImage(platform, input.imagePath)
  const { telegramChatId, vkGroupId } = config()
  const payload = {
    platform,
    text,
    imagePath,
    scheduledAt: input.scheduledAt ? String(input.scheduledAt) : null,
    target: platform === 'telegram' ? String(telegramChatId || '') : `-${vkGroupId || ''}`,
  }
  const draft = {
    id: randomUUID(),
    ...payload,
    payloadHash: payloadHash(payload),
    status: 'draft',
    createdAt: new Date().toISOString(),
  }
  writeDraft(draft)
  append({ op: 'draft_create', draftId: draft.id, platform, textLength: text.length, hasImage: Boolean(imagePath) })
  return draft
}

export function listDrafts() {
  if (!existsSync(draftsDir())) return []
  return readdirSync(draftsDir()).filter((f) => f.endsWith('.json')).map((f) => readJson(join(draftsDir(), f), 'state_corrupted'))
}

export const readDraft = (id) => readJson(draftPath(id), 'draft_not_found')

export function approvalState(id) {
  const path = approvalPath(id)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

// Только CLI владельца.
export function approveDraft(id, owner) {
  const draft = readDraft(id)
  const approval = { draftId: draft.id, payloadHash: draft.payloadHash, approvedBy: String(owner || 'owner'), approvedAt: new Date().toISOString() }
  mkdirSync(approvalsDir(), { recursive: true })
  writeFileSync(approvalPath(draft.id), JSON.stringify(approval, null, 2), 'utf8')
  append({ op: 'draft_approve', draftId: draft.id, approvedBy: approval.approvedBy })
  return approval
}

export function revokeDraft(id) {
  if (existsSync(approvalPath(id))) rmSync(approvalPath(id))
  append({ op: 'draft_revoke', draftId: String(id) })
  return { draftId: String(id), approved: false }
}

// Ручное разрешение неопределённого результата: только владелец, после проверки платформы.
export function resolveUnknown(id, resolution, data = {}) {
  const draft = readDraft(id)
  if (draft.status !== 'unknown') throw new SocialError('draft_not_unknown', draft.status)
  if (resolution === 'published') {
    const updated = writeDraft({ ...draft, status: 'published', externalId: data.externalId ?? null, postUrl: data.postUrl ?? null, resolvedAt: new Date().toISOString(), resolvedBy: data.owner || 'owner' })
    append({ op: 'resolve_unknown', draftId: draft.id, result: 'published' })
    return updated
  }
  if (resolution === 'absent') {
    const updated = writeDraft({ ...draft, status: 'failed', failedAt: new Date().toISOString(), lastError: 'unknown_confirmed_absent', resolvedBy: data.owner || 'owner' })
    append({ op: 'resolve_unknown', draftId: draft.id, result: 'absent' })
    return updated
  }
  throw new SocialError('resolve_mode_invalid', String(resolution))
}

function acquireLock(id) {
  const root = join(stateDir(), 'locks')
  // Каталог-контейнер создаём заранее: mkdir без recursive даёт атомарный EEXIST,
  // но только если родитель существует. Иначе ENOENT ошибочно читался бы как занятость.
  mkdirSync(root, { recursive: true })
  const dir = join(root, String(id))
  try {
    mkdirSync(dir)
    return dir
  } catch (error) {
    if (error?.code === 'EEXIST') throw new SocialError('draft_busy')
    throw error
  }
}

function releaseLock(dir) {
  rmSync(dir, { recursive: true, force: true })
}

function telegramLink(messageId) {
  const username = process.env.TELEGRAM_CHANNEL_USERNAME || ''
  const chatId = config().telegramChatId.replace('-100', '')
  return username ? `https://t.me/${username}/${messageId}` : `https://t.me/c/${chatId}/${messageId}`
}

export async function publishDraft(id, fetchImpl) {
  const draft = readDraft(id)
  if (FORBIDDEN_TO_REPEAT.has(draft.status)) throw new SocialError('publish_state_forbidden', draft.status)

  const approval = approvalState(draft.id)
  if (!approval) throw new SocialError('publish_requires_owner_approval')
  if (approval.payloadHash !== draft.payloadHash) throw new SocialError('approval_hash_mismatch')

  // После явной ошибки нужна новая отметка владельца, иначе повтор невозможен.
  if (draft.status === 'failed') {
    const failedAt = Date.parse(draft.failedAt || 0)
    if (!(Date.parse(approval.approvedAt) > failedAt)) throw new SocialError('publish_requires_fresh_approval')
  }

  if (process.env.SOCIAL_PUBLISH_ENABLED !== 'true') throw new SocialError('publish_disabled')

  const lock = acquireLock(draft.id)
  let sending = null
  try {
    // Атомарный переход в sending до любого сетевого вызова.
    sending = writeDraft({ ...draft, status: 'sending', sendingStartedAt: new Date().toISOString(), attempts: (draft.attempts || 0) + 1 })

    if (draft.platform === 'telegram') {
      assertTelegramTarget(draft.target)
      await assertTelegramCanPost(fetchImpl)
      const result = draft.imagePath
        ? await telegramSendPhoto(draft.target, draft.imagePath, draft.text, fetchImpl)
        : await telegram('sendMessage', { chat_id: draft.target, text: draft.text }, fetchImpl)
      const messageId = result?.message_id ?? null
      const updated = writeDraft({ ...sending, status: 'published', externalId: messageId, postUrl: messageId ? telegramLink(messageId) : null, publishedAt: new Date().toISOString() })
      append({ op: 'publish_result', draftId: draft.id, platform: 'telegram', outcome: 'published', externalId: messageId, postUrl: updated.postUrl })
      return updated
    }

    assertVkTarget(draft.target)
    const params = { owner_id: draft.target, from_group: 1, message: draft.text }
    if (draft.scheduledAt) params.publish_date = Math.floor(Date.parse(draft.scheduledAt) / 1000)
    if (draft.imagePath) params.attachments = await vkUploadWallPhoto(draft.imagePath, fetchImpl)
    const result = await vk('wall.post', params, fetchImpl)
    const postId = result?.post_id ?? null
    const updated = writeDraft({ ...sending, status: 'published', externalId: postId, postUrl: postId ? `https://vk.com/wall${draft.target}_${postId}` : null, publishedAt: new Date().toISOString() })
    append({ op: 'publish_result', draftId: draft.id, platform: 'vk', outcome: 'published', externalId: postId, postUrl: updated.postUrl })
    return updated
  } catch (error) {
    // Ответ API — публикации не было: failed. Сеть или таймаут — unknown, повтор запрещён.
    const apiError = error?.code === 'telegram_api_error' || error?.code === 'vk_api_error'
    const status = apiError ? 'failed' : 'unknown'
    writeDraft({ ...sending, status, ...(apiError ? { failedAt: new Date().toISOString() } : {}), lastError: error?.code ?? 'error' })
    append({ op: 'publish_result', draftId: draft.id, platform: draft.platform, outcome: status, code: error?.code ?? 'error' })
    throw error
  } finally {
    releaseLock(lock)
  }
}