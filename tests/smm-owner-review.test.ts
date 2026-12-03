import assert from 'node:assert/strict'
import test from 'node:test'
import {
  approveSmmOwnerDraft,
  listSmmOwnerDrafts,
  readSmmApprovalRequest,
  type SmmOwnerClient,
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

test('authentication service failure does not become an unauthenticated success', async () => {
  const fake = makeClient({ authError: true })
  const response = await approveSmmOwnerDraft(fake.client, postId)
  assert.equal(response.status, 503)
  assert.deepEqual(fake.calls, [])
})
