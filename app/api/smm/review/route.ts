import { createSupabaseServerClient } from '@/lib/supabase/server'
import { listSmmOwnerDrafts, type SmmOwnerClient } from '@/lib/smm/owner-review'

export const dynamic = 'force-dynamic'

export async function GET(): Promise<Response> {
  try {
    const supabase = await createSupabaseServerClient()
    return await listSmmOwnerDrafts(supabase as unknown as SmmOwnerClient)
  } catch {
    return Response.json(
      { error: 'smm_review_unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
