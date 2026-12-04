import { canonicalizeJson, sha256Hex } from './canonical'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const MAX_QUEUE_ROWS = 100

type RpcError = { code?: string } | null

export interface SmmOwnerClient {
  auth: {
    getUser(): PromiseLike<{
      data: { user: { id: string } | null }
      error: unknown
    }>
  }
  rpc(
    name: string,
    args?: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: RpcError }>
}

export interface SmmUnknownOwnerClient extends SmmOwnerClient {
  from(table: 'smm_posts'): {
    select(columns: string): {
      eq(column: 'status', value: 'unknown'): {
        order(
          column: 'updated_at',
          options: { ascending: boolean },
        ): {
          limit(count: number): PromiseLike<{ data: unknown; error: RpcError }>
        }
      }
    }
  }
}

export type SmmOwnerDraft = {
  id: string
  material_title: string
  platform: 'telegram' | 'vk'
  scheduled_at: string
  payload_canonical: string
  payload_hash: string
}

export type SmmUnknownPost = {
  id: string
  platform: 'telegram' | 'vk'
  scheduled_at: string
  external_id: string | null
  post_url: string | null
  updated_at: string
}

export type SmmUnknownResolution =
  | {
      action: 'published'
      postId: string
      externalId: string
      externalUrl: string | null
    }
  | { action: 'retry' | 'cancel'; postId: string }

function json(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Cookie, Authorization',
    },
  })
}

function errorStatus(error: RpcError): { status: number; code: string } {
  switch (error?.code) {
    case '42501':
      return { status: 403, code: 'admin_only' }
    case '22023':
    case 'P0002':
      return { status: 409, code: 'draft_not_approvable' }
    default:
      return { status: 503, code: 'smm_review_unavailable' }
  }
}

async function requireOwnerSession(client: SmmOwnerClient): Promise<Response | null> {
  try {
    const { data, error } = await client.auth.getUser()
    if (error) return json({ error: 'auth_unavailable' }, 503)
    if (!data.user) return json({ error: 'unauthorized' }, 401)
    return null
  } catch {
    return json({ error: 'auth_unavailable' }, 503)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateDraftRow(value: unknown): SmmOwnerDraft | null {
  if (!isRecord(value)) return null

  const id = value.id
  const title = value.material_title
  const platform = value.platform
  const scheduledAt = value.scheduled_at
  const canonical = value.payload_canonical
  const hash = value.payload_hash

  if (
    typeof id !== 'string' ||
    !UUID_PATTERN.test(id) ||
    typeof title !== 'string' ||
    title.length < 1 ||
    title.length > 160 ||
    (platform !== 'telegram' && platform !== 'vk') ||
    typeof scheduledAt !== 'string' ||
    !UTC_PATTERN.test(scheduledAt) ||
    typeof canonical !== 'string' ||
    Buffer.byteLength(canonical, 'utf8') > 64 * 1024 ||
    typeof hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(hash)
  ) {
    return null
  }
  const schedule = new Date(scheduledAt)
  if (
    !Number.isFinite(schedule.getTime()) ||
    schedule.toISOString().slice(0, 19) !== scheduledAt.slice(0, 19)
  ) {
    return null
  }

  try {
    const payload = JSON.parse(canonical) as unknown
    if (!isRecord(payload)) return null
    if (payload.platform !== platform || payload.scheduled_at !== scheduledAt) return null
    if (
      Object.keys(payload).sort().join(',') !== 'addressee,attachments,body,image,options,platform,scheduled_at' ||
      typeof payload.body !== 'string' ||
      payload.body.length < 1 ||
      !Array.isArray(payload.attachments) ||
      (payload.image !== null && !isRecord(payload.image)) ||
      !isRecord(payload.addressee) ||
      !isRecord(payload.options)
    ) return null
    if (canonicalizeJson(payload) !== canonical || sha256Hex(canonical) !== hash) return null
    return {
      id,
      material_title: title,
      platform,
      scheduled_at: scheduledAt,
      payload_canonical: canonical,
      payload_hash: hash,
    }
  } catch {
    return null
  }
}

/**
 * The public RPC is a narrow SECURITY DEFINER function owned by smm_internal.
 * It derives auth.uid() itself and calls the private owner-role predicate;
 * the SQL function enforces profiles.role='admin' and returns at most 100
 * unapproved draft rows. The endpoint never accepts or forwards a user ID.
 */
export async function listSmmOwnerDrafts(client: SmmOwnerClient): Promise<Response> {
  const authError = await requireOwnerSession(client)
  if (authError) return authError

  try {
    const { data, error } = await client.rpc('smm_list_owner_drafts')
    if (error) {
      const mapped = errorStatus(error)
      return json({ error: mapped.code }, mapped.status)
    }
    if (!Array.isArray(data) || data.length > MAX_QUEUE_ROWS) {
      return json({ error: 'invalid_smm_review_response' }, 503)
    }

    const drafts = data.map(validateDraftRow)
    if (drafts.some(draft => draft === null)) {
      return json({ error: 'invalid_smm_review_response' }, 503)
    }

    // Only the fields needed for owner review cross the HTTP boundary.
    // Canonical JSON, file paths, file hashes, and Storage metadata remain server-side.
    const preview = (drafts as SmmOwnerDraft[]).map(draft => {
      const payload = JSON.parse(draft.payload_canonical) as Record<string, unknown>
      return {
        id: draft.id,
        title: draft.material_title,
        platform: draft.platform,
        scheduledAt: draft.scheduled_at,
        body: payload.body as string,
        hasImage: payload.image !== null,
        attachmentCount: Array.isArray(payload.attachments) ? payload.attachments.length : 0,
        payloadHash: draft.payload_hash,
      }
    })

    return json({ drafts: preview }, 200)
  } catch {
    return json({ error: 'smm_review_unavailable' }, 503)
  }
}

/**
 * Approval is an explicit single-post action. The RPC accepts only post_id,
 * derives the actor from auth.uid(), and performs the owner/admin check in DB.
 */
export async function approveSmmOwnerDraft(
  client: SmmOwnerClient,
  postId: unknown,
): Promise<Response> {
  const authError = await requireOwnerSession(client)
  if (authError) return authError

  if (typeof postId !== 'string' || !UUID_PATTERN.test(postId)) {
    return json({ error: 'invalid_post_id' }, 400)
  }

  try {
    const { data, error } = await client.rpc('smm_approve_post', {
      p_post_id: postId,
    })
    if (error) {
      const mapped = errorStatus(error)
      return json({ error: mapped.code }, mapped.status)
    }
    if (data !== postId) {
      return json({ error: 'smm_review_unavailable' }, 503)
    }

    return json({ approved: true, id: postId }, 200)
  } catch {
    return json({ error: 'smm_review_unavailable' }, 503)
  }
}


const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_TIMESTAMP_PATTERN.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 19) === value.slice(0, 19)
}

