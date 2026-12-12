// Независимый программный гейт перед публикацией в Telegram @bukleb.
//
// Гейт ничего не публикует: он выносит решение allowed/blocked и записывает его
// в существующий журнал MCP (journal.jsonl, запись op=gate_decision).
// Публикация технически заблокирована, пока решение не allowed:
//   * в dry-run (режим по умолчанию) решение всегда blocked с кодом dry_run;
//   * CLI возвращает ненулевой код выхода, поэтому оркестратор не дойдёт
//     до publish_draft;
//   * в headless-overlay инструмент publish_draft вообще не регистрируется.
//
// Проверки: лимит 3 публикации за скользящие 7 дней, дедупликация по
// нормализованному тексту и источнику, длина текста, доступность HTTPS-ссылки,
// учёт состояний published/sending/unknown и запрет повторной отправки.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { append, draftsDir, journalPath } from './journal.mjs'

export const MAX_PUBLICATIONS_PER_WINDOW = 3
export const WINDOW_DAYS = 7
export const MAX_TEXT_LENGTH = 4096
export const MAX_CAPTION_LENGTH = 1024
// Состояния, которые считаются «уже отправлено или может быть отправлено».
export const ACTIVE_STATUSES = new Set(['published', 'sending', 'unknown'])
// Повторная отправка запрещена для этих состояний (в т.ч. своего же черновика).
export const RESEND_FORBIDDEN = new Set(['published', 'sending', 'unknown'])

const LINK_RE = /https?:\/\/[^\s<>"'()]+/giu

// Нормализация: регистр, Unicode, пунктуация и эмодзи не влияют на сравнение,
// ссылки из текста исключаются — они сравниваются отдельно как источник.
export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(LINK_RE, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

export function normalizeSource(source) {
  const raw = String(source ?? '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.protocol}//${url.host.toLowerCase()}${path}`.toLowerCase()
  } catch {
    return raw.toLowerCase()
  }
}

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
export const contentHash = (text) => sha256(normalizeText(text))
export const sourceHash = (source) => (normalizeSource(source) ? sha256(normalizeSource(source)) : '')

export function extractLinks(text) {
  return [...String(text ?? '').matchAll(LINK_RE)].map((match) => match[0])
}

export function readDrafts(dir = draftsDir()) {
  if (!existsSync(dir)) return []
  const drafts = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      drafts.push(JSON.parse(readFileSync(join(dir, name), 'utf8')))
    } catch {
      // Битый файл черновика не должен ломать гейт: он просто не учитывается.
    }
  }
  return drafts
}

export function readJournalRecords(file = journalPath()) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter(Boolean)
}

const timestampOf = (draft) => draft.publishedAt ?? draft.sendingStartedAt ?? draft.createdAt ?? null

// История публикаций: черновики в активных состояниях плюс связка
// gate_decision → черновик, чтобы дедупликация по источнику переживала
// перезапуск процесса (источник в самом черновике не хранится).
export function buildHistory({ drafts = [], journal = [], excludeDraftId = null } = {}) {
  const byId = new Map(drafts.map((draft) => [draft.id, draft]))
  const entries = []
  for (const draft of drafts) {
    if (draft.id === excludeDraftId) continue
    if (!ACTIVE_STATUSES.has(draft.status)) continue
    entries.push({
      draftId: draft.id,
      status: draft.status,
      at: timestampOf(draft),
      contentHash: contentHash(draft.text),
      sourceHash: '',
    })
  }
  for (const record of journal) {
    if (record?.op === 'gate_decision' && record.draftId) {
      const draft = byId.get(record.draftId)
      if (!draft || draft.id === excludeDraftId) continue
      if (!ACTIVE_STATUSES.has(draft.status)) continue
      entries.push({
        draftId: draft.id,
        status: draft.status,
        at: record.at ?? timestampOf(draft),
        contentHash: record.contentHash || contentHash(draft.text),
        sourceHash: record.sourceHash || '',
      })
    }
    if (record?.op === 'publish_result' && ACTIVE_STATUSES.has(record.outcome) && record.draftId !== excludeDraftId) {
      const draft = byId.get(record.draftId)
      if (draft && !ACTIVE_STATUSES.has(draft.status)) continue
      entries.push({
        draftId: record.draftId,
        status: record.outcome,
        at: record.at ?? null,
        contentHash: draft ? contentHash(draft.text) : '',
        sourceHash: '',
      })
    }
  }
  return entries
}

