import { createSmmMediaUploadHandler } from '@/lib/smm/media-upload'
import { getSmmSupabaseClient } from '@/lib/supabase/smm-admin'
import type { SmmMediaClient } from '@/lib/smm/media-upload'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const handlePost = createSmmMediaUploadHandler({
  config: {
    draftToken: process.env.SMM_DRAFT_TOKEN,
    supabaseUrl: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL,
    secretKey: process.env.SUPABASE_SMM_SECRET_KEY,
  },
  getClient: () => getSmmSupabaseClient() as unknown as SmmMediaClient | null,
})

export async function POST(request: Request): Promise<Response> {
  return handlePost(request)
}
