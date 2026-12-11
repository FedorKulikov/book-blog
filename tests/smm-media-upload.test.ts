import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSmmMediaUploadHandler,
  type SmmMediaClient,
} from '../lib/smm/media-upload'
import { sha256Hex } from '../lib/smm/canonical'

const token = 'media-upload-test-token-which-is-long-enough'
const pngBytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d,
])
const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

type Options = {
  rateLimit?: boolean
  rateError?: boolean
  uploadError?: boolean
}

function fakeClient(options: Options = {}) {
  const calls: Array<{ name: string; args?: Record<string, unknown> }> = []
  const client: SmmMediaClient = {
    rpc: async (name, args) => {
      calls.push({ name, args })
      if (options.rateError) return { data: null, error: { code: 'XX000' } }
      if (name === 'smm_check_draft_rate_limit') {
        return { data: options.rateLimit ?? true, error: null }
      }
      throw new Error('Unexpected RPC call')
    },
    storage: {
      from: bucket => ({
        upload: async (path, file, uploadOptions) => {
          calls.push({
            name: 'storage.upload',
            args: {
              bucket,
              path,
              byteLength: file.byteLength,
              contentType: uploadOptions.contentType,
              cacheControl: uploadOptions.cacheControl,
              upsert: uploadOptions.upsert,
              sha256: sha256Hex(file),
            },
          })
          return options.uploadError
            ? { data: null, error: { message: 'do not expose this provider error' } }
            : { data: { path }, error: null }
        },
      }),
    },
  }
  return { client, calls }
}

function makeHandler(options: Options = {}) {
  const fake = fakeClient(options)
  const handler = createSmmMediaUploadHandler({
    config: {
      draftToken: token,
      supabaseUrl: 'https://project.supabase.co',
      secretKey: 'sb_secret_test-only-not-real',
    },
    getClient: () => fake.client,
  })
  return { handler, ...fake }
}

function bodyBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function imageRequest(
  bytes: Uint8Array = pngBytes,
  contentType = 'image/png',
  authorization = 'Bearer ' + token,
): Request {
  return new Request('https://bukleb.ru/api/smm/media', {
    method: 'POST',
    headers: {
      authorization,
      'content-type': contentType,
    },
    body: bodyBuffer(bytes),
  })
}

test('missing configuration fails closed before client creation', async () => {
  let clientCreated = false
  const handler = createSmmMediaUploadHandler({
    config: { draftToken: token },
    getClient: () => {
      clientCreated = true
      return null
    },
  })
  const response = await handler(imageRequest())
  assert.equal(response.status, 503)
  assert.equal(clientCreated, false)
})

test('wrong bearer token is rejected before client creation', async () => {
  let clientCreated = false
  const handler = createSmmMediaUploadHandler({
    config: {
      draftToken: token,
      supabaseUrl: 'https://project.supabase.co',
      secretKey: 'sb_secret_test-only-not-real',
    },
    getClient: () => {
      clientCreated = true
      return null
    },
  })
  const response = await handler(imageRequest(pngBytes, 'image/png', 'Bearer wrong-token'))
  assert.equal(response.status, 401)
  assert.equal(clientCreated, false)
})

test('unsupported content type is rejected before client creation', async () => {
  let clientCreated = false
  const handler = createSmmMediaUploadHandler({
    config: {
      draftToken: token,
      supabaseUrl: 'https://project.supabase.co',
      secretKey: 'sb_secret_test-only-not-real',
    },
    getClient: () => {
      clientCreated = true
      return null
    },
  })
  const response = await handler(imageRequest(pngBytes, 'image/svg+xml'))
  assert.equal(response.status, 415)
  assert.equal(clientCreated, false)
})

