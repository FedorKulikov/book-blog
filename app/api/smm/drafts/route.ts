import { createSmmDraftPostHandler } from '@/lib/smm/draft-ingress'
import { getSmmSupabaseClient } from '@/lib/supabase/smm-admin'
import type { SmmRpcClient } from '@/lib/smm/draft-ingress'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const handlePost = createSmmDraftPostHandler({
  config: {
    draftToken: process.env.SMM_DRAFT_TOKEN,
    supabaseUrl: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL,
    secretKey: process.env.SUPABASE_SMM_SECRET_KEY,
    telegramChatId: process.env.SMM_TELEGRAM_CHAT_ID,
    vkGroupId: process.env.SMM_VK_GROUP_ID,
  },
  getClient: () => getSmmSupabaseClient() as unknown as SmmRpcClient | null,
})

export async function POST(request: Request): Promise<Response> {
  return handlePost(request)
}
