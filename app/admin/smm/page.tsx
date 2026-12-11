import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { createSupabaseServerClient } from '@/lib/supabase/server'
import SmmReviewClient from './SmmReviewClient'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'SMM — проверка публикаций',
  robots: { index: false, follow: false },
}

export default async function SmmReviewPage() {
  const supabase = await createSupabaseServerClient()
  const { data, error } = await supabase.auth.getUser()

  if (error) redirect('/login')
  if (!data.user) redirect('/login')

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', data.user.id)
    .maybeSingle()

  if (profileError || profile?.role !== 'admin') redirect('/admin')

  return <SmmReviewClient />
}