test('valid PNG is verified, hashed and uploaded into the private SMM bucket', async () => {
  const { handler, calls } = makeHandler()
  const response = await handler(imageRequest())
  assert.equal(response.status, 201)

  const data = await response.json() as {
    file: { path: string; sha256: string; bytes: number; mimeType: string }
  }
  assert.match(data.file.path, /^smm\/[0-9a-f-]{36}\.png$/)
  assert.equal(data.file.sha256, sha256Hex(pngBytes))
  assert.equal(data.file.bytes, pngBytes.byteLength)
  assert.equal(data.file.mimeType, 'image/png')

  assert.deepEqual(calls.map(call => call.name), [
    'smm_check_draft_rate_limit',
    'storage.upload',
  ])
  assert.deepEqual(calls[0]?.args, {
    p_token_hash: sha256Hex(token),
    p_window_seconds: 60,
    p_max_requests: 10,
  })
  assert.deepEqual(calls[1]?.args, {
    bucket: 'smm',
    path: data.file.path,
    byteLength: pngBytes.byteLength,
    contentType: 'image/png',
    cacheControl: '3600',
    upsert: false,
    sha256: sha256Hex(pngBytes),
  })
})

test('JPEG signature is accepted even when filename is not supplied', async () => {
  const { handler, calls } = makeHandler()
  const response = await handler(imageRequest(jpegBytes, 'image/jpeg'))
  assert.equal(response.status, 201)
  const data = await response.json() as { file: { path: string; mimeType: string } }
  assert.match(data.file.path, /^smm\/[0-9a-f-]{36}\.jpg$/)
  assert.equal(data.file.mimeType, 'image/jpeg')
  assert.equal(calls.some(call => call.name === 'storage.upload'), true)
})

test('declared MIME type must match actual image signature', async () => {
  const { handler, calls } = makeHandler()
  const response = await handler(imageRequest(pngBytes, 'image/jpeg'))
  assert.equal(response.status, 415)
  assert.equal((await response.json()).error, 'image_content_type_mismatch')
  assert.equal(calls.some(call => call.name === 'storage.upload'), false)
})

test('unsupported file bytes are rejected before Storage upload', async () => {
  const { handler, calls } = makeHandler()
  const response = await handler(imageRequest(new Uint8Array([0x25, 0x50, 0x44, 0x46])))
  assert.equal(response.status, 415)
  assert.equal((await response.json()).error, 'image_format_unsupported')
  assert.equal(calls.some(call => call.name === 'storage.upload'), false)
})

test('shared draft token rate limit applies to media uploads', async () => {
  const { handler, calls } = makeHandler({ rateLimit: false })
  const response = await handler(imageRequest())
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '60')
  assert.deepEqual(calls.map(call => call.name), ['smm_check_draft_rate_limit'])
})

test('rate-limit RPC errors fail closed without attempting upload', async () => {
  const { handler, calls } = makeHandler({ rateError: true })
  const response = await handler(imageRequest())
  assert.equal(response.status, 503)
  assert.deepEqual(calls.map(call => call.name), ['smm_check_draft_rate_limit'])
})

test('oversized Content-Length is rejected before reading or uploading', async () => {
  const { handler, calls } = makeHandler()
  const response = await handler(new Request('https://bukleb.ru/api/smm/media', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'image/png',
      'content-length': String(10 * 1024 * 1024 + 1),
    },
    body: bodyBuffer(pngBytes),
  }))
  assert.equal(response.status, 413)
  assert.deepEqual(calls.map(call => call.name), ['smm_check_draft_rate_limit'])
})

test('Storage errors do not expose provider details or return a media path', async () => {
  const { handler, calls } = makeHandler({ uploadError: true })
  const response = await handler(imageRequest())
  assert.equal(response.status, 503)
  const body = await response.json() as Record<string, unknown>
  assert.deepEqual(body, { error: 'smm_media_storage_unavailable' })
  assert.equal(JSON.stringify(body).includes('do not expose'), false)
  assert.equal(calls.some(call => call.name === 'storage.upload'), true)
})
