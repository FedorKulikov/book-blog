import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSmmDraftPostHandler,
  type SmmRpcClient,
} from '../lib/smm/draft-ingress'
import { canonicalizeJson, sha256Hex } from '../lib/smm/canonical'

const token = 's'.repeat(48)
const materialId = '11111111-1111-4111-8111-111111111111'
const postId = '22222222-2222-4222-8222-222222222222'
const scheduledAt = '2026-12-10T10:00:00Z'

type RpcCall = { name: string; args: Record<string, unknown> }

function fakeClient(options: {
  rateLimit?: boolean
  errors?: Record<string, { code?: string }>
  ids?: Record<string, string>
} = {}) {
  const calls: RpcCall[] = []
  const client: SmmRpcClient = {
    rpc: async (name, args) => {
      calls.push({ name, args })
      const error = options.errors?.[name] ?? null
      if (error) return { data: null, error }
      if (name === 'smm_check_draft_rate_limit') {
        return { data: options.rateLimit ?? true, error: null }
      }
      if (name === 'smm_create_material') {
        return { data: options.ids?.[name] ?? materialId, error: null }
      }
      if (name === 'smm_create_post') {
        return { data: options.ids?.[name] ?? postId, error: null }
      }
      if (name === 'smm_update_draft') {
        return { data: options.ids?.[name] ?? postId, error: null }
      }
      throw new Error('Unexpected RPC call')
    },
  }
  return { client, calls }
}

function makeHandler(options: Parameters<typeof fakeClient>[0] = {}) {
  const fake = fakeClient(options)
  const handler = createSmmDraftPostHandler({
    config: {
      draftToken: token,
      supabaseUrl: 'https://project.supabase.co',
      secretKey: 'sb_secret_test-only-not-real',
      telegramChatId: '-1001234567890',
      vkGroupId: '123456',
    },
    getClient: () => fake.client,
  })
  return { handler, ...fake }
}

