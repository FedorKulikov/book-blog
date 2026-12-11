'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'
import type { User } from '@supabase/supabase-js'
import Hero from './components/Hero'
import WinterShelf, { type ShelfBook } from './components/WinterShelf'
import PostCard, { type PostCardData } from './components/PostCard'
import TopAuthors from './components/TopAuthors'
import PopularPosts from './components/PopularPosts'
import ExternalNewsBlock from './components/ExternalNewsBlock'
import TopTags from './components/TopTags'
import EmptyState from './components/EmptyState'
import { PostGridSkeleton } from './components/Skeleton'
import {
  BookOpen,
  Feather,
  MessageCircle,
  Library,
  PenLine,
  Sparkles,
  ChevronRight,
} from './components/icons'

type FeedFilter = 'all' | 'news' | 'creative' | 'discussion'

const FEED_FILTERS: { key: FeedFilter; label: string }[] = [
  { key: 'all', label: 'Все' },
  { key: 'news', label: 'Книги' },
  { key: 'creative', label: 'Творчество' },
  { key: 'discussion', label: 'Обсуждения' },
]

const FEED_HEADINGS: Record<FeedFilter, string> = {
  all: 'Свежие посты',
  news: 'Новые книги',
  creative: 'Новое творчество',
  discussion: 'Новые обсуждения',
}

