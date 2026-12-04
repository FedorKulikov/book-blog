// Черновики и гейт одобрения владельца.
// Публикация возможна только если: черновик существует, его payload не менялся
// после одобрения, файл одобрения создан CLI владельца и включён флаг
// SOCIAL_PUBLISH_ENABLED. Автоматического повтора при неопределённом ответе нет.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { approvalsDir, append, draftsDir } from './journal.mjs'
import { SocialError, assertTelegramTarget, assertVkTarget, config, telegram, vk } from './api.mjs'

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new SocialError('canonical_number_forbidden')
  return JSON.stringify(value === undefined ? null : value)
}

export const payloadHash = (payload) => createHash('sha256').update(canonical(payload), 'utf8').digest('hex')

const draftPath = (id) => join(draftsDir(), id + '.json')
const approvalPath = (id) => join(approvalsDir(), id + '.json')

function readJson(path, code) {
  if (!existsSync(path)) throw new SocialError(code)
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { throw new SocialError('state_corrupted') }
}

function writeDraft(draft) {
  mkdirSync(draftsDir(), { recursive: true })
  writeFileSync(draftPath(draft.id), JSON.stringify(draft, null, 2), 'utf8')
  return draft
}

export function createDraft(input = {}) {
  const platform = String(input.platform || '')
  if (platform !== 'telegram' && platform !== 'vk') throw new SocialError('platform_not_allowed')
  const text = String(input.text || '').trim()
  if (!text) throw new SocialError('text_required')
  if (text.length > 4096) throw new SocialError('text_too_long')
  const attachments = input.attachments ?? []
  if (!Array.isArray(attachments) || attachments.length > 0) throw new SocialError('attachments_not_supported_yet')
  const { telegramChatId, vkGroupId } = config()
  const payload = {
    platform,
    text,
    imagePath: input.imagePath ? String(input.imagePath) : null,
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
  append({ op: 'draft_create', draftId: draft.id, platform, textLength: text.length })
  return draft
}

export function listDrafts() {
  if (!existsSync(draftsDir())) return []
  return readdirSync(draftsDir()).filter((f) => f.endsWith('.json')).map((f) => readJson(join(draftsDir(), f), 'state_corrupted'))
}

export function readDraft(id) {
  return readJson(draftPath(String(id)), 'draft_not_found')
}

// Вызывается только CLI владельца, не агентом.
export function approveDraft(id, owner) {
  const draft = readDraft(id)
  const approval = {
    draftId: draft.id,
    payloadHash: draft.payloadHash,
    approvedBy: String(owner || 'owner'),
    approvedAt: new Date().toISOString(),
  }
  mkdirSync(approvalsDir(), { recursive: true })
  writeFileSync(approvalPath(draft.id), JSON.stringify(approval, null, 2), 'utf8')
  append({ op: 'draft_approve', draftId: draft.id, approvedBy: approval.approvedBy })
  return approval
}

export function revokeDraft(id) {
  const path = approvalPath(String(id))
  if (existsSync(path)) rmSync(path)
  append({ op: 'draft_revoke', draftId: String(id) })
  return { draftId: String(id), approved: false }
}

export function approvalState(id) {
  const path = approvalPath(String(id))
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

function telegramLink(messageId) {
  const username = process.env.TELEGRAM_CHANNEL_USERNAME || ''
  const chatId = config().telegramChatId.replace('-100', '')
  return username ? `https://t.me/${username}/${messageId}` : `https://t.me/c/${chatId}/${messageId}`
}

export async function publishDraft(id, fetchImpl) {
  const draft = readDraft(id)
  if (draft.status === 'published') throw new SocialError('already_published')
  const approval = approvalState(draft.id)
  if (!approval) throw new SocialError('publish_requires_owner_approval')
  if (approval.payloadHash !== draft.payloadHash) throw new SocialError('approval_hash_mismatch')
  if (!config().publishEnabled) throw new SocialError('publish_disabled')

  try {
    let externalId = null
    let postUrl = null
    if (draft.platform === 'telegram') {
      assertTelegramTarget(draft.target)
      const result = draft.imagePath
        ? await telegram('sendPhoto', { chat_id: draft.target, photo: draft.imagePath, caption: draft.text }, fetchImpl)
        : await telegram('sendMessage', { chat_id: draft.target, text: draft.text }, fetchImpl)
      externalId = result?.message_id ?? null
      postUrl = externalId ? telegramLink(externalId) : null
    } else {
      assertVkTarget(draft.target)
      const params = { owner_id: draft.target, from_group: 1, message: draft.text }
      if (draft.scheduledAt) params.publish_date = Math.floor(Date.parse(draft.scheduledAt) / 1000)
      const result = await vk('wall.post', params, fetchImpl)
      externalId = result?.post_id ?? null
      postUrl = externalId ? `https://vk.com/wall${draft.target}_${externalId}` : null
    }
    const updated = writeDraft({ ...draft, status: 'published', externalId, postUrl, publishedAt: new Date().toISOString() })
    append({ op: 'publish_result', draftId: draft.id, platform: draft.platform, outcome: 'published', externalId, postUrl })
    return updated
  } catch (error) {
    // Неопределённый ответ (таймаут, сеть) не повторяем автоматически никогда.
    const apiError = error?.code === 'telegram_api_error' || error?.code === 'vk_api_error'
    const outcome = apiError ? 'failed' : 'unknown'
    writeDraft({ ...draft, status: outcome, lastError: error?.code ?? 'error' })
    append({ op: 'publish_result', draftId: draft.id, platform: draft.platform, outcome, code: error?.code ?? 'error' })
    throw error
  }
}