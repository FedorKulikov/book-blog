// Редакционный конвейер в Social MCP (Phase 4B/4C).
//
// Состояние (использованные темы, ротация, планы) живёт в SOCIAL_STATE_DIR,
// поэтому агенту DSH не нужно писать файлы вне workspace: он получает план с
// фактами, пишет текст у себя и передаёт его в draft_create_checked.
//
// Безопасность:
//   * editor_plan и draft_create_checked сериализуются атомарной блокировкой
//     (mkdir) и перечитывают состояние уже под блокировкой;
//   * актуальный planned-план переиспользуется, устаревший planned истекает по
//     TTL; creating после неопределённого результата не разблокируется никогда;
//   * повреждённое или потерянное состояние — fail-closed (editor_state_corrupted /
//     editor_state_lost), тема не выбирается, черновик не создаётся;
//   * draft_create_checked повторно проверяет план, URL первоисточника и реальную
//     историю через evaluate(); создаёт черновик только при reasons=['dry_run'];
//   * план перед созданием черновика переводится в статус creating: сбой между
//     созданием черновика и фиксацией результата оставляет план в creating, и
//     повторный вызов отказывает (plan_state_uncertain), не создавая дубль;
//   * повтор того же planId с тем же текстом возвращает существующий черновик,
//     другой текст для использованного плана отклоняется.
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { SocialError } from './errors.mjs'
import { append, stateDir } from './journal.mjs'
import { collectSite, collectSourceFacts } from './collect.mjs'
import {
  FRESH_DAYS, QUESTIONS, SITE_BASE, buildCandidates, pickQuestion, selectTopic,
} from './topics.mjs'
import { checkLink, evaluate, sourceHash } from './gate.mjs'
import { createDraft, readDraft } from './drafts.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PLAN_STATUSES = new Set(['planned', 'creating', 'created', 'expired'])
// Контролируемое истечение незавершённого плана (24 часа).
export const PLAN_TTL_MS = 24 * 60 * 60 * 1000