// Неразбираемая дата считается попадающей в окно: лимит важнее удобства.
export function withinWindow(at, now, windowDays = WINDOW_DAYS) {
  const time = Date.parse(at ?? '')
  if (!Number.isFinite(time)) return true
  return now.getTime() - time <= windowDays * 24 * 60 * 60 * 1000
}

export async function checkLink(url, fetchImpl, timeoutMs = 8000) {
  const doFetch = fetchImpl ?? globalThis.fetch
  const attempt = async (method) => {
    const response = await doFetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
    return response
  }
  try {
    let response = await attempt('HEAD')
    if (response.status === 405 || response.status === 501) response = await attempt('GET')
    return { ok: response.status < 400, status: response.status }
  } catch (error) {
    return { ok: false, status: null, error: error?.name ?? 'error' }
  }
}

export async function evaluate(options = {}) {
  const {
    text,
    source = '',
    draftId = null,
    status = null,
    hasImage = false,
    now = new Date(),
    dryRun = true,
    fetchImpl = globalThis.fetch,
    checkLinks = true,
    linkTimeoutMs = 8000,
    maxPerWindow = MAX_PUBLICATIONS_PER_WINDOW,
    windowDays = WINDOW_DAYS,
  } = options

  const drafts = options.drafts ?? readDrafts()
  const journal = options.journal ?? readJournalRecords()
  const trimmed = String(text ?? '').trim()
  const reasons = []
  const details = { textLength: trimmed.length, links: [], unreachableLinks: [], publishedInWindow: 0, historySize: 0 }

  if (!trimmed) reasons.push('text_required')
  else if (trimmed.length > MAX_TEXT_LENGTH) reasons.push('text_too_long')
  if (hasImage && Array.from(trimmed).length > MAX_CAPTION_LENGTH) reasons.push('caption_too_long')

  if (status && RESEND_FORBIDDEN.has(status)) {
    reasons.push(status === 'published' ? 'already_published' : 'publish_state_forbidden')
  }

  const links = extractLinks(trimmed)
  details.links = links
  if (links.length === 0) reasons.push('link_required')
  else {
    if (links.some((link) => !link.toLowerCase().startsWith('https://'))) reasons.push('link_not_https')
    if (checkLinks) {
      for (const link of links.filter((item) => item.toLowerCase().startsWith('https://'))) {
        const result = await checkLink(link, fetchImpl, linkTimeoutMs)
        if (!result.ok) {
          reasons.push('link_unreachable')
          details.unreachableLinks.push({ link, status: result.status, error: result.error ?? null })
        }
      }
    }
  }

  const history = buildHistory({ drafts, journal, excludeDraftId: draftId })
  details.historySize = history.length
  const publishedInWindow = history.filter((entry) => entry.status === 'published' && withinWindow(entry.at, now, windowDays))
  details.publishedInWindow = publishedInWindow.length
  if (publishedInWindow.length >= maxPerWindow) reasons.push('weekly_limit_reached')
  if (history.some((entry) => entry.status === 'sending' || entry.status === 'unknown')) {
    reasons.push('pending_or_unknown_publication')
  }

  const textKey = trimmed ? contentHash(trimmed) : ''
  const srcKey = sourceHash(source)
  details.contentHash = textKey
  details.sourceHash = srcKey
  if (textKey && history.some((entry) => entry.contentHash === textKey)) reasons.push('duplicate_text')
  if (srcKey && history.some((entry) => entry.sourceHash === srcKey)) reasons.push('duplicate_source')

  // dry-run — тоже причина отказа: без явного --live решение всегда blocked.
  if (dryRun) reasons.push('dry_run')

  return {
    allowed: reasons.length === 0,
    code: reasons[0] ?? 'allowed',
    reasons,
    details,
    draftId,
    source: normalizeSource(source),
    dryRun,
    evaluatedAt: now.toISOString(),
  }
}

// Журналирование решения в существующий журнал MCP.
// Имена полей без слова key: журнал редактирует всё, что похоже на секрет.
export function recordDecision(decision, { source = '', draftId = null } = {}) {
  return append({
    op: 'gate_decision',
    decision: decision.allowed ? 'allowed' : 'blocked',
    code: decision.code,
    reasons: decision.reasons,
    draftId: draftId ?? decision.draftId ?? null,
    source: normalizeSource(source),
    sourceHash: decision.details?.sourceHash ?? '',
    contentHash: decision.details?.contentHash ?? '',
    textLength: decision.details?.textLength ?? null,
    publishedInWindow: decision.details?.publishedInWindow ?? null,
    dryRun: Boolean(decision.dryRun),
  })
}
