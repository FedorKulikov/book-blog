import { createSupabaseServerClient } from '@/lib/supabase/server'
import {
  listSmmOwnerUnknown,
  readSmmUnknownResolutionRequest,
  resolveSmmUnknownPost,
  type SmmUnknownOwnerClient,
  type SmmOwnerClient,
  type SmmUnknownResolution,
} from '@/lib/smm/owner-review'

export const dynamic = 'force-dynamic'

export async function GET(): Promise<Response> {
  try {
    const supabase = await createSupabaseServerClient()
    return await listSmmOwnerUnknown(supabase as unknown as SmmUnknownOwnerClient)
  } catch {
    return Response.json(
      { error: 'smm_review_unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}

export async function POST(request: Request): Promise<Response> {
  let input: SmmUnknownResolution
  try {
    input = await readSmmUnknownResolutionRequest(request)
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
    return await resolveSmmUnknownPost(supabase as unknown as SmmOwnerClient, input)
  } catch {
    return Response.json(
      { error: 'smm_review_unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