const editorDir = () => join(stateDir(), 'editor')
const statePath = () => join(editorDir(), 'state.json')
const markerPath = () => join(editorDir(), 'initialized.json')
const plansDir = () => join(editorDir(), 'plans')
const locksDir = () => join(editorDir(), 'locks')

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
const emptyState = () => ({ version: 1, usedTopics: [], rotation: { lastKind: null, lastQuestionIndex: null }, updatedAt: null })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function writeAtomic(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = `${path}.tmp-${randomUUID()}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, path)
}

const lockDirPath = () => join(locksDir(), 'editor')

const validOwner = (owner) => owner
  && typeof owner === 'object'
  && Number.isInteger(owner.pid) && owner.pid > 0
  && typeof owner.hostname === 'string' && owner.hostname.length > 0
  && typeof owner.acquiredAt === 'string' && Number.isFinite(Date.parse(owner.acquiredAt))
  && typeof owner.token === 'string' && owner.token.length > 0

// Чтение метаданных владельца без попыток снятия блокировки. Повреждённые
// метаданные означают неопределённость: блокировка остаётся, наружу отдаётся
// только безопасная информация (без путей и секретов).
export function readEditorLockInfo() {
  const lockDir = lockDirPath()
  if (!existsSync(lockDir)) return { locked: false, owner: null, metadata: 'none' }
  const ownerPath = join(lockDir, 'owner.json')
  if (!existsSync(ownerPath)) return { locked: true, owner: null, metadata: 'missing' }
  try {
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'))
    if (!validOwner(owner)) return { locked: true, owner: null, metadata: 'invalid' }
    return {
      locked: true,
      owner: {
        pid: owner.pid,
        hostname: owner.hostname,
        acquiredAt: owner.acquiredAt,
        token: owner.token,
      },
      metadata: 'ok',
    }
  } catch {
    return { locked: true, owner: null, metadata: 'unreadable' }
  }
}

const busyError = () => {
  const info = readEditorLockInfo()
  return new SocialError('editor_lock_busy', {
    lock: 'editor',
    owner: info.owner,
    metadata: info.metadata,
  })
}

// Блокировка снимается только владельцем по совпадению token. Автоматического
// снятия по TTL нет: аварийно оставшуюся блокировку разбирает человек по
// инструкции в README (с проверкой PID/hostname/acquiredAt/token).
function releaseOwnLock(lockDir, token) {
  const ownerPath = join(lockDir, 'owner.json')
  if (!existsSync(ownerPath)) return false
  try {
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'))
    if (!validOwner(owner) || owner.token !== token) return false
  } catch {
    return false
  }
  try {
    rmSync(lockDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

// Атомарная блокировка через mkdir: один владелец на редакционные операции.
// Параллельные вызовы ждут, затем перечитывают состояние под блокировкой.
async function withEditorLock(fn, { timeoutMs = 60000, retryMs = 20 } = {}) {
  mkdirSync(locksDir(), { recursive: true })
  const lockDir = lockDirPath()
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      mkdirSync(lockDir)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() >= deadline) throw busyError()
      await sleep(retryMs)
    }
  }

  const token = randomUUID()
  const owner = {
    pid: process.pid,
    hostname: hostname(),
    acquiredAt: new Date().toISOString(),
    token,
  }
  try {
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(owner, null, 2), 'utf8')
  } catch {
    // Свою только что созданную блокировку без метаданных не оставляем.
    try { rmSync(lockDir, { recursive: true, force: true }) } catch { /* fail-closed */ }
    throw new SocialError('editor_lock_metadata_failed')
  }

  try {
    const result = await fn()
    if (!releaseOwnLock(lockDir, token)) throw busyError()
    return result
  } catch (error) {
    releaseOwnLock(lockDir, token)
    throw error
  }
}

// Чтение состояния с проверкой формы. Если файла нет, но маркер инициализации
// уже стоит или есть планы — история потеряна, и это отказ, а не сброс.
export function readEditorState() {
  const marker = existsSync(markerPath())
  const hasPlans = existsSync(plansDir()) && readdirSync(plansDir()).some((name) => name.endsWith('.json'))
  if (!existsSync(statePath())) {
    if (marker || hasPlans) throw new SocialError('editor_state_lost')
    return { state: emptyState(), fresh: true }
  }
  let state
  try {
    state = JSON.parse(readFileSync(statePath(), 'utf8'))
  } catch {
    throw new SocialError('editor_state_corrupted')
  }
  const valid = state
    && state.version === 1
    && Array.isArray(state.usedTopics)
    && state.usedTopics.every((key) => typeof key === 'string' && key.length > 0)
    && state.rotation
    && (state.rotation.lastKind === null || state.rotation.lastKind === undefined || ['news', 'book'].includes(state.rotation.lastKind))
    && (state.rotation.lastQuestionIndex === null || state.rotation.lastQuestionIndex === undefined
      || (Number.isInteger(state.rotation.lastQuestionIndex) && state.rotation.lastQuestionIndex >= 0 && state.rotation.lastQuestionIndex < QUESTIONS.length))
  if (!valid) throw new SocialError('editor_state_corrupted')
  return { state: { ...state, rotation: { lastKind: state.rotation.lastKind ?? null, lastQuestionIndex: state.rotation.lastQuestionIndex ?? null } }, fresh: false }
}

export function writeEditorState(state) {
  writeAtomic(statePath(), { ...state, version: 1, updatedAt: new Date().toISOString() })
  if (!existsSync(markerPath())) {
    writeAtomic(markerPath(), { initializedAt: new Date().toISOString(), version: 1 })
  }
}

const planPath = (planId) => {
  const id = String(planId ?? '')
  if (!UUID_RE.test(id)) throw new SocialError('invalid_plan_id')
  return join(plansDir(), `${id}.json`)
}

function validatePlan(plan, expectedId) {
  const valid = plan
    && typeof plan === 'object'
    && plan.planId === expectedId
    && typeof plan.topicKey === 'string' && plan.topicKey.length > 0
    && typeof plan.source === 'string' && /^https:\/\//i.test(plan.source)
    && PLAN_STATUSES.has(plan.status)
    && (plan.kind === 'news' || plan.kind === 'book')
    && Number.isFinite(Date.parse(plan.createdAt ?? ''))
  if (!valid) throw new SocialError('plan_state_corrupted')
  return plan
}

export function readPlan(planId) {
  const path = planPath(planId)
  if (!existsSync(path)) throw new SocialError('plan_not_found')
  let plan
  try {
    plan = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new SocialError('plan_state_corrupted')
  }
  return validatePlan(plan, String(planId))
}

function writePlan(plan) {
  writeAtomic(planPath(plan.planId), plan)
}

export function listPlans() {
  if (!existsSync(plansDir())) return []
  const plans = []
  for (const name of readdirSync(plansDir())) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -'.json'.length)
    const plan = readPlan(id)
    plans.push(plan)
  }
  return plans
}

const planExpired = (plan, now, planTtlMs) => plan.status === 'planned'
  && Date.parse(plan.createdAt) + planTtlMs <= now.getTime()

// Истечение только для planned. creating после неопределённого результата не
// трогаем и не разблокируем автоматически.
function expirePlans(plans, now, planTtlMs) {
  return plans.map((plan) => {
    if (!planExpired(plan, now, planTtlMs)) return plan
    const expired = { ...plan, status: 'expired', expiredAt: now.toISOString() }
    writePlan(expired)
    return expired
  })
}

const planResponse = (plan, reused) => ({
  planId: plan.planId,
  topicKey: plan.topicKey,
  kind: plan.kind,
  sourceUrl: plan.source,
  source: plan.source,
  facts: plan.facts,
  suggestedQuestion: plan.suggestedQuestion,
  topic: plan.topic,
  reused,
})

// Сбор источников и выбор одной темы. Под блокировкой: актуальный planned-план
// переиспользуется, устаревший истекает, creating/created темы остаются занятыми.
export async function editorPlan(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    now = new Date(),
    freshDays = FRESH_DAYS,
    newsFactLimit = 2,
    bookFactLimit = 10,
    planTtlMs = PLAN_TTL_MS,
    lockTimeoutMs = 60000,
  } = options

  return withEditorLock(async () => {
    const { state } = readEditorState()
    const plans = expirePlans(listPlans(), now, planTtlMs)

    // Актуальный незавершённый план возвращается повторно, а не резервирует тему
    // навсегда и не создаёт новый план при каждом вызове.
    const reusable = plans
      .filter((plan) => plan.status === 'planned')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]
    if (reusable) return planResponse(reusable, true)

    const used = new Set(state.usedTopics)
    for (const plan of plans) {
      if (plan.status === 'creating' || plan.status === 'created') used.add(plan.topicKey)
    }

    const collected = await collectSite({
      fetchImpl,
      now,
      freshDays,
      bookFactLimit,
      isBookUsed: (id) => used.has(sourceHash(`${SITE_BASE}/book/${id}`)),
    })

    const freshNews = collected.news
      .filter((item) => {
        const time = Date.parse(item.publishedAt ?? '')
        const age = now.getTime() - time
        return Number.isFinite(time) && age <= freshDays * 24 * 60 * 60 * 1000 && age >= -24 * 60 * 60 * 1000
      })
      .sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)))
      .slice(0, newsFactLimit)

    const newsWithFacts = []
    for (const item of freshNews) {
      const { facts } = await collectSourceFacts(item.source, { fetchImpl })
      if (facts?.sufficient) newsWithFacts.push({ ...item, facts })
    }

    const factsById = new Map([...collected.books, ...collected.discussedBooks].map((book) => [book.id, book]))
    const books = collected.discussions.books.map((item) => factsById.get(item.id)).filter(Boolean)

    const candidates = buildCandidates({
      news: newsWithFacts,
      books,
      discussions: collected.discussions,
      now,
      freshDays,
    })
    const { topic, kind } = selectTopic({ candidates, used: [...used], lastKind: state.rotation.lastKind })
    if (!topic) {
      const failedSources = collected.errors.filter((error) => ['news', 'books', 'discussions'].includes(error.source)).length
      if (failedSources >= 3) throw new SocialError('sources_unavailable')
      throw new SocialError('no_topic_available')
    }

    // В план не попадает заголовок чужой статьи: только проверяемые факты и URL.
    const planTopic = topic.kind === 'news'
      ? { kind: 'news', key: topic.key, source: topic.source, host: topic.host, publishedAt: topic.publishedAt, facts: topic.facts }
      : { kind: 'book', key: topic.key, source: topic.source, book: topic.book, mentions: topic.mentions }
    const facts = topic.kind === 'news'
      ? { ...topic.facts, sourceUrl: topic.source }
      : { title: topic.book.title, author: topic.book.author, year: topic.book.year, mentions: topic.mentions, sourceUrl: topic.source }
    const question = pickQuestion(topic.key, state.rotation.lastQuestionIndex)
    const planId = randomUUID()
    const plan = {
      planId,
      topicKey: topic.key,
      kind,
      source: topic.source,
      facts,
      topic: planTopic,
      suggestedQuestion: question.text,
      questionIndex: question.index,
      status: 'planned',
      createdAt: now.toISOString(),
    }
    writePlan(plan)
    writeEditorState({
      version: 1,
      usedTopics: state.usedTopics,
      rotation: { lastKind: kind, lastQuestionIndex: question.index },
    })
    append({ op: 'editor_plan_created', planId, topicKey: topic.key, sourceHash: topic.key, kind, source: topic.source })

    return planResponse(plan, false)
  }, { timeoutMs: lockTimeoutMs })
}

// Повторная проверка плана и создание черновика. Единственный путь создания
// черновика для агента: draft_create из MCP удалён.
export async function draftCreateChecked(planId, text, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    checkLinks = true,
    now = new Date(),
    createDraftImpl = createDraft,
    planTtlMs = PLAN_TTL_MS,
    lockTimeoutMs = 60000,
  } = options

  return withEditorLock(async () => {
    const { state } = readEditorState()
    let plan = readPlan(planId)
    const trimmed = String(text ?? '').trim()
    if (!trimmed) throw new SocialError('text_required')

    // creating — неопределённый результат прошлой попытки; не разблокируем.
    if (plan.status === 'creating') throw new SocialError('plan_state_uncertain')
    if (plan.status === 'expired') throw new SocialError('plan_expired')
    if (plan.status === 'planned' && planExpired(plan, now, planTtlMs)) {
      writePlan({ ...plan, status: 'expired', expiredAt: now.toISOString() })
      throw new SocialError('plan_expired')
    }

    if (plan.status === 'created') {
      if (!plan.draftId || !plan.textHash) throw new SocialError('plan_state_uncertain')
      if (plan.textHash !== sha256(trimmed)) throw new SocialError('plan_text_mismatch')
      let draft
      try {
        draft = readDraft(plan.draftId)
      } catch {
        throw new SocialError('plan_state_uncertain')
      }
      // Восстановление состояния, если процесс упал после записи плана.
      if (!state.usedTopics.includes(plan.topicKey)) {
        writeEditorState({
          version: 1,
          usedTopics: [...new Set([...state.usedTopics, plan.topicKey])].sort(),
          rotation: { lastKind: plan.kind, lastQuestionIndex: plan.questionIndex ?? state.rotation.lastQuestionIndex },
        })
      }
      return { ...draft, planId: plan.planId, idempotent: true }
    }

    // Повторная проверка URL первоисточника: план не должен ссылаться на
    // недоступный или небезопасный адрес.
    let parsed
    try {
      parsed = new URL(plan.source)
    } catch {
      throw new SocialError('plan_source_invalid')
    }
    if (parsed.protocol !== 'https:') throw new SocialError('plan_source_invalid')
    if (checkLinks) {
      const sourceCheck = await checkLink(plan.source, fetchImpl)
      if (!sourceCheck.ok) throw new SocialError('plan_source_unreachable', String(sourceCheck.status ?? sourceCheck.error ?? ''))
    }
    if (state.usedTopics.includes(plan.topicKey)) throw new SocialError('topic_already_used')

    const decision = await evaluate({
      text: trimmed,
      source: plan.source,
      draftId: null,
      dryRun: true,
      checkLinks,
      fetchImpl,
      now,
    })
    const reasons = decision.reasons
    if (!(reasons.length === 1 && reasons[0] === 'dry_run')) {
      throw new SocialError('draft_create_checked_blocked', reasons.join(','))
    }

    // Сначала фиксируем намерение: если процесс упадёт после создания черновика,
    // план останется в creating и повтор будет отклонён, а не создаст дубль.
    const textHash = sha256(trimmed)
    const creatingPlan = {
      ...plan,
      status: 'creating',
      textHash,
      textLength: trimmed.length,
      startedAt: now.toISOString(),
    }
    writePlan(creatingPlan)

    const draft = await createDraftImpl({ platform: 'telegram', text: trimmed })

    const createdPlan = {
      ...creatingPlan,
      status: 'created',
      draftId: draft.id,
      payloadHash: draft.payloadHash,
      completedAt: new Date().toISOString(),
    }
    writePlan(createdPlan)
    writeEditorState({
      version: 1,
      usedTopics: [...new Set([...state.usedTopics, plan.topicKey])].sort(),
      rotation: { lastKind: plan.kind, lastQuestionIndex: plan.questionIndex ?? state.rotation.lastQuestionIndex },
    })
    append({
      op: 'editor_plan_used',
      planId: plan.planId,
      topicKey: plan.topicKey,
      sourceHash: plan.topicKey,
      draftId: draft.id,
      textLength: trimmed.length,
    })

    return { ...draft, planId: plan.planId, idempotent: false }
  }, { timeoutMs: lockTimeoutMs })
}
