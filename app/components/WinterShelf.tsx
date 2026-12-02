import Link from 'next/link'
import StorageImage from './StorageImage'
import { PineSprig, SnowStar } from './WinterDecor'

export type ShelfBook = {
  id: string
  title: string | null
  author: string | null
  cover_url: string | null
}

// Сезонная витрина: четыре реальные книги из каталога.
// Данные приходят с сервера одним запросом через существующий RPC
// get_books_page — того же, что использует страница /books.
// Здесь никаких запросов: только показ.
export default function WinterShelf({ books }: { books: ShelfBook[] }) {
  const visible = books.filter((book) => Boolean(book.cover_url)).slice(0, 4)

  // Нет книг с обложками — нет и блока: пустая декорация не нужна.
  if (visible.length === 0) return null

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
        {visible.map((book) => (
          <li key={book.id}>
            <Link href={`/book/${book.id}`} className="group block">
              <div className="aspect-[2/3] overflow-hidden rounded-lg border border-emerald-dark/8 bg-cream-warm/30">
                <StorageImage
                  src={book.cover_url ?? ''}
                  alt={'Обложка книги: ' + (book.title ?? 'без названия')}
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  fallback={
                    <div className="flex h-full w-full items-center justify-center bg-emerald-mid/10">
                      <span className="font-playfair text-3xl font-semibold text-emerald-mid/65">
                        {(book.title ?? '?').trim().charAt(0).toUpperCase()}
                      </span>
                    </div>
                  }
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