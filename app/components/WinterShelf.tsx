'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'
import { PineSprig, SnowStar } from './WinterDecor'

type ShelfBook = {
  id: string
  title: string | null
  author: string | null
  cover_url: string | null
}

// Сезонная витрина: четыре реальные книги из каталога.
// Один запрос через существующий RPC get_books_page — тот же,
// что использует страница /books. Никаких новых таблиц и запросов
// на каждую карточку.
export default function WinterShelf() {
  const [books, setBooks] = useState<ShelfBook[]>([])

  useEffect(() => {
    let alive = true

    async function load() {
      const { data } = await supabase.rpc('get_books_page', {
        p_cursor_created_at: null,
        p_cursor_id: null,
        p_page_size: 8,
      })

      if (!alive) return
      const rows = (data ?? []) as ShelfBook[]
      // Книги без обложки в витрину не берём: она держится на корешках.
      setBooks(rows.filter((book) => Boolean(book.cover_url)).slice(0, 4))
    }

    load()
    return () => {
      alive = false
    }
  }, [])

  // Нет книг с обложками — нет и блока: пустая декорация не нужна.
  if (books.length === 0) return null

  return (
    <section
      aria-labelledby="winter-shelf-heading"
      className="winter-shelf relative mb-10 overflow-hidden rounded-2xl border p-5 md:p-6"
    >
      <SnowStar className="winter-decor pointer-events-none absolute right-4 top-4 h-5 w-5 text-emerald-light/40" />
      <SnowStar className="winter-decor pointer-events-none absolute bottom-3 right-10 h-3 w-3 text-emerald-light/30" />
      <div className="flex items-start gap-3">
        <PineSprig className="hidden h-9 w-9 shrink-0 text-emerald-mid sm:block" />
        <div>
          <h2
            id="winter-shelf-heading"
            className="font-playfair text-xl font-bold text-emerald-dark md:text-2xl"
          >
            Книги для долгих зимних вечеров
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-brown/70">
            Подберите историю для уютного вечера, откройте знакомую книгу заново
            или найдите что-нибудь новое для чтения.
          </p>
        </div>
      </div>

      <ul className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {books.map((book) => (
          <li key={book.id}>
            <Link href={`/book/${book.id}`} className="group block">
              <div className="overflow-hidden rounded-lg border border-emerald-dark/8 bg-cream-warm/30">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={book.cover_url ?? ''}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="h-36 w-full object-cover transition-transform duration-300 group-hover:scale-[1.03] sm:h-40"
                />
              </div>
              <p className="mt-2 line-clamp-2 text-sm font-medium leading-snug text-emerald-dark">
                {book.title ?? 'Без названия'}
              </p>
              <p className="mt-0.5 line-clamp-1 text-xs text-brown/60">
                {book.author ?? ''}
              </p>
            </Link>
          </li>
        ))}
      </ul>

      <div className="mt-4">
        <Link
          href="/books"
          className="text-sm text-wine underline underline-offset-2 transition-colors hover:text-wine-dark"
        >
          Смотреть весь каталог
        </Link>
      </div>
    </section>
  )
}