function isSafeExternalId(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value)
}

function isSafeExternalUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2048) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' &&
      (url.hostname === 't.me' || url.hostname === 'vk.com') &&
      url.username === '' &&
      url.password === '' &&
      (url.port === '' || url.port === '443') &&
      url.pathname.startsWith('/')
  } catch {
    return false
  }
}

function validateUnknownRow(value: unknown): SmmUnknownPost | null {
  if (!isRecord(value)) return null
  const { id, platform, scheduled_at, external_id, post_url, updated_at } = value

  if (
    typeof id !== 'string' ||
    !UUID_PATTERN.test(id) ||
    (platform !== 'telegram' && platform !== 'vk') ||
    !isUtcTimestamp(scheduled_at) ||
    !isUtcTimestamp(updated_at) ||
    (external_id !== null && !isSafeExternalId(external_id)) ||
    (post_url !== null && !isSafeExternalUrl(post_url))
  ) return null

  return {
    id,
    platform,
    scheduled_at,
    external_id: external_id as string | null,
    post_url: post_url as string | null,
    updated_at,
  }
}

/**
 * The queue query is deliberately column-limited. The database RLS policy
 * protects smm_posts; the helper RPC gives the endpoint an explicit 403 for
 * non-admin sessions instead of making them look like an empty queue.
 */
export async function listSmmOwnerUnknown(
  client: SmmUnknownOwnerClient,
): Promise<Response> {
  const authError = await requireOwnerSession(client)
  if (authError) return authError

  try {
    const { data: isAdmin, error: adminError } = await client.rpc('smm_is_current_user_admin')
    if (adminError) return json({ error: 'smm_review_unavailable' }, 503)
    if (isAdmin !== true) return json({ error: 'admin_only' }, 403)

    const { data, error } = await client
      .from('smm_posts')
      .select('id, platform, scheduled_at, external_id, post_url, updated_at')
      .eq('status', 'unknown')
      .order('updated_at', { ascending: false })
      .limit(MAX_QUEUE_ROWS)

    if (error || !Array.isArray(data) || data.length > MAX_QUEUE_ROWS) {
      return json({ error: 'smm_review_unavailable' }, 503)
    }

    const unknowns = data.map(validateUnknownRow)
    if (unknowns.some(post => post === null)) {
      return json({ error: 'invalid_smm_unknown_response' }, 503)
    }

    return json({
      unknowns: (unknowns as SmmUnknownPost[]).map(post => ({
        id: post.id,
        platform: post.platform,
        scheduledAt: post.scheduled_at,
        externalId: post.external_id,
        externalUrl: post.post_url,
        updatedAt: post.updated_at,
      })),
    }, 200)
  } catch {
    return json({ error: 'smm_review_unavailable' }, 503)
  }
}

