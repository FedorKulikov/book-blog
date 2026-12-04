'use client'

import { useCallback, useEffect, useState } from 'react'

type Platform = 'telegram' | 'vk'

type Draft = {
  id: string
  title: string
  platform: Platform
  scheduledAt: string
  body: string
  hasImage: boolean
  attachmentCount: number
  payloadHash: string
}

type UnknownPost = {
  id: string
  platform: Platform
  scheduledAt: string
  externalId: string | null
  externalUrl: string | null
  updatedAt: string
}

type ResolutionInput = {
  externalId: string
  externalUrl: string
}

type ApiError = { error?: string }

function platformLabel(platform: Platform): string {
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

async function readJson<T>(response: Response): Promise<T & ApiError> {
  try {
    return await response.json() as T & ApiError
  } catch {
    return {} as T & ApiError
  }
}

export default function SmmReviewClient() {
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [unknowns, setUnknowns] = useState<UnknownPost[]>([])
  const [resolutionInputs, setResolutionInputs] = useState<Record<string, ResolutionInput>>({})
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
    const data = await readJson<{ drafts?: Draft[] }>(response)
    if (!response.ok || !Array.isArray(data.drafts)) {
      if (response.status === 503) {
        throw new Error('SMM-хранилище ещё не подключено. Черновики пока недоступны.')
      }
      if (response.status === 403) {
        throw new Error('Просматривать очередь может только владелец сайта.')
      }
      if (response.status === 401) {
        throw new Error('Сессия истекла. Войдите в аккаунт заново.')
      }
      throw new Error('Не удалось загрузить очередь черновиков.')
    }
    return data.drafts
  }, [])

  const fetchUnknowns = useCallback(async (): Promise<UnknownPost[]> => {
    const response = await fetch('/api/smm/unknown', {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
    })
    const data = await readJson<{ unknowns?: UnknownPost[] }>(response)
    if (!response.ok || !Array.isArray(data.unknowns)) {
      if (response.status === 503) {
        throw new Error('Очередь неопределённых публикаций пока недоступна.')
      }
      if (response.status === 403) {
        throw new Error('Просматривать очередь может только владелец сайта.')
      }
      if (response.status === 401) {
        throw new Error('Сессия истекла. Войдите в аккаунт заново.')
      }
      throw new Error('Не удалось загрузить неопределённые публикации.')
    }
    return data.unknowns
  }, [])

  const loadQueue = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const [nextDrafts, nextUnknowns] = await Promise.all([
        fetchDrafts(),
        fetchUnknowns(),
      ])
      setDrafts(nextDrafts)
      setUnknowns(nextUnknowns)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Не удалось загрузить SMM-очередь.')
    } finally {
      setLoading(false)
    }
  }, [fetchDrafts, fetchUnknowns])

  useEffect(() => {
    let active = true
    void Promise.all([fetchDrafts(), fetchUnknowns()])
      .then(([nextDrafts, nextUnknowns]) => {
        if (!active) return
        setDrafts(nextDrafts)
        setUnknowns(nextUnknowns)
      })
      .catch(error => {
        if (active) {
          setLoadError(error instanceof Error ? error.message : 'Не удалось загрузить SMM-очередь.')
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [fetchDrafts, fetchUnknowns])

  async function approve(draft: Draft) {
    const confirmed = window.confirm(
      'Одобрить эту публикацию для ' + platformLabel(draft.platform) +
      ' и передать её в очередь по расписанию?\n\n' +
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
      const data = await readJson<{ approved?: boolean }>(response)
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

  function updateResolutionInput(postId: string, field: keyof ResolutionInput, value: string) {
    setResolutionInputs(current => ({
      ...current,
      [postId]: {
        externalId: current[postId]?.externalId ?? '',
        externalUrl: current[postId]?.externalUrl ?? '',
        [field]: value,
      },
    }))
  }

  async function resolveUnknown(post: UnknownPost, action: 'published' | 'retry' | 'cancel') {
    const fields = resolutionInputs[post.id] ?? {
      externalId: post.externalId ?? '',
      externalUrl: post.externalUrl ?? '',
    }

    let body: Record<string, string | null>
    let confirmation: string
    if (action === 'published') {
      const externalId = fields.externalId.trim()
      if (!externalId) {
        setActionError('Укажите ID публикации, найденной на площадке.')
        return
      }
      body = {
        action,
        postId: post.id,
        externalId,
        externalUrl: fields.externalUrl.trim() || null,
      }
      confirmation = 'Подтверждаете, что нашли именно эту публикацию на ' +
        platformLabel(post.platform) + ' и хотите сохранить её как опубликованную?'
    } else if (action === 'retry') {
      if (post.platform !== 'telegram') {
        setActionError('Автоматический повтор VK отключён: VK-публикатор ещё не реализован.')
        return
      }
      body = { action, postId: post.id }
      confirmation = 'Повторно поставить публикацию в очередь? Продолжайте только после ручной проверки, что исходное сообщение отсутствует в канале. Иначе появится дубль.'
    } else {
      body = { action, postId: post.id }
      confirmation = 'Отменить эту публикацию? Это не удалит сообщение с площадки, если оно уже было отправлено.'
    }

    if (!window.confirm(confirmation)) return

    setBusyId(post.id)
    setActionError(null)
    setNotice(null)
    try {
      const response = await fetch('/api/smm/unknown', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await readJson<{ resolved?: boolean; status?: string }>(response)
      if (!response.ok || data.resolved !== true) {
        if (response.status === 401) throw new Error('Сессия истекла. Войдите в аккаунт заново.')
        if (response.status === 403) throw new Error('Разбирать неопределённые публикации может только владелец сайта.')
        if (response.status === 409) throw new Error('Запись уже изменилась или для неё существует квитанция. Обновите список и проверьте площадку.')
        throw new Error('Не удалось изменить состояние публикации.')
      }

      setUnknowns(current => current.filter(item => item.id !== post.id))
      setNotice(action === 'published'
        ? 'Публикация отмечена как опубликованная; квитанция сохранена.'
        : action === 'retry'
          ? 'Повтор разрешён. Telegram runner сможет забрать запись по расписанию.'
          : 'Публикация отменена.')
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
        <p className="text-sm text-brown/65">
          Черновиков на проверке: {drafts.length} · требуют ручной проверки: {unknowns.length}
        </p>
        <button
          type="button"
          onClick={() => void loadQueue()}
          disabled={loading}
          className="rounded-lg border border-emerald-dark/20 px-4 py-2 text-sm text-emerald-dark transition-colors hover:bg-cream-warm disabled:opacity-50"
        >
          Обновить список
        </button>
      </div>

      {loading && <p role="status" className="py-8 text-sm text-brown/60">Загружаем SMM-очередь…</p>}

      {!loading && loadError && (
        <section className="rounded-xl border border-wine/25 bg-cream-warm p-5" role="alert">
          <h2 className="mb-2 text-lg font-semibold text-wine">Очередь пока недоступна</h2>
          <p className="text-sm text-brown/75">{loadError}</p>
        </section>
      )}

      {!loading && !loadError && (
        <>
          <section aria-labelledby="unknown-heading" className="mb-8">
            <div className="mb-3">
              <h2 id="unknown-heading" className="text-xl font-semibold text-wine">Требуют ручной проверки</h2>
              <p className="mt-1 text-sm text-brown/70">
                Статус «неизвестно» означает, что площадка могла принять сообщение, но подтверждение не сохранилось. Автоматического повтора нет.
              </p>
            </div>

            {unknowns.length === 0 ? (
              <div className="rounded-xl border border-emerald-dark/15 bg-cream-warm p-5 text-sm text-brown/70">
                Неопределённых публикаций нет.
              </div>
            ) : (
              <div className="space-y-4">
                {unknowns.map(post => {
                  const fields = resolutionInputs[post.id] ?? {
                    externalId: post.externalId ?? '',
                    externalUrl: post.externalUrl ?? '',
                  }
                  return (
                    <article key={post.id} className="rounded-xl border border-wine/25 bg-cream-warm p-5 shadow-sm">
                      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                        <span className="rounded-full bg-wine px-3 py-1 font-semibold text-white">{platformLabel(post.platform)}</span>
                        <span className="text-brown/65">Время публикации: {formatDate(post.scheduledAt)}</span>
                        <span className="text-brown/50">Проверено/изменено: {formatDate(post.updatedAt)}</span>
                      </div>
                      <p className="mb-3 text-sm text-brown-dark">
                        ID задания: <code>{post.id}</code>
                      </p>
                      {post.externalUrl && (
                        <p className="mb-3 text-sm">
                          Сохранённая ссылка: <a className="text-emerald-dark underline" href={post.externalUrl} target="_blank" rel="noreferrer">открыть публикацию</a>
                        </p>
                      )}
                      <div className="grid gap-3 md:grid-cols-2">
                        <label className="block text-sm text-brown-dark">
                          ID найденного сообщения
                          <input
                            value={fields.externalId}
                            onChange={event => updateResolutionInput(post.id, 'externalId', event.target.value)}
                            maxLength={256}
                            autoComplete="off"
                            className="mt-1 w-full rounded-lg border border-emerald-dark/20 bg-white px-3 py-2 text-sm"
                            placeholder="Например, 12345"
                          />
                        </label>
                        <label className="block text-sm text-brown-dark">
                          Ссылка на сообщение (необязательно)
                          <input
                            value={fields.externalUrl}
                            onChange={event => updateResolutionInput(post.id, 'externalUrl', event.target.value)}
                            maxLength={2048}
                            autoComplete="off"
                            className="mt-1 w-full rounded-lg border border-emerald-dark/20 bg-white px-3 py-2 text-sm"
                            placeholder="https://t.me/..."
                          />
                        </label>
                      </div>
                      <div className="mt-4 flex flex-wrap gap-2 border-t border-wine/10 pt-4">
                        <button
                          type="button"
                          onClick={() => void resolveUnknown(post, 'published')}
                          disabled={busyId !== null || !fields.externalId.trim()}
                          className="rounded-lg bg-emerald-dark px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-mid disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {busyId === post.id ? 'Сохраняем…' : 'Отметить опубликованной'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void resolveUnknown(post, 'retry')}
                          disabled={busyId !== null || post.platform !== 'telegram'}
                          title={post.platform === 'vk' ? 'VK-публикатор ещё не реализован' : 'Только после ручной проверки отсутствия поста'}
                          className="rounded-lg border border-wine/30 px-4 py-2 text-sm font-semibold text-wine hover:bg-wine/5 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Разрешить повтор
                        </button>
                        <button
                          type="button"
                          onClick={() => void resolveUnknown(post, 'cancel')}
                          disabled={busyId !== null}
                          className="rounded-lg border border-brown/25 px-4 py-2 text-sm text-brown-dark hover:bg-brown/5 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Отменить
                        </button>
                      </div>
                      {post.platform === 'vk' && (
                        <p className="mt-3 text-xs text-brown/60">
                          Для VK доступна ручная фиксация результата или отмена. Автоматическая повторная публикация отключена, пока VK-публикатор не реализован и не проверен.
                        </p>
                      )}
                    </article>
                  )
                })}
              </div>
            )}
          </section>

          <section aria-labelledby="drafts-heading">
            <div className="mb-3">
              <h2 id="drafts-heading" className="text-xl font-semibold text-emerald-dark">Черновики на одобрение</h2>
              <p className="mt-1 text-sm text-brown/70">
                Каждая версия для Telegram и VK одобряется отдельно.
              </p>
            </div>
            {drafts.length === 0 ? (
              <div className="rounded-xl border border-emerald-dark/15 bg-cream-warm p-5 text-sm text-brown/70">
                Новых черновиков нет. Когда SMM-агент подготовит публикации и сохранит их, они появятся здесь перед одобрением.
              </div>
            ) : (
              <div className="space-y-4">
                {drafts.map(draft => (
                  <article key={draft.id} className="rounded-xl border border-emerald-dark/15 bg-cream-warm p-5 shadow-sm">
                    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                      <span className="rounded-full bg-emerald-dark px-3 py-1 font-semibold text-cream">{platformLabel(draft.platform)}</span>
                      <span className="text-brown/65">Планируемое размещение: {formatDate(draft.scheduledAt)}</span>
                    </div>
                    <h3 className="mb-3 text-xl font-semibold text-emerald-dark">{draft.title}</h3>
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
            )}
          </section>
        </>
      )}

      {actionError && <p className="mt-4 text-sm text-wine" role="alert">{actionError}</p>}
      {notice && <p className="mt-4 text-sm text-emerald-mid" role="status">{notice}</p>}
    </main>
  )
}