function request(body: unknown, authorization = 'Bearer ' + token): Request {
  return new Request('https://bukleb.ru/api/smm/drafts', {
    method: 'POST',
    headers: {
      authorization,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

function telegramPayload() {
  return {
    platform: 'telegram',
    addressee: { chat_id: -1001234567890, chat_username: '@bukleb' },
    scheduled_at: scheduledAt,
    body: 'Книги для долгих зимних вечеров',
    image: {
      path: 'smm/2026-12-10-winter.jpg',
      sha256: 'a'.repeat(64),
      bytes: 1200,
    },
    attachments: [] as unknown[],
    options: { link_preview: true },
  }
}

test('canonical JSON sorts keys by code point and hashes exact UTF-8 bytes', () => {
  assert.equal(canonicalizeJson({ z: 1, a: 'тест' }), '{"a":"тест","z":1}')
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.throws(() => canonicalizeJson({ value: 1.5 }))
  assert.throws(() => canonicalizeJson({ value: -0 }))
  assert.throws(() => canonicalizeJson({ value: undefined }))
})

test('missing configuration fails closed before client creation', async () => {
  let clientCreated = false
  const handler = createSmmDraftPostHandler({
    config: { draftToken: token },
    getClient: () => {
      clientCreated = true
      return null
    },
  })
  const response = await handler(request({ operation: 'create_material' }))
  assert.equal(response.status, 503)
  assert.equal(clientCreated, false)
})

test('wrong bearer token is rejected before client creation', async () => {
  let clientCreated = false
  const handler = createSmmDraftPostHandler({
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
  const response = await handler(request({}, 'Bearer wrong-token'))
  assert.equal(response.status, 401)
  assert.equal(clientCreated, false)
})

test('oversized body is rejected before draft RPC', async () => {
  const { handler, calls } = makeHandler()
  const huge = 'x'.repeat(65 * 1024)
  const response = await handler(new Request('https://bukleb.ru/api/smm/drafts', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ huge }),
  }))
  assert.equal(response.status, 413)
  assert.deepEqual(calls.map(call => call.name), ['smm_check_draft_rate_limit'])
})

test('create material calls only rate-limit and draft RPCs', async () => {
  const { handler, calls } = makeHandler()
  const response = await handler(request({
    operation: 'create_material',
    material: {
      slug: 'winter-reading',
      title: 'Книги для зимы',
      brief: 'Три книги для длинных зимних вечеров',
      sources: [{ title: 'Каталог', url: 'https://bukleb.ru/books' }],
    },
  }))
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), {
    material: { id: materialId, status: 'draft' },
  })
  assert.deepEqual(calls.map(call => call.name), [
    'smm_check_draft_rate_limit',
    'smm_create_material',
  ])
})

test('create post accepts empty attachments and builds canonical payload', async () => {
  const { handler, calls } = makeHandler()
  const payload = telegramPayload()
  const response = await handler(request({
    operation: 'create_post',
    materialId,
    platform: 'telegram',
    scheduledAt,
    payload,
  }))
  assert.equal(response.status, 201)
  const createCall = calls.find(call => call.name === 'smm_create_post')
  assert.ok(createCall)
  assert.equal(createCall.args.p_payload_canonical, canonicalizeJson(payload))
  assert.equal(createCall.args.p_platform, 'telegram')
  assert.equal(createCall.args.p_material_id, materialId)
  assert.deepEqual(JSON.parse(createCall.args.p_payload_canonical as string).attachments, [])
})

test('non-empty attachments are rejected before create RPC', async () => {
  const { handler, calls } = makeHandler()
  const payload = telegramPayload()
  payload.attachments = [{
    path: 'smm/attachment.pdf',
    sha256: 'a'.repeat(64),
    bytes: 1200,
  }]
  const response = await handler(request({
    operation: 'create_post',
    materialId,
    platform: 'telegram',
    scheduledAt,
    payload,
  }))
  assert.equal(response.status, 422)
  assert.deepEqual(await response.json(), { error: 'attachments_not_supported_yet' })
  assert.equal(calls.some(call => call.name === 'smm_create_post'), false)
})

test('target mismatch is rejected before create RPC', async () => {
  const { handler, calls } = makeHandler()
  const payload = telegramPayload()
  payload.addressee.chat_id = -1009999999999
  const response = await handler(request({
    operation: 'create_post',
    materialId,
    platform: 'telegram',
    scheduledAt,
    payload,
  }))
  assert.equal(response.status, 422)
  assert.equal(calls.some(call => call.name === 'smm_create_post'), false)
})

test('rate limit blocks all draft operations', async () => {
  const { handler, calls } = makeHandler({ rateLimit: false })
  const response = await handler(request({ operation: 'create_material', material: {} }))
  assert.equal(response.status, 429)
  assert.deepEqual(calls.map(call => call.name), ['smm_check_draft_rate_limit'])
  assert.equal(response.headers.get('retry-after'), '60')
})

test('update draft cannot return a different post id', async () => {
  const { handler } = makeHandler({ ids: { smm_update_draft: materialId } })
  const response = await handler(request({
    operation: 'update_draft',
    postId,
    scheduledAt,
    payload: telegramPayload(),
  }))
  assert.equal(response.status, 503)
})

test('database conflicts and internal errors are mapped without leaking messages', async () => {
  const conflict = makeHandler({ errors: { smm_create_material: { code: '23505' } } })
  const conflictResponse = await conflict.handler(request({
    operation: 'create_material',
    material: { slug: 'winter-reading', title: 'Книги для зимы', brief: '', sources: [] },
  }))
  assert.equal(conflictResponse.status, 409)
  assert.deepEqual(await conflictResponse.json(), { error: 'draft_conflict' })

  const internal = makeHandler({ errors: { smm_create_material: { code: 'XX000' } } })
  const internalResponse = await internal.handler(request({
    operation: 'create_material',
    material: { slug: 'winter-reading', title: 'Книги для зимы', brief: '', sources: [] },
  }))
  assert.equal(internalResponse.status, 503)
  assert.deepEqual(await internalResponse.json(), { error: 'draft_storage_unavailable' })
})