export default function HomeClient({
  initialPosts,
  shelfBooks,
}: {
  initialPosts: PostCardData[]
  shelfBooks: ShelfBook[]
}) {
  const [posts, setPosts] = useState<PostCardData[]>(initialPosts)
  const [loading, setLoading] = useState(false)
  const [user, setUser] = useState<User | null | undefined>(undefined)
  const [filter, setFilter] = useState<FeedFilter>('all')
  const initialRender = useRef(true)

  // Загружаем пользователя, чтобы решить, показывать ли блок регистрации.
  // Данные постов при этом уже пришли с сервера — SEO видит их без этого эффекта.
  useEffect(() => {
    supabase.auth.getUser().then(({ data: { user } }) => setUser(user))
  }, [])

  // При смене фильтра перезапрашиваем посты на клиенте (как раньше).
  // Пропускаем первый рендер — начальные данные уже отдал сервер.
  useEffect(() => {
    if (initialRender.current) {
      initialRender.current = false
      return
    }

    async function load() {
      setLoading(true)
      let query = supabase
        .from('posts')
        .select('*, profiles!posts_user_id_fkey(username, avatar_url), post_images(url), comments(count), post_tags(tags(name, slug)), books(id, title, author, year)')
        .eq('status', 'approved')

      if (filter !== 'all') {
        query = query.eq('type', filter)
      }

      const { data } = await query
        .order('created_at', { ascending: false })
        .limit(6)

      setPosts(data || [])
      setLoading(false)
    }
    load()
  }, [filter])

  return (
    <main className="p-4 md:p-8 max-w-7xl mx-auto">
      <Hero
        title="Хлеба и букв"
        subtitle="Книги. Люди. Идеи. Творчество."
        image="/hero-home.jpg"
        garland
      />

      <div className="mb-8 flex flex-col gap-3 sm:flex-row">
        <Link
          href={user ? '/news/new' : '/signup'}
          className="inline-flex min-h-11 items-center justify-center rounded-full bg-wine px-6 py-3 text-sm font-medium text-white transition-colors hover:bg-wine-dark focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-wine"
        >
          {user ? 'Опубликовать первый пост' : 'Присоединиться к сообществу'}
        </Link>
        <Link
          href="/books"
          className="inline-flex min-h-11 items-center justify-center rounded-full border border-emerald-dark/20 px-6 py-3 text-sm font-medium text-emerald-dark transition-colors hover:bg-cream-warm/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-dark"
        >
          Сначала посмотреть каталог
        </Link>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-10">
        <Link
          href="/books"
          className="group bg-cream-warm/25 hover:bg-cream-warm/50 border border-emerald-dark/8 hover:border-emerald-dark/20 rounded-2xl p-6 transition-colors"
        >
          <BookOpen
            size={26}
            strokeWidth={1.4}
            className="text-emerald-mid mb-3"
          />
          <h3 className="font-playfair text-lg font-bold text-emerald-dark flex items-center gap-2">
            Книги
            <ChevronRight
              size={16}
              strokeWidth={1.8}
              className="opacity-0 group-hover:opacity-100 -ml-1 group-hover:ml-0 transition-all"
            />
          </h3>
          <p className="text-sm text-brown/65 mt-2 leading-relaxed">
            Все книги сообщества
          </p>
        </Link>

        <Link
          href="/creative"
          className="group bg-cream-warm/25 hover:bg-cream-warm/50 border border-emerald-dark/8 hover:border-emerald-dark/20 rounded-2xl p-6 transition-colors"
        >
          <Feather
            size={26}
            strokeWidth={1.4}
            className="text-emerald-mid mb-3"
          />
          <h3 className="font-playfair text-lg font-bold text-emerald-dark flex items-center gap-2">
            Творчество
            <ChevronRight
              size={16}
              strokeWidth={1.8}
              className="opacity-0 group-hover:opacity-100 -ml-1 group-hover:ml-0 transition-all"
            />
          </h3>
          <p className="text-sm text-brown/65 mt-2 leading-relaxed">
            Рассказы, стихи, эссе
          </p>
        </Link>

        <Link
          href="/discussions"
          className="group bg-cream-warm/25 hover:bg-cream-warm/50 border border-emerald-dark/8 hover:border-emerald-dark/20 rounded-2xl p-6 transition-colors"
        >
          <MessageCircle
            size={26}
            strokeWidth={1.4}
            className="text-emerald-mid mb-3"
          />
          <h3 className="font-playfair text-lg font-bold text-emerald-dark flex items-center gap-2">
            Обсуждения
            <ChevronRight
              size={16}
              strokeWidth={1.8}
              className="opacity-0 group-hover:opacity-100 -ml-1 group-hover:ml-0 transition-all"
            />
          </h3>
          <p className="text-sm text-brown/65 mt-2 leading-relaxed">
            Мнения и диалоги
          </p>
        </Link>
      </div>

      <WinterShelf books={shelfBooks} />

      <section
        aria-labelledby="community-intro-heading"
        className="mb-10 max-w-4xl"
      >
        <h2
          id="community-intro-heading"
          className="font-playfair text-xl font-bold text-emerald-dark md:text-2xl"
        >
          Книжное сообщество для читателей и авторов
        </h2>
        <p className="mt-3 text-sm leading-7 text-brown/75">
          «Хлеба и букв» — место, где можно найти, что почитать, читать отзывы и
          обзоры книг, обсуждать прочитанное и знакомиться с авторами. Здесь также
          можно делиться собственными рассказами, стихами, эссе и заметками о книгах.
        </p>
        <p className="mt-2 text-sm leading-7 text-brown/75">
          Начните с <Link href="/books" className="text-wine underline underline-offset-2">каталога книг</Link>,
          посмотрите <Link href="/posts" className="text-wine underline underline-offset-2">публикации читателей и статьи о книгах</Link>,
          присоединитесь к <Link href="/discussions" className="text-wine underline underline-offset-2">обсуждениям книг</Link>
          {' '}или загляните в раздел <Link href="/creative" className="text-wine underline underline-offset-2">авторского творчества</Link>.
        </p>
      </section>

      {/* Фильтры ленты */}
      <div className="flex flex-wrap gap-2 mb-5">
        {FEED_FILTERS.map(f => (
          <button
            key={f.key}
            type="button"
            onClick={() => setFilter(f.key)}
            className={`px-4 py-1.5 rounded-full text-sm transition-colors ${
              filter === f.key
                ? 'bg-wine text-white'
                : 'bg-cream-warm/40 text-brown-dark hover:bg-cream-warm/70 border border-emerald-dark/10'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="grid w-full min-w-0 grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="w-full min-w-0">
          <div className="flex justify-between items-center mb-5">
            <h2 className="font-playfair text-2xl font-bold text-emerald-dark">
              {FEED_HEADINGS[filter]}
            </h2>
            <Link
              href="/posts"
              className="text-sm text-wine hover:underline flex items-center gap-1"
            >
              Все посты
              <ChevronRight size={14} strokeWidth={2} />
            </Link>
          </div>

          {loading && <PostGridSkeleton count={4} />}

          {!loading && posts.length === 0 && (
            filter === 'all' ? (
              <EmptyState
                icon={<Library size={48} strokeWidth={1.2} />}
                title="Добро пожаловать в Хлеба и букв"
                description="Пока здесь тихо — мы только начинаем. Станьте первым, кто расскажет о книге."
                action={{ label: 'Написать первый пост', href: '/news/new' }}
              />
            ) : (
              <p className="text-sm text-brown/60 py-8 text-center">
                В этом разделе пока нет постов.
              </p>
            )
          )}

          {!loading && posts.length > 0 && (
            <div className="flex w-full min-w-0 flex-col gap-6">
              {posts.map(post => (
                <PostCard key={post.id} post={post} />
              ))}
            </div>
          )}
        </div>

        <aside className="w-full min-w-0 space-y-8 rounded-2xl bg-emerald-deep p-6 text-cream">
          <TopAuthors />
          {/* На мобильных порядок: лента → авторы → теги → CTA.
              Популярные посты дублируют ленту, поэтому только с lg. */}
          <div className="hidden lg:block">
            <PopularPosts />
          </div>
          <ExternalNewsBlock />
          <TopTags mobileLimit={6} />

          <div className="pt-6 border-t border-cream/15">
            <div className="flex items-center gap-2 mb-3">
              <Library size={15} strokeWidth={1.7} className="text-cream-warm" />
              <h3 className="font-playfair text-base font-bold text-cream">
                О проекте
              </h3>
            </div>
            <p className="text-xs text-cream/65 leading-relaxed">
              «Хлеба и букв» — место, где читатели и авторы делятся книжными
              новинками, обсуждают прочитанное и публикуют творчество.
            </p>
          </div>

          {user === null && (
            <div className="pt-6 border-t border-cream/15">
              <div className="flex items-center gap-2 mb-3">
                <Sparkles
                  size={15}
                  strokeWidth={1.7}
                  className="text-cream-warm"
                />
                <h3 className="font-playfair text-base font-bold text-cream">
                  Начните сейчас
                </h3>
              </div>
              <p className="text-xs text-cream/65 mb-4 leading-relaxed">
                Зарегистрируйтесь, чтобы публиковать посты, ставить лайки
                и комментировать.
              </p>
              <Link
                href="/signup"
                className="flex items-center justify-center gap-2 bg-wine hover:bg-wine-dark text-white rounded-full py-2 text-sm transition-colors"
              >
                <PenLine size={14} strokeWidth={1.8} />
                <span>Зарегистрироваться</span>
              </Link>
              <Link
                href="/login"
                className="block text-center text-xs text-cream-warm hover:underline mt-3"
              >
                Уже есть аккаунт? Войти
              </Link>
            </div>
          )}
        </aside>
      </div>
    </main>
  )
}
