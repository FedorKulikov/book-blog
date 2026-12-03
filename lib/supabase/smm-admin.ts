import 'server-only'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

let cached: SupabaseClient | null = null

/**
 * Dedicated server-only Supabase client for the SMM draft ingress route.
 * The key is a new-format Secret API Key (sb_secret_...), never a browser key.
 * It authenticates as service_role; database GRANTs and RPC allowlists remain
 * the effective restrictions for this privileged key.
 */
export function getSmmSupabaseClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const secretKey = process.env.SUPABASE_SMM_SECRET_KEY

  if (!url || !secretKey?.startsWith('sb_secret_')) return null
  if (cached) return cached

  cached = createClient(url, secretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  })

  return cached
}
