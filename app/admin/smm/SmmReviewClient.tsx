'use client'

import { useCallback, useEffect, useState } from 'react'

type Draft = {
  id: string
  title: string
  platform: 'telegram' | 'vk'
  scheduledAt: string
  body: string
  hasImage: boolean
  attachmentCount: number
  payloadHash: string
}

type ApiError = { error?: string }

function platformLabel(platform: Draft['platform']): string {
  return platform === 'telegram' ? 'Telegram' : 'VK'
}

function formatDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('ru-RU', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Europe/Moscow',
  }).format(date)
}

export default function SmmReviewClient() {
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const fetchDrafts = useCallback(async (): Promise<Draft[]> => {
    const response = await fetch('/api/smm/review', {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
    })
    const data = await response.json() as { drafts?: Draft[] } & ApiError
    if (!response.ok || !Array.isArray(data.drafts)) {
      if (response.status === 503) {
        throw new Error('SMM-хранилище ещё не подключено. Черновики пока недоступны.')
      }
      if (response.status === 403) {
        throw new Error('Одобрять публикации может только владелец сайта.')
      }
      if (response.status === 401) {
        throw new Error('Сессия истекла. Войдите в аккаунт заново.')
      }
      throw new Error('Не удалось загрузить очередь черновиков.')
    }
    return data.drafts
  }, [])

  const loadDrafts = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      setDrafts(await fetchDrafts())
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Не удалось загрузить очередь.')
    } finally {
      setLoading(false)
    }
  }, [fetchDrafts])

  useEffect(() => {
    let active = true
    void fetchDrafts()
      .then(data => {
        if (active) setDrafts(data)
      })
      .catch(error => {
        if (active) setLoadError(error instanceof Error ? error.message : 'Не удалось загрузить очередь.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [fetchDrafts])

  async function approve(draft: Draft) {
    const confirmed = window.confirm(
      'Одобрить эту публикацию для ' + platformLabel(draft.platform) +
      ' и передать её в очередь по расписанию?\\n\\n' +
      'После одобрения изменение текста потребует нового черновика и повторного одобрения.',
    )
    if (!confirmed) return

    setBusyId(draft.id)
    setActionError(null)
    setNotice(null)
    try {
      const response = await fetch('/api/smm/approve', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ postId: draft.id }),
      })
      const data = await response.json() as ApiError & { approved?: boolean }
      if (!response.ok || data.approved !== true) {
        if (response.status === 403) throw new Error('Недостаточно прав для одобрения.')
        if (response.status === 409) throw new Error('Черновик уже изменён или больше не доступен для одобрения. Обновите список.')
        throw new Error('Не удалось одобрить публикацию.')
      }
      setDrafts(current => current.filter(item => item.id !== draft.id))
      setNotice('Публикация одобрена. Runner сможет разместить её только в указанное время.')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Не удалось выполнить действие.')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <main className="mx-auto max-w-5xl p-4 md:p-8">
      <header className="mb-6">
        <p className="mb-2 text-xs uppercase tracking-[0.18em] text-brown/60">Хлеба и букв · владелец</p>
        <h1 className="mb-2 text-2xl font-bold text-emerald-dark md:text-3xl">Проверка SMM-публикаций</h1>
        <p className="max-w-3xl text-sm text-brown/70">
          Здесь каждая публикация одобряется отдельно для своей площадки. Одобрение одной версии для Telegram не одобряет версию для VK.
        </p>
      </header>

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-brown/65">Черновиков на проверке: {drafts.length}</p>
        <button
          type="button"
          onClick={() => void loadDrafts()}
          disabled={loading}
          className="rounded-lg border border-emerald-dark/20 px-4 py-2 text-sm text-emerald-dark transition-colors hover:bg-cream-warm disabled:opacity-50"
        >
          Обновить список
        </button>
      </div>

      {loading && <p role="status" className="py-8 text-sm text-brown/60">Загружаем черновики…</p>}

      {!loading && loadError && (
        <section className="rounded-xl border border-wine/25 bg-cream-warm p-5" role="alert">
          <h2 className="mb-2 text-lg font-semibold text-wine">Очередь пока недоступна</h2>
          <p className="text-sm text-brown/75">{loadError}</p>
        </section>
      )}

      {!loading && !loadError && drafts.length === 0 && (
        <section className="rounded-xl border border-emerald-dark/15 bg-cream-warm p-6">
          <h2 className="mb-2 text-lg font-semibold text-emerald-dark">Новых черновиков нет</h2>
          <p className="text-sm text-brown/70">Когда SMM-агент подготовит публикации и сохранит их, они появятся здесь перед одобрением.</p>
        </section>
      )}

      {actionError && <p className="mb-4 text-sm text-wine" role="alert">{actionError}</p>}
      {notice && <p className="mb-4 text-sm text-emerald-mid" role="status">{notice}</p>}

      <div className="space-y-4">
        {drafts.map(draft => (
          <article key={draft.id} className="rounded-xl border border-emerald-dark/15 bg-cream-warm p-5 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded-full bg-emerald-dark px-3 py-1 font-semibold text-cream">{platformLabel(draft.platform)}</span>
              <span className="text-brown/65">Планируемое размещение: {formatDate(draft.scheduledAt)}</span>
            </div>
            <h2 className="mb-3 text-xl font-semibold text-emerald-dark">{draft.title}</h2>
            <p className="whitespace-pre-wrap break-words text-sm leading-7 text-brown-dark">{draft.body}</p>
            {(draft.hasImage || draft.attachmentCount > 0) && (
              <p className="mt-3 text-xs text-brown/60">
                Вложения: {draft.hasImage ? 'изображение' : ''}{draft.hasImage && draft.attachmentCount > 0 ? ', ' : ''}{draft.attachmentCount > 0 ? draft.attachmentCount + ' файл(ов)' : ''}
              </p>
            )}
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-emerald-dark/10 pt-4">
              <span className="text-xs text-brown/50">Хеш версии: {draft.payloadHash.slice(0, 12)}…</span>
              <button
                type="button"
                onClick={() => void approve(draft)}
                disabled={busyId !== null}
                className="rounded-lg bg-wine px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-wine-dark disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busyId === draft.id ? 'Одобряем…' : 'Одобрить эту публикацию'}
              </button>
            </div>
          </article>
        ))}
      </div>
    </main>
  )
}
