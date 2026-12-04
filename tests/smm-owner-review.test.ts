import assert from 'node:assert/strict'
import test from 'node:test'
import {
  approveSmmOwnerDraft,
  listSmmOwnerDrafts,
  listSmmOwnerUnknown,
  readSmmApprovalRequest,
  readSmmUnknownResolutionRequest,
  resolveSmmUnknownPost,
  type SmmOwnerClient,
  type SmmUnknownOwnerClient,
} from '../lib/smm/owner-review'
import { canonicalizeJson, sha256Hex } from '../lib/smm/canonical'

const adminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const postId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const scheduledAt = '2026-12-10T10:00:00Z'

type FakeOptions = {
  user?: { id: string } | null
  authError?: boolean
  rows?: unknown
  rpcError?: { code?: string } | null
  approveId?: string
  adminStatus?: unknown
  resolutionData?: unknown
  unknownRows?: unknown
  tableError?: boolean
}

function makeClient(options: FakeOptions = {}) {
  const calls: Array<{ name: string; args?: Record<string, unknown> }> = []
  const client: SmmOwnerClient = {
    auth: {
      getUser: async () => ({
        data: { user: options.user === undefined ? { id: adminId } : options.user },
        error: options.authError ? new Error('auth unavailable') : null,
      }),
    },
    rpc: async (name, args) => {
      calls.push({ name, args })
      if (options.rpcError) return { data: null, error: options.rpcError }
      if (name === 'smm_list_owner_drafts') {
        return { data: options.rows === undefined ? [validRow()] : options.rows, error: null }
      }
      if (name === 'smm_approve_post') {
        return { data: options.approveId ?? postId, error: null }
      }
      if (name === 'smm_is_current_user_admin') {
        return { data: options.adminStatus ?? true, error: null }
      }
      if (
        name === 'smm_resolve_unknown_published' ||
        name === 'smm_authorize_retry' ||
        name === 'smm_resolve_unknown_cancelled'
      ) {
        return { data: options.resolutionData ?? true, error: null }
      }
      throw new Error('Unexpected RPC call')
    },
  }
  return { client, calls }
}

function validRow() {
  const payload = {
    platform: 'telegram',
    addressee: { chat_id: -1001234567890 },
    scheduled_at: scheduledAt,
    body: 'Книги для долгих зимних вечеров',
    image: { path: 'smm/winter.jpg', sha256: 'a'.repeat(64), bytes: 100 },
    attachments: [],
    options: { link_preview: true },
  }
  const canonical = canonicalizeJson(payload)
  return {
    id: postId,
    material_title: 'Книги для зимы',
    platform: 'telegram',
    scheduled_at: scheduledAt,
    payload_canonical: canonical,
    payload_hash: sha256Hex(canonical),
  }
}

test('list rejects anonymous sessions before RPC', async () => {
  const fake = makeClient({ user: null })
  const response = await listSmmOwnerDrafts(fake.client)
  assert.equal(response.status, 401)
  assert.deepEqual(fake.calls, [])
})

test('list returns only preview fields and omits Storage path and file hash', async () => {
  const fake = makeClient()
  const response = await listSmmOwnerDrafts(fake.client)
  assert.equal(response.status, 200)
  const data = await response.json() as { drafts: Array<Record<string, unknown>> }
  assert.equal(data.drafts.length, 1)
  assert.equal(data.drafts[0]?.body, 'Книги для долгих зимних вечеров')
  assert.equal(data.drafts[0]?.hasImage, true)
  assert.equal(JSON.stringify(data).includes('smm/winter.jpg'), false)
  assert.equal(JSON.stringify(data).includes('a'.repeat(64)), false)
  assert.deepEqual(fake.calls, [{ name: 'smm_list_owner_drafts', args: undefined }])
})

test('list rejects rows with non-canonical payload or mismatched hash', async () => {
  const row = validRow()
  const invalid = { ...row, payload_hash: 'b'.repeat(64) }
  const fake = makeClient({ rows: [invalid] })
  const response = await listSmmOwnerDrafts(fake.client)
  assert.equal(response.status, 503)
})

test('list maps database admin rejection to 403', async () => {
  const fake = makeClient({ rpcError: { code: '42501' } })
  const response = await listSmmOwnerDrafts(fake.client)
  assert.equal(response.status, 403)
})

test('approve requires an authenticated user and valid post UUID', async () => {
  const anon = makeClient({ user: null })
  const anonResponse = await approveSmmOwnerDraft(anon.client, postId)
  assert.equal(anonResponse.status, 401)
  assert.deepEqual(anon.calls, [])

  const fake = makeClient()
  const invalidResponse = await approveSmmOwnerDraft(fake.client, 'not-a-uuid')
  assert.equal(invalidResponse.status, 400)
  assert.deepEqual(fake.calls, [])
})

