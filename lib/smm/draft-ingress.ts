import { timingSafeEqual } from 'node:crypto'
import { canonicalizeJson, sha256Hex } from './canonical'

const MAX_BODY_BYTES = 64 * 1024
const MAX_FILE_BYTES = 10 * 1024 * 1024
const RATE_WINDOW_SECONDS = 60
const RATE_MAX_REQUESTS = 30

type RpcError = { code?: string } | null

export interface SmmRpcClient {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: RpcError }>
}

export type SmmDraftConfig = {
  draftToken?: string
  supabaseUrl?: string
  secretKey?: string
  telegramChatId?: string
  vkGroupId?: string
}

type Dependencies = {
  config: SmmDraftConfig
  getClient: () => SmmRpcClient | null
}

type DraftMaterial = {
  slug: string
  title: string
  brief: string
  sources: Array<{ title: string; url: string }>
}

type DraftPayload = {
  platform: 'telegram' | 'vk'
  addressee: Record<string, unknown>
  scheduled_at: string
  body: string
  image: Record<string, unknown> | null
  attachments: Array<Record<string, unknown>>
  options: Record<string, unknown>
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}

function json(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Authorization',
      ...extraHeaders,
    },
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value).sort()
  const allowed = [...expected].sort()
  return actual.length === allowed.length && actual.every((key, index) => key === allowed[index])
}

function requireRecord(value: unknown, code: string): Record<string, unknown> {
  if (!isRecord(value)) throw new RequestError(422, code)
  return value
}

function requireString(
  value: unknown,
  min: number,
  max: number,
  code: string,
): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new RequestError(422, code)
  }
  return value
}

function requireUuid(value: unknown, code: string): string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new RequestError(422, code)
  }
  return value
}

function requireUtcDate(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
  ) {
    throw new RequestError(422, 'invalid_scheduled_at')
  }
  const parsed = new Date(value)
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 19) !== value.slice(0, 19)
  ) {
    throw new RequestError(422, 'invalid_scheduled_at')
  }
  return value
}

function configuredTargetId(value: string | undefined, code: string): number {
  if (!value || !/^-?\d+$/.test(value)) throw new RequestError(503, code)
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number === 0) throw new RequestError(503, code)
  return number
}

function validateMaterial(value: unknown): DraftMaterial {
  const material = requireRecord(value, 'invalid_material')
  if (!hasExactKeys(material, ['slug', 'title', 'brief', 'sources'])) {
    throw new RequestError(422, 'invalid_material_shape')
  }

  const slug = requireString(material.slug, 1, 120, 'invalid_material_slug')
  if (!/^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/.test(slug)) {
    throw new RequestError(422, 'invalid_material_slug')
  }

  const title = requireString(material.title, 3, 160, 'invalid_material_title')
  const brief = requireString(material.brief, 0, 2000, 'invalid_material_brief')
  if (!Array.isArray(material.sources) || material.sources.length > 20) {
    throw new RequestError(422, 'invalid_material_sources')
  }

  const sources = material.sources.map((item, index) => {
    const source = requireRecord(item, 'invalid_material_source')
    if (!hasExactKeys(source, ['title', 'url'])) {
      throw new RequestError(422, 'invalid_material_source')
    }
    const sourceTitle = requireString(source.title, 1, 180, 'invalid_material_source_title')
    const sourceUrl = requireString(source.url, 1, 2048, 'invalid_material_source_url')
    let parsed: URL
    try {
      parsed = new URL(sourceUrl)
    } catch {
      throw new RequestError(422, 'invalid_material_source_url')
    }
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      throw new RequestError(422, 'invalid_material_source_url')
    }
    return { title: sourceTitle, url: parsed.toString() }
  })

  return { slug, title, brief, sources }
}

function validateMediaFile(value: unknown): Record<string, unknown> {
  const file = requireRecord(value, 'invalid_media_file')
  if (!hasExactKeys(file, ['path', 'sha256', 'bytes'])) {
    throw new RequestError(422, 'invalid_media_file')
  }

  const path = requireString(file.path, 6, 240, 'invalid_media_path')
  const segments = path.split('/')
  if (
    !path.startsWith('smm/') ||
    segments.length < 2 ||
    segments.some(segment => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(segment) || segment === '.' || segment === '..')
  ) {
    throw new RequestError(422, 'invalid_media_path')
  }

  if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
    throw new RequestError(422, 'invalid_media_hash')
  }
  if (
    typeof file.bytes !== 'number' ||
    !Number.isSafeInteger(file.bytes) ||
    file.bytes < 1 ||
    file.bytes > MAX_FILE_BYTES
  ) {
    throw new RequestError(422, 'invalid_media_size')
  }

  return { path, sha256: file.sha256, bytes: file.bytes }
}

