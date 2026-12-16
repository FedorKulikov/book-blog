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
// Штатная последовательность Phase 2:
//   draft_create → gate-cli --draft-id <id> --source <url> → publish_draft
// Черновик с заблокированным (не dry-run) решением повторно не публикуется:
// для повтора нужен новый черновик.
//
// Проверки: лимит 3 публикации за скользящие 7 дней, минимальный интервал и
// запрет второй публикации в тот же день, дедупликация по нормализованному
// тексту и источнику, длина текста, HTTPS-ссылка на канонический bukleb.ru,
// целостность журнала, учёт состояний published/sending/unknown и запрет
// повторной отправки.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { append, draftsDir, journalPath } from './journal.mjs'

export const MAX_PUBLICATIONS_PER_WINDOW = 3
export const WINDOW_DAYS = 7
export const MIN_INTERVAL_HOURS = 20
export const MAX_TEXT_LENGTH = 4096
export const MAX_CAPTION_LENGTH = 1024
export const CANONICAL_HOST = 'bukleb.ru'
// Состояния, которые считаются «уже отправлено или может быть отправлено».
export const ACTIVE_STATUSES = new Set(['published', 'sending', 'unknown'])
// Для дедупликации текста и источника учитываются и существующие черновики,
// но в недельный лимит опубликованных сообщений они не входят.
export const DEDUP_STATUSES = new Set(['draft', 'published', 'sending', 'unknown'])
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

export function hostOf(link) {
  try {
    return new URL(link).host.toLowerCase()
  } catch {
    return ''
  }
}

// Состояния черновика, которые умеет классифицировать гейт. Файл с любым
// другим состоянием считается невалидным: по нему нельзя понять, ушла ли
// публикация, поэтому гейт обязан отказать.
export const KNOWN_STATUSES = new Set(['draft', 'sending', 'published', 'failed', 'unknown'])

// Чтение хранилища черновиков. Повреждённый или невалидный файл больше не
// пропускается молча: он делает хранилище неполным (complete: false), а гейт
// при неполном хранилище публикацию запрещает.
export function readDrafts(dir = draftsDir()) {
  if (!existsSync(dir)) return { drafts: [], present: false, complete: true, errors: [] }
  const drafts = []
  const errors = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const expectedId = name.slice(0, -'.json'.length)
    try {
      const draft = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (!draft || typeof draft !== 'object' || !draft.id || String(draft.id) !== expectedId) {
        errors.push({ file: name, reason: 'invalid_draft' })
        continue
      }
      if (!KNOWN_STATUSES.has(draft.status)) {
        errors.push({ file: name, reason: 'unknown_status' })
        continue
      }
      drafts.push(draft)
    } catch {
      errors.push({ file: name, reason: 'unreadable_draft' })
    }
  }
  return { drafts, present: true, complete: errors.length === 0, errors }
}

// Журнал читается целиком и проверяется на целостность: неразбираемая строка
// означает, что историю публикаций доказать нельзя, и гейт обязан отказать.
export function readJournal(file = journalPath()) {
  if (!existsSync(file)) return { records: [], present: false, complete: false }
  const records = []
  let complete = true
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line)
      if (record && typeof record === 'object') records.push(record)
      else complete = false
    } catch {
      complete = false
    }
  }
  return { records, present: true, complete }
}

const asJournal = (journal) => (Array.isArray(journal) ? { records: journal, present: true, complete: true } : journal)

const asDraftStore = (store) => (Array.isArray(store) ? { drafts: store, present: true, complete: true, errors: [] } : store)

// Удобный доступ к записям журнала (используется тестами и CLI).
export function readJournalRecords(file = journalPath()) {
  return readJournal(file).records
}

const timestampOf = (draft) => draft.publishedAt ?? draft.sendingStartedAt ?? draft.createdAt ?? null

// История публикаций: одна запись на draftId, собранная из черновика и журнала.
// Один опубликованный черновик с записью gate_decision и записью publish_result
// даёт ровно одну публикацию, а не три.
export function buildHistory({ drafts = [], journal = [], excludeDraftId = null } = {}) {
  const { records } = asJournal(journal)
  const draftsById = new Map(drafts.map((draft) => [draft.id, draft]))
  const entries = new Map()

  const ensure = (draftId) => {
    if (!entries.has(draftId)) {
      entries.set(draftId, { draftId, status: null, at: null, contentHash: '', sourceHash: '' })
    }
    return entries.get(draftId)
  }

  for (const draft of drafts) {
    if (draft.id === excludeDraftId) continue
    if (!DEDUP_STATUSES.has(draft.status)) continue
    const entry = ensure(draft.id)
    entry.status = draft.status
    entry.at = timestampOf(draft)
    entry.contentHash = contentHash(draft.text)
  }

  for (const record of records) {
    const draftId = record?.draftId
    if (!draftId || draftId === excludeDraftId) continue
    const draft = draftsById.get(draftId)

    if (record.op === 'gate_decision') {
      // Решение без черновика публикацией не является; решение по черновику,
      // который не участвует в дедупликации, тоже.
      if (!draft || !DEDUP_STATUSES.has(draft.status)) continue
      const entry = ensure(draftId)
      if (!entry.sourceHash && record.sourceHash) entry.sourceHash = record.sourceHash
      if (!entry.contentHash && record.contentHash) entry.contentHash = record.contentHash
      continue
    }

    // Связка «план → черновик»: источник сохраняется для дедупликации, пока
    // черновик существует в статусе draft или активном состоянии.
    if (record.op === 'editor_plan_used') {
      if (!draft || !DEDUP_STATUSES.has(draft.status)) continue
      const entry = ensure(draftId)
      if (!entry.sourceHash) entry.sourceHash = record.sourceHash || record.topicKey || ''
      if (!entry.contentHash && draft) entry.contentHash = contentHash(draft.text)
      continue
    }

    if (record.op === 'publish_result' && ACTIVE_STATUSES.has(record.outcome)) {
      const entry = ensure(draftId)
      if (!entry.status) entry.status = record.outcome
      if (!entry.at) entry.at = record.at ?? (draft ? timestampOf(draft) : null)
      if (!entry.contentHash && draft) entry.contentHash = contentHash(draft.text)
    }
  }

  return [...entries.values()]
}