test('approve invokes only the owner approval RPC with post ID', async () => {
  const fake = makeClient()
  const response = await approveSmmOwnerDraft(fake.client, postId)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { approved: true, id: postId })
  assert.deepEqual(fake.calls, [{
    name: 'smm_approve_post',
    args: { p_post_id: postId },
  }])
})

test('approve rejects stale or non-draft posts', async () => {
  const fake = makeClient({ rpcError: { code: '22023' } })
  const response = await approveSmmOwnerDraft(fake.client, postId)
  assert.equal(response.status, 409)
})

test('approve never treats a different RPC ID as success', async () => {
  const fake = makeClient({ approveId: adminId })
  const response = await approveSmmOwnerDraft(fake.client, postId)
  assert.equal(response.status, 503)
})

test('approval request is strict JSON with only postId', async () => {
  const request = new Request('https://bukleb.ru/api/smm/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ postId }),
  })
  assert.equal(await readSmmApprovalRequest(request), postId)

  const extra = new Request('https://bukleb.ru/api/smm/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ postId, approvedBy: adminId }),
  })
  await assert.rejects(() => readSmmApprovalRequest(extra))
})


test('approval request rejects oversized JSON before parsing', async () => {
  const request = new Request('https://bukleb.ru/api/smm/approve', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': '5000',
    },
    body: JSON.stringify({ postId, padding: 'x'.repeat(5000) }),
  })
  await assert.rejects(() => readSmmApprovalRequest(request), { name: 'RangeError' })
})

test('approval request rejects non-JSON content type', async () => {
  const request = new Request('https://bukleb.ru/api/smm/approve', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: postId,
  })
  await assert.rejects(() => readSmmApprovalRequest(request), { name: 'TypeError' })
})


function validUnknownRow() {
  return {
    id: postId,
    platform: 'telegram',
    scheduled_at: scheduledAt,
    external_id: null,
    post_url: null,
    updated_at: '2026-12-10T10:01:00Z',
    payload_canonical: '{"must":"not be selected"}',
    payload_hash: 'c'.repeat(64),
    last_error: 'internal_error_code',
  }
}

function makeUnknownClient(options: FakeOptions = {}) {
  const base = makeClient(options)
  const tableCalls: Array<Record<string, unknown>> = []
  const client = {
    ...base.client,
    from: (table: 'smm_posts') => ({
      select: (columns: string) => ({
        eq: (column: 'status', value: 'unknown') => ({
          order: (orderColumn: 'updated_at', orderOptions: { ascending: boolean }) => ({
            limit: async (count: number) => {
              tableCalls.push({ table, columns, column, value, orderColumn, orderOptions, count })
              if (options.tableError) return { data: null, error: { code: 'XX000' } }
              return {
                data: options.unknownRows === undefined ? [validUnknownRow()] : options.unknownRows,
                error: null,
              }
            },
          }),
        }),
      }),
    }),
  } as unknown as SmmUnknownOwnerClient
  return { client, calls: base.calls, tableCalls }
}

test('unknown queue rejects anonymous sessions before RPC or table query', async () => {
  const fake = makeUnknownClient({ user: null })
  const response = await listSmmOwnerUnknown(fake.client)
  assert.equal(response.status, 401)
  assert.deepEqual(fake.calls, [])
  assert.deepEqual(fake.tableCalls, [])
})

test('unknown queue rejects non-admin before selecting SMM rows', async () => {
  const fake = makeUnknownClient({ adminStatus: false })
  const response = await listSmmOwnerUnknown(fake.client)
  assert.equal(response.status, 403)
  assert.deepEqual(fake.calls, [{ name: 'smm_is_current_user_admin', args: undefined }])
  assert.deepEqual(fake.tableCalls, [])
})

test('unknown queue selects a strict column allowlist and returns no payload or error internals', async () => {
  const fake = makeUnknownClient()
  const response = await listSmmOwnerUnknown(fake.client)
  assert.equal(response.status, 200)
  const data = await response.json() as { unknowns: Array<Record<string, unknown>> }
  assert.equal(data.unknowns.length, 1)
  assert.deepEqual(data.unknowns[0], {
    id: postId,
    platform: 'telegram',
    scheduledAt,
    externalId: null,
    externalUrl: null,
    updatedAt: '2026-12-10T10:01:00Z',
  })
  assert.equal(JSON.stringify(data).includes('must'), false)
  assert.equal(JSON.stringify(data).includes('internal_error_code'), false)
  assert.deepEqual(fake.tableCalls, [{
    table: 'smm_posts',
    columns: 'id, platform, scheduled_at, external_id, post_url, updated_at',
    column: 'status',
    value: 'unknown',
    orderColumn: 'updated_at',
    orderOptions: { ascending: false },
    count: 100,
  }])
})

