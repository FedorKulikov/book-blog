import { createSupabaseServerClient } from '@/lib/supabase/server'
import {
  approveSmmOwnerDraft,
  readSmmApprovalRequest,
  type SmmOwnerClient,
} from '@/lib/smm/owner-review'

export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  let postId: unknown
  try {
    postId = await readSmmApprovalRequest(request)
  } catch (error) {
    const status = error instanceof RangeError ? 413 : 400
    const code = error instanceof RangeError
      ? 'body_too_large'
      : error instanceof SyntaxError
        ? 'invalid_json'
        : error instanceof TypeError
          ? error.message
          : 'invalid_request'
    return Response.json(
      { error: code },
      { status, headers: { 'Cache-Control': 'no-store' } },
    )
  }

  try {
    const supabase = await createSupabaseServerClient()
    return await approveSmmOwnerDraft(supabase as unknown as SmmOwnerClient, postId)
  } catch {
    return Response.json(
      { error: 'smm_review_unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