// Неразбираемая дата считается попадающей в окно: лимит важнее удобства.
export function withinWindow(at, now, windowDays = WINDOW_DAYS) {
  const time = Date.parse(at ?? '')
  if (!Number.isFinite(time)) return true
  return now.getTime() - time <= windowDays * 24 * 60 * 60 * 1000
}

const utcDay = (time) => new Date(time).toISOString().slice(0, 10)

export async function checkLink(url, fetchImpl, timeoutMs = 8000) {
  const doFetch = fetchImpl ?? globalThis.fetch
  const attempt = async (method) => doFetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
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
    minIntervalHours = MIN_INTERVAL_HOURS,
  } = options

  const store = asDraftStore(options.drafts ?? readDrafts())
  const drafts = store.drafts
  const journal = asJournal(options.journal ?? readJournal())
  const trimmed = String(text ?? '').trim()
  const reasons = []
  const details = {
    textLength: trimmed.length,
    links: [],
    unreachableLinks: [],
    publishedInWindow: 0,
    historySize: 0,
    journalPresent: journal.present,
    journalComplete: journal.complete,
    draftStorePresent: store.present,
    draftStoreComplete: store.complete,
    draftStoreErrors: store.errors.map((item) => item.file),
  }

  if (!trimmed) reasons.push('text_required')
  else if (trimmed.length > MAX_TEXT_LENGTH) reasons.push('text_too_long')
  if (hasImage && Array.from(trimmed).length > MAX_CAPTION_LENGTH) reasons.push('caption_too_long')

  if (status && RESEND_FORBIDDEN.has(status)) {
    reasons.push(status === 'published' ? 'already_published' : 'publish_state_forbidden')
  }

  // Черновик, уже получивший живой отказ гейта, повторно не публикуется.
  // Записи preflight ручной публикации — не отказ публикации: они не должны
  // навсегда блокировать черновик через draft_blocked_by_gate.
  if (draftId) {
    const blocked = journal.records.some((record) => record?.op === 'gate_decision'
      && record.draftId === draftId
      && record.decision === 'blocked'
      && record.dryRun !== true
      && record.preflight !== true)
    if (blocked) reasons.push('draft_blocked_by_gate')
  }

  const links = extractLinks(trimmed)
  details.links = links
  if (links.length === 0) reasons.push('link_required')
  else {
    if (links.some((link) => !link.toLowerCase().startsWith('https://'))) reasons.push('link_not_https')
    if (!links.some((link) => hostOf(link) === CANONICAL_HOST)) reasons.push('link_not_canonical')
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

  // Целостность хранилища черновиков: повреждённый или невалидный файл может
  // скрывать публикацию в состоянии sending/unknown/published, поэтому отказ.
  if (store.present && !store.complete) reasons.push('draft_store_incomplete')

  // Целостность журнала: при любых существующих черновиках отсутствующий или
  // повреждённый журнал — отказ (fail-closed), а не молчаливый сброс истории.
  if (journal.present && !journal.complete) reasons.push('journal_incomplete')
  else if (!journal.present && drafts.length > 0) reasons.push('journal_incomplete')

  const history = buildHistory({ drafts, journal, excludeDraftId: draftId })
  details.historySize = history.length
  const published = history.filter((entry) => entry.status === 'published')
  const publishedInWindow = published.filter((entry) => withinWindow(entry.at, now, windowDays))
  details.publishedInWindow = publishedInWindow.length
  if (publishedInWindow.length >= maxPerWindow) reasons.push('weekly_limit_reached')
  if (history.some((entry) => entry.status === 'sending' || entry.status === 'unknown')) {
    reasons.push('pending_or_unknown_publication')
  }

  // Минимальный интервал и запрет второй публикации в тот же день (UTC).
  const lastPublished = published
    .map((entry) => ({ entry, time: Date.parse(entry.at ?? '') }))
    .filter((item) => Number.isFinite(item.time))
    .sort((a, b) => b.time - a.time)[0]
  if (lastPublished) {
    if (utcDay(lastPublished.time) === utcDay(now.getTime())) reasons.push('same_day_publication')
    if (now.getTime() - lastPublished.time < minIntervalHours * 60 * 60 * 1000) reasons.push('min_interval_not_reached')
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
export function recordDecision(decision, { source = '', draftId = null, preflight = false } = {}) {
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
    ...(preflight ? { preflight: true, check: 'manual_publish_preflight' } : {}),
  })
}