test('unknown queue fails closed on malformed rows and database errors', async () => {
  const malformed = makeUnknownClient({ unknownRows: [{ ...validUnknownRow(), platform: 'other' }] })
  assert.equal((await listSmmOwnerUnknown(malformed.client)).status, 503)

  const unavailable = makeUnknownClient({ tableError: true })
  assert.equal((await listSmmOwnerUnknown(unavailable.client)).status, 503)
})

test('manual published resolution derives a receipt hash and sends no actor identity', async () => {
  const fake = makeClient()
  const input = {
    action: 'published' as const,
    postId,
    externalId: '12345',
    externalUrl: 'https://t.me/hleba_i_bukvy/12345',
  }
  const response = await resolveSmmUnknownPost(fake.client, input)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { resolved: true, status: 'published' })
  assert.equal(fake.calls.length, 1)
  const call = fake.calls[0]
  assert.equal(call.name, 'smm_resolve_unknown_published')
  assert.deepEqual(call.args, {
    p_post_id: postId,
    p_external_id: '12345',
    p_external_url: 'https://t.me/hleba_i_bukvy/12345',
    p_response_hash: sha256Hex(canonicalizeJson({
      source: 'owner_manual_resolution',
      post_id: postId,
      external_id: '12345',
      external_url: 'https://t.me/hleba_i_bukvy/12345',
    })),
  })
  assert.equal(JSON.stringify(call.args).includes(adminId), false)
})

test('retry and cancel call only their dedicated owner RPCs', async () => {
  const retry = makeClient()
  const retryResponse = await resolveSmmUnknownPost(retry.client, { action: 'retry', postId })
  assert.equal(retryResponse.status, 200)
  assert.deepEqual(retry.calls, [{
    name: 'smm_authorize_retry',
    args: { p_post_id: postId },
  }])

  const cancel = makeClient()
  const cancelResponse = await resolveSmmUnknownPost(cancel.client, { action: 'cancel', postId })
  assert.equal(cancelResponse.status, 200)
  assert.deepEqual(cancel.calls, [{
    name: 'smm_resolve_unknown_cancelled',
    args: { p_post_id: postId },
  }])
})

test('unknown resolution requires a session and treats stale posts as conflicts', async () => {
  const anonymous = makeClient({ user: null })
  const anonymousResponse = await resolveSmmUnknownPost(
    anonymous.client,
    { action: 'cancel', postId },
  )
  assert.equal(anonymousResponse.status, 401)
  assert.deepEqual(anonymous.calls, [])

  const stale = makeClient({ resolutionData: false })
  const staleResponse = await resolveSmmUnknownPost(
    stale.client,
    { action: 'cancel', postId },
  )
  assert.equal(staleResponse.status, 409)
})

test('unknown resolution maps owner and receipt conflicts safely', async () => {
  const notOwner = makeClient({ rpcError: { code: '42501' } })
  assert.equal((await resolveSmmUnknownPost(
    notOwner.client,
    { action: 'cancel', postId },
  )).status, 403)

  const receiptConflict = makeClient({ rpcError: { code: '23505' } })
  assert.equal((await resolveSmmUnknownPost(
    receiptConflict.client,
    {
      action: 'published',
      postId,
      externalId: '12345',
      externalUrl: null,
    },
  )).status, 409)
})

test('unknown resolution request parser accepts only exact action-specific shapes', async () => {
  const publishedRequest = new Request('https://bukleb.ru/api/smm/unknown', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'published',
      postId,
      externalId: '12345',
      externalUrl: 'https://t.me/hleba_i_bukvy/12345',
    }),
  })
  assert.deepEqual(await readSmmUnknownResolutionRequest(publishedRequest), {
    action: 'published',
    postId,
    externalId: '12345',
    externalUrl: 'https://t.me/hleba_i_bukvy/12345',
  })

  const retryRequest = new Request('https://bukleb.ru/api/smm/unknown', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', postId }),
  })
  assert.deepEqual(await readSmmUnknownResolutionRequest(retryRequest), {
    action: 'retry',
    postId,
  })

  const invalidUrl = new Request('https://bukleb.ru/api/smm/unknown', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'published',
      postId,
      externalId: '12345',
      externalUrl: 'http://example.com/post',
    }),
  })
  await assert.rejects(() => readSmmUnknownResolutionRequest(invalidUrl))

  const extraField = new Request('https://bukleb.ru/api/smm/unknown', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', postId, userId: adminId }),
  })
  await assert.rejects(() => readSmmUnknownResolutionRequest(extraField))
})

test('authentication service failure does not become an unauthenticated success', async () => {
  const fake = makeClient({ authError: true })
  const response = await approveSmmOwnerDraft(fake.client, postId)
  assert.equal(response.status, 503)
  assert.deepEqual(fake.calls, [])
})
