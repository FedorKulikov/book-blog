import { randomUUID, timingSafeEqual } from 'node:crypto'
import { sha256Hex } from './canonical'

const MEDIA_BUCKET = 'smm'
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const RATE_WINDOW_SECONDS = 60
const RATE_MAX_REQUESTS = 10

type RpcError = { code?: string } | null

export interface SmmMediaClient {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: RpcError }>
  storage: {
    from(bucket: string): {
      upload(
        path: string,
        file: Uint8Array,
        options: {
          cacheControl: string
          contentType: string
          upsert: false
        },
      ): PromiseLike<{ data: unknown; error: unknown }>
    }
  }
}

export type SmmMediaConfig = {
  draftToken?: string
  supabaseUrl?: string
  secretKey?: string
}

type Dependencies = {
  config: SmmMediaConfig
  getClient: () => SmmMediaClient | null
}

class MediaUploadError extends Error {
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

function validBearerToken(header: string | null, expected: string): boolean {
  if (!header || header.length > 512 || !header.startsWith('Bearer ')) return false
  const candidate = Buffer.from(header.slice(7), 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')
  return candidate.length === expectedBytes.length && timingSafeEqual(candidate, expectedBytes)
}

async function readLimitedBytes(request: Request): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length')
  let declaredLength: number | null = null
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      throw new MediaUploadError(400, 'invalid_content_length')
    }
    declaredLength = Number(contentLength)
    if (!Number.isSafeInteger(declaredLength)) {
      throw new MediaUploadError(400, 'invalid_content_length')
    }
    if (declaredLength > MAX_IMAGE_BYTES) {
      throw new MediaUploadError(413, 'image_too_large')
    }
  }

  if (!request.body) throw new MediaUploadError(400, 'empty_image')

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new MediaUploadError(413, 'image_too_large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  if (total === 0) throw new MediaUploadError(400, 'empty_image')
  if (declaredLength !== null && total !== declaredLength) {
    throw new MediaUploadError(400, 'content_length_mismatch')
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function detectImage(bytes: Uint8Array): { mimeType: string; extension: string } {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return { mimeType: 'image/jpeg', extension: 'jpg' }
  }

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: 'image/png', extension: 'png' }
  }

  throw new MediaUploadError(415, 'image_format_unsupported')
}

async function applyRateLimit(client: SmmMediaClient, token: string): Promise<void> {
  let result: { data: unknown; error: RpcError }
  try {
    result = await client.rpc('smm_check_draft_rate_limit', {
      p_token_hash: sha256Hex(token),
      p_window_seconds: RATE_WINDOW_SECONDS,
      p_max_requests: RATE_MAX_REQUESTS,
    })
  } catch {
    throw new MediaUploadError(503, 'smm_media_storage_unavailable')
  }

  if (result.error || typeof result.data !== 'boolean') {
    throw new MediaUploadError(503, 'smm_media_storage_unavailable')
  }
  if (!result.data) {
    throw new MediaUploadError(429, 'rate_limited')
  }
}

export function createSmmMediaUploadHandler(dependencies: Dependencies) {
  return async function handle(request: Request): Promise<Response> {
    const { config } = dependencies
    const token = config.draftToken

    if (
      !token ||
      Buffer.byteLength(token, 'utf8') < 32 ||
      !config.secretKey?.startsWith('sb_secret_') ||
      !/^https:\/\/[^/]+$/i.test(config.supabaseUrl || '')
    ) {
      return json({ error: 'smm_media_endpoint_not_configured' }, 503)
    }

    if (!validBearerToken(request.headers.get('authorization'), token)) {
      return json({ error: 'unauthorized' }, 401)
    }

    const requestMime = (request.headers.get('content-type') || '')
      .split(';', 1)[0]
      ?.trim()
      .toLowerCase()

    if (requestMime !== 'image/jpeg' && requestMime !== 'image/png') {
      return json({ error: 'image_content_type_unsupported' }, 415)
    }

    let client: SmmMediaClient | null
    try {
      client = dependencies.getClient()
    } catch {
      return json({ error: 'smm_media_storage_unavailable' }, 503)
    }
    if (!client) return json({ error: 'smm_media_storage_unavailable' }, 503)

    try {
      await applyRateLimit(client, token)
      const bytes = await readLimitedBytes(request)
      const detected = detectImage(bytes)

      if (detected.mimeType !== requestMime) {
        throw new MediaUploadError(415, 'image_content_type_mismatch')
      }

      const path = 'smm/' + randomUUID() + '.' + detected.extension
      let uploadResult: { data: unknown; error: unknown }
      try {
        uploadResult = await client.storage.from(MEDIA_BUCKET).upload(path, bytes, {
          cacheControl: '3600',
          contentType: detected.mimeType,
          upsert: false,
        })
      } catch {
        throw new MediaUploadError(503, 'smm_media_storage_unavailable')
      }

      const uploaded = uploadResult.data
      const uploadedPath = uploaded !== null &&
        typeof uploaded === 'object' &&
        !Array.isArray(uploaded)
        ? (uploaded as Record<string, unknown>).path
        : null
      if (uploadResult.error || uploadedPath !== path) {
        throw new MediaUploadError(503, 'smm_media_storage_unavailable')
      }

      return json({
        file: {
          path,
          sha256: sha256Hex(bytes),
          bytes: bytes.byteLength,
          mimeType: detected.mimeType,
        },
      }, 201)
    } catch (error) {
      if (error instanceof MediaUploadError) {
        const headers: Record<string, string> = {}
        if (error.status === 429) {
          headers['Retry-After'] = String(RATE_WINDOW_SECONDS)
        }
        return json({ error: error.code }, error.status, headers)
      }
      return json({ error: 'smm_media_storage_unavailable' }, 503)
    }
  }
}