function validatePayload(
  value: unknown,
  platform: 'telegram' | 'vk',
  scheduledAt: string,
  config: SmmDraftConfig,
): DraftPayload {
  const payload = requireRecord(value, 'invalid_payload')
  if (!hasExactKeys(payload, [
    'platform',
    'addressee',
    'scheduled_at',
    'body',
    'image',
    'attachments',
    'options',
  ])) {
    throw new RequestError(422, 'invalid_payload_shape')
  }
  if (payload.platform !== platform) throw new RequestError(422, 'payload_platform_mismatch')
  if (requireUtcDate(payload.scheduled_at) !== scheduledAt) {
    throw new RequestError(422, 'payload_schedule_mismatch')
  }

  const body = requireString(payload.body, 1, platform === 'telegram' ? 4096 : 16000, 'invalid_payload_body')
  if (!body.trim() || body.includes('\u0000')) {
    throw new RequestError(422, 'invalid_payload_body')
  }

  const addressee = requireRecord(payload.addressee, 'invalid_payload_addressee')
  if (platform === 'telegram') {
    if (!hasExactKeys(addressee, Object.keys(addressee).includes('chat_username')
      ? ['chat_id', 'chat_username']
      : ['chat_id'])) {
      throw new RequestError(422, 'invalid_payload_addressee')
    }
    const chatId = addressee.chat_id
    const allowedId = configuredTargetId(config.telegramChatId, 'telegram_target_not_configured')
    if (allowedId >= 0) throw new RequestError(503, 'telegram_target_not_configured')
    if (typeof chatId !== 'number' || !Number.isSafeInteger(chatId) || chatId !== allowedId) {
      throw new RequestError(422, 'telegram_target_not_allowed')
    }
    if (
      addressee.chat_username !== undefined &&
      (typeof addressee.chat_username !== 'string' || !/^@[A-Za-z0-9_]{5,32}$/.test(addressee.chat_username))
    ) {
      throw new RequestError(422, 'invalid_telegram_username')
    }
  } else {
    if (!hasExactKeys(addressee, Object.keys(addressee).includes('group_screen_name')
      ? ['group_id', 'group_screen_name']
      : ['group_id'])) {
      throw new RequestError(422, 'invalid_payload_addressee')
    }
    const groupId = addressee.group_id
    const allowedId = configuredTargetId(config.vkGroupId, 'vk_target_not_configured')
    if (allowedId <= 0) throw new RequestError(503, 'vk_target_not_configured')
    if (typeof groupId !== 'number' || !Number.isSafeInteger(groupId) || groupId !== allowedId) {
      throw new RequestError(422, 'vk_target_not_allowed')
    }
    if (
      addressee.group_screen_name !== undefined &&
      (typeof addressee.group_screen_name !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(addressee.group_screen_name))
    ) {
      throw new RequestError(422, 'invalid_vk_screen_name')
    }
  }

  const image = payload.image === null ? null : validateMediaFile(payload.image)
  if (!Array.isArray(payload.attachments) || payload.attachments.length > 10) {
    throw new RequestError(422, 'invalid_payload_attachments')
  }
  const attachments = payload.attachments.map(validateMediaFile)

  const options = requireRecord(payload.options, 'invalid_payload_options')
  const allowedOptions = platform === 'telegram'
    ? ['link_preview', 'disable_notification']
    : ['from_group', 'signed', 'friends_only']
  if (Object.keys(options).some(key => !allowedOptions.includes(key))) {
    throw new RequestError(422, 'invalid_payload_options')
  }
  if (Object.values(options).some(value => typeof value !== 'boolean')) {
    throw new RequestError(422, 'invalid_payload_options')
  }

  return {
    platform,
    addressee,
    scheduled_at: scheduledAt,
    body,
    image,
    attachments,
    options,
  }
}

async function readLimitedJson(request: Request): Promise<unknown> {
  const contentType = (request.headers.get('content-type') || '').split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') throw new RequestError(415, 'content_type_must_be_json')

  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) throw new RequestError(400, 'invalid_content_length')
    if (Number(contentLength) > MAX_BODY_BYTES) throw new RequestError(413, 'body_too_large')
  }

  if (!request.body) throw new RequestError(400, 'empty_body')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new RequestError(413, 'body_too_large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  if (total === 0) throw new RequestError(400, 'empty_body')
  const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new RequestError(400, 'invalid_utf8')
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new RequestError(400, 'invalid_json')
  }
}

function errorStatus(error: RpcError): { status: number; code: string } {
  switch (error?.code) {
    case '23505':
      return { status: 409, code: 'draft_conflict' }
    case '22023':
    case '22P02':
    case '23514':
      return { status: 422, code: 'draft_rejected' }
    case 'P0002':
      return { status: 404, code: 'draft_not_found' }
    default:
      return { status: 503, code: 'draft_storage_unavailable' }
  }
}