function resolutionErrorStatus(error: RpcError): { status: number; code: string } {
  switch (error?.code) {
    case '28000':
      return { status: 401, code: 'unauthorized' }
    case '42501':
      return { status: 403, code: 'admin_only' }
    case '22023':
    case '23505':
      return { status: 409, code: 'unknown_resolution_conflict' }
    default:
      return { status: 503, code: 'smm_review_unavailable' }
  }
}

export async function resolveSmmUnknownPost(
  client: SmmOwnerClient,
  input: SmmUnknownResolution,
): Promise<Response> {
  const authError = await requireOwnerSession(client)
  if (authError) return authError

  if (!UUID_PATTERN.test(input.postId)) {
    return json({ error: 'invalid_post_id' }, 400)
  }

  let name: string
  let args: Record<string, unknown>

  if (input.action === 'published') {
    const responseHash = sha256Hex(canonicalizeJson({
      source: 'owner_manual_resolution',
      post_id: input.postId,
      external_id: input.externalId,
      external_url: input.externalUrl,
    }))
    name = 'smm_resolve_unknown_published'
    args = {
      p_post_id: input.postId,
      p_external_id: input.externalId,
      p_external_url: input.externalUrl,
      p_response_hash: responseHash,
    }
  } else if (input.action === 'retry') {
    name = 'smm_authorize_retry'
    args = { p_post_id: input.postId }
  } else {
    name = 'smm_resolve_unknown_cancelled'
    args = { p_post_id: input.postId }
  }

  try {
    const { data, error } = await client.rpc(name, args)
    if (error) {
      const mapped = resolutionErrorStatus(error)
      return json({ error: mapped.code }, mapped.status)
    }
    if (data !== true) return json({ error: 'unknown_post_no_longer_pending' }, 409)

    return json({
      resolved: true,
      status: input.action === 'published'
        ? 'published'
        : input.action === 'retry'
          ? 'approved'
          : 'cancelled',
    }, 200)
  } catch {
    return json({ error: 'smm_review_unavailable' }, 503)
  }
}

async function readStrictJsonRequest(request: Request): Promise<unknown> {
  const contentType = (request.headers.get('content-type') || '').split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new TypeError('content_type_must_be_json')
  }

  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) throw new TypeError('invalid_content_length')
    if (Number(contentLength) > 4096) throw new RangeError('body_too_large')
  }
  if (!request.body) throw new SyntaxError('empty_body')

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > 4096) {
        await reader.cancel().catch(() => undefined)
        throw new RangeError('body_too_large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new SyntaxError('invalid_utf8')
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new SyntaxError('invalid_json')
  }
}

export async function readSmmUnknownResolutionRequest(
  request: Request,
): Promise<SmmUnknownResolution> {
  const parsed = await readStrictJsonRequest(request)
  if (!isRecord(parsed) || typeof parsed.postId !== 'string' || !UUID_PATTERN.test(parsed.postId)) {
    throw new TypeError('invalid_request_shape')
  }

  if (parsed.action === 'published') {
    const keys = Object.keys(parsed)
    if (
      keys.some(key => !['postId', 'action', 'externalId', 'externalUrl'].includes(key)) ||
      !keys.includes('postId') ||
      !keys.includes('action') ||
      !keys.includes('externalId') ||
      !isSafeExternalId(parsed.externalId)
    ) {
      throw new TypeError('invalid_request_shape')
    }

    let externalUrl: string | null = null
    if (parsed.externalUrl !== undefined && parsed.externalUrl !== null) {
      if (typeof parsed.externalUrl !== 'string' || !isSafeExternalUrl(parsed.externalUrl)) {
        throw new TypeError('invalid_external_url')
      }
      externalUrl = parsed.externalUrl
    }

    return {
      action: 'published',
      postId: parsed.postId,
      externalId: parsed.externalId,
      externalUrl,
    }
  }

  if (
    parsed.action !== 'retry' && parsed.action !== 'cancel'
  ) {
    throw new TypeError('invalid_action')
  }
  if (Object.keys(parsed).length !== 2 || !Object.hasOwn(parsed, 'postId')) {
    throw new TypeError('invalid_request_shape')
  }

  return { action: parsed.action, postId: parsed.postId }
}

export async function readSmmApprovalRequest(request: Request): Promise<unknown> {
  const parsed = await readStrictJsonRequest(request)
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).length !== 1 ||
    typeof parsed.postId !== 'string' ||
    !UUID_PATTERN.test(parsed.postId)
  ) {
    throw new TypeError('invalid_request_shape')
  }
  return parsed.postId
}