function validBearerToken(header: string | null, expected: string): boolean {
  if (!header || header.length > 512 || !header.startsWith('Bearer ')) return false
  const candidate = Buffer.from(header.slice(7), 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')
  return candidate.length === expectedBytes.length && timingSafeEqual(candidate, expectedBytes)
}

async function rpc(
  client: SmmRpcClient,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const result = await client.rpc(name, args)
  if (result.error) {
    const mapped = errorStatus(result.error)
    throw new RequestError(mapped.status, mapped.code)
  }
  return result.data
}

export function createSmmDraftPostHandler(dependencies: Dependencies) {
  return async function handle(request: Request): Promise<Response> {
    const { config } = dependencies
    const token = config.draftToken
    const secretKey = config.secretKey
    const url = config.supabaseUrl

    if (
      !token ||
      Buffer.byteLength(token, 'utf8') < 32 ||
      !secretKey?.startsWith('sb_secret_') ||
      !url
    ) {
      return json({ error: 'smm_draft_endpoint_not_configured' }, 503)
    }

    if (!validBearerToken(request.headers.get('authorization'), token)) {
      return json({ error: 'unauthorized' }, 401)
    }

    let client: SmmRpcClient | null
    try {
      client = dependencies.getClient()
    } catch {
      return json({ error: 'smm_draft_storage_unavailable' }, 503)
    }
    if (!client) return json({ error: 'smm_draft_storage_unavailable' }, 503)

    try {
      const rateLimit = await rpc(client, 'smm_check_draft_rate_limit', {
        p_token_hash: sha256Hex(token),
        p_window_seconds: RATE_WINDOW_SECONDS,
        p_max_requests: RATE_MAX_REQUESTS,
      })
      if (typeof rateLimit !== 'boolean') {
        return json({ error: 'smm_draft_storage_unavailable' }, 503)
      }
      if (!rateLimit) {
        return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(RATE_WINDOW_SECONDS) })
      }

      const body = requireRecord(await readLimitedJson(request), 'invalid_request')
      const operation = body.operation

      if (operation === 'create_material') {
        if (!hasExactKeys(body, ['operation', 'material'])) {
          throw new RequestError(422, 'invalid_request_shape')
        }
        const material = validateMaterial(body.material)
        const id = await rpc(client, 'smm_create_material', {
          p_slug: material.slug,
          p_title: material.title,
          p_brief: material.brief,
          p_sources: material.sources,
        })
        if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) {
          return json({ error: 'smm_draft_storage_unavailable' }, 503)
        }
        return json({ material: { id, status: 'draft' } }, 201)
      }

      if (operation === 'create_post') {
        if (!hasExactKeys(body, ['operation', 'materialId', 'platform', 'scheduledAt', 'payload'])) {
          throw new RequestError(422, 'invalid_request_shape')
        }
        const materialId = requireUuid(body.materialId, 'invalid_material_id')
        if (body.platform !== 'telegram' && body.platform !== 'vk') {
          throw new RequestError(422, 'invalid_platform')
        }
        const platform = body.platform
        const scheduledAt = requireUtcDate(body.scheduledAt)
        const payload = validatePayload(body.payload, platform, scheduledAt, config)
        const payloadCanonical = canonicalizeJson(payload)
        const id = await rpc(client, 'smm_create_post', {
          p_material_id: materialId,
          p_platform: platform,
          p_payload_canonical: payloadCanonical,
          p_scheduled_at: scheduledAt,
        })
        if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) {
          return json({ error: 'smm_draft_storage_unavailable' }, 503)
        }
        return json({ post: { id, status: 'draft', platform } }, 201)
      }

      if (operation === 'update_draft') {
        if (!hasExactKeys(body, ['operation', 'postId', 'scheduledAt', 'payload'])) {
          throw new RequestError(422, 'invalid_request_shape')
        }
        const postId = requireUuid(body.postId, 'invalid_post_id')
        const scheduledAt = requireUtcDate(body.scheduledAt)
        const payloadValue = requireRecord(body.payload, 'invalid_payload')
        if (payloadValue.platform !== 'telegram' && payloadValue.platform !== 'vk') {
          throw new RequestError(422, 'invalid_platform')
        }
        const platform = payloadValue.platform
        const payload = validatePayload(payloadValue, platform, scheduledAt, config)
        const payloadCanonical = canonicalizeJson(payload)
        const id = await rpc(client, 'smm_update_draft', {
          p_post_id: postId,
          p_payload_canonical: payloadCanonical,
          p_scheduled_at: scheduledAt,
        })
        if (typeof id !== 'string' || id !== postId) {
          return json({ error: 'smm_draft_storage_unavailable' }, 503)
        }
        return json({ post: { id, status: 'draft', platform } }, 200)
      }

      throw new RequestError(422, 'unknown_draft_operation')
    } catch (error) {
      if (error instanceof RequestError) {
        return json({ error: error.code }, error.status)
      }
      return json({ error: 'smm_draft_storage_unavailable' }, 503)
    }
  }
}
