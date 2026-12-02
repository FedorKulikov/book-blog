'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
// Псевдоним AuthUser: имя User уже занято иконкой из ./icons
import type { User as AuthUser } from '@supabase/supabase-js'
import { supabase } from '@/lib/supabase'
import {
  Home,
  BookOpen,
  Feather,
  MessageCircle,
  User,
  Search,
  Mail,
  Shield,
  PenLine,
  LogOut,
  LogIn,
  UserPlus,
  LifeBuoy,
  Menu,
  X as XIcon,
  Library,
  Newspaper,
} from './icons'
import UnreadMessagesBadge from './UnreadMessagesBadge'
import ThemeToggle from './ThemeToggle'
import WinterToggle from './WinterToggle'
import { LogoStar } from './WinterDecor'
import NotificationBell from './NotificationBell'

// Зимнее оформление живёт в классе на <html>, а не в React-состоянии:
// так его видят и серверный скрипт, и обе кнопки одновременно.
const WINTER_EVENT = 'winter-toggle'

function subscribeWinter(onChange: () => void) {
  window.addEventListener(WINTER_EVENT, onChange)
  return () => window.removeEventListener(WINTER_EVENT, onChange)
}

function winterSnapshot() {
  return document.documentElement.classList.contains('winter')
}

// До гидратации значение неизвестно — считаем выключенным.
function winterServerSnapshot() {
  return false
}

type Profile = {
  username: string | null
  role: string | null
}

export default function Sidebar() {
  const [user, setUser] = useState<AuthUser | null>(null)

  // Зимнее оформление: состояние общее для обеих кнопок (шапка и сайдбар),
  // иначе они расходятся. Источник правды — класс на <html>: его ставит
  // инлайн-скрипт в layout.tsx до гидратации, поэтому useSyncExternalStore
  // читает DOM, а не дублирует его в useState (setState в эффекте запрещён
  // правилом проекта).
  const winterOn = useSyncExternalStore(subscribeWinter, winterSnapshot, winterServerSnapshot)

  function toggleWinter() {
    const next = !winterOn

    const el = document.documentElement
    el.classList.toggle('winter', next)

    // Новогодний слой зависит только от календаря и существует лишь
    // вместе с зимним: при включении пересчитываем период, при
    // выключении убираем оба класса.
    if (next) {
      const now = new Date()
      const month = now.getMonth()
      const day = now.getDate()
      const isNewYear = (month === 11 && day >= 15) || (month === 0 && day <= 7)
      el.classList.toggle('newyear', isNewYear)
    } else {
      el.classList.remove('newyear')
    }

    try {
      localStorage.setItem('winter', next ? 'on' : 'off')
    } catch {
      // приватный режим браузера — выбор просто не сохранится
    }

    // Обе кнопки перерисуются от одного события, а не от двух состояний.
    window.dispatchEvent(new Event(WINTER_EVENT))
  }
  const [profile, setProfile] = useState<Profile | null>(null)
  const pathname = usePathname()
  // The menu is open only for the route on which it was opened. A route
  // change therefore closes it without a setState-in-effect render.
  const [openForPath, setOpenForPath] = useState<string | null>(null)
  const open = openForPath === pathname
  const router = useRouter()

  useEffect(() => {
    async function loadUser() {
      const { data: { user } } = await supabase.auth.getUser()
      setUser(user)
      if (user) {
        const { data } = await supabase
          .from('profiles')
          .select('username, role')
          .eq('id', user.id)
          .single()
        setProfile(data)
      }
    }
    loadUser()

    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (_event, session) => {
        setUser(session?.user ?? null)
        if (session?.user) {
          supabase
            .from('profiles')
            .select('username, role')
            .eq('id', session.user.id)
            .single()
            .then(({ data }) => setProfile(data))
        } else {
          setProfile(null)
        }
      }
    )

    return () => subscription.unsubscribe()
  }, [])

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.body.style.overflow = open ? 'hidden' : ''
      return () => {
        document.body.style.overflow = ''
      }
    }
  }, [open])

  async function handleLogout() {
    await supabase.auth.signOut()
    setUser(null)
    setProfile(null)
    setOpenForPath(null)
    router.push('/')
    router.refresh()
  }

  const navItems: {
    href: string
    label: string
    Icon: typeof Home
    badge?: boolean
  }[] = [
    { href: '/', label: 'Главная', Icon: Home },
    { href: '/books', label: 'Книги', Icon: BookOpen },
    // Портал новостей — постоянный пункт: у раздела есть фильтры и пустое
    // состояние, поэтому прятать его «пока пусто» больше не нужно.
    // Ленты внешних источников в главном меню нет: раздел живёт отдельно
    // и открывается со страницы новостей, чтобы меню не засорялось.
    { href: '/news', label: 'Новости', Icon: Newspaper },
    { href: '/creative', label: 'Творчество', Icon: Feather },
    { href: '/discussions', label: 'Обсуждения', Icon: MessageCircle },
    { href: '/messages', label: 'Сообщения', Icon: Mail, badge: true },
    { href: '/support', label: 'Поддержка', Icon: LifeBuoy },
    { href: '/rules', label: 'Правила сообщества', Icon: Shield },
    { href: '/privacy', label: 'Политика конфиденциальности', Icon: Shield },
  ]

  const isStaff = profile?.role === 'admin' || profile?.role === 'moderator'

  return (
    <>
      {/* Верхняя полоса — только на мобильных */}
      <header className="mobile-header bg-emerald-dark text-cream px-4 py-3">
        <button
          onClick={() => setOpenForPath(pathname)}
          className="text-cream"
          aria-label="Открыть меню"
        >
          <Menu size={22} strokeWidth={1.8} />
        </button>
        <Link
          href="/"
          className="font-playfair font-bold flex items-center gap-2"
        >
          <span className="relative inline-flex">
            <Library size={20} strokeWidth={1.8} />
            <LogoStar />
          </span>
          <span>Хлеба и букв</span>
        </Link>
        <div className="flex items-center justify-end gap-3 shrink-0">
          <Link
            href="/search"
            className="inline-flex items-center justify-center text-cream"
            aria-label="Поиск"
          >
            <Search size={20} strokeWidth={1.8} />
          </Link>
          <Link
            href="/messages"
            className="relative inline-flex items-center justify-center text-cream"
            aria-label="Сообщения"
          >
            <Mail size={20} strokeWidth={1.8} />
            <span className="absolute -top-1 -right-1.5">
              <UnreadMessagesBadge />
            </span>
          </Link>
          <NotificationBell />
          <ThemeToggle />
          <WinterToggle on={winterOn} onToggle={toggleWinter} />
        </div>
      </header>

      {/* Затемнение под мобильным меню */}
      {open && (
        <div className="sidebar-backdrop" onClick={() => setOpenForPath(null)} />
      )}

      {/* Сайдбар */}
      <aside
        className={`sidebar bg-emerald-dark text-cream ${
          open ? 'open' : 'closed'
        }`}
      >
        <button
          onClick={() => setOpenForPath(null)}
          className="sidebar-close-btn absolute top-4 right-4 flex items-center justify-center text-cream/70 hover:text-cream transition-colors"
          aria-label="Закрыть меню"
        >
          <XIcon size={20} strokeWidth={1.8} />
        </button>

        {/* Логотип. Колокольчика здесь нет: он уже в верхней мобильной панели,
            дублировать уведомления в сайдбаре не нужно. pr-14 — запас
            под крестик, чтобы заголовок не уезжал под него. */}
        <div className="pl-6 pr-14 py-6 border-b border-cream/10">
          <Link href="/">
            <div className="text-xl font-playfair font-bold flex items-center gap-2">
              <span className="relative inline-flex">
                <Library size={22} strokeWidth={1.6} />
                <LogoStar />
              </span>
              <span>Хлеба и букв</span>
            </div>
            <div className="text-[11px] tracking-[0.2em] uppercase text-cream/45 mt-2">
              Книги · Люди · Идеи
            </div>
          </Link>
        </div>

        {/* Навигация */}
        <nav className="sidebar-nav flex-1 overflow-y-auto py-4">
          {navItems.map(({ href, label, Icon, badge }) => {
            const isActive = pathname === href
            return (
              <Link
                key={href}
                href={href}
                className={`flex items-center gap-3 px-6 py-3 text-sm transition-colors ${
                  isActive
                    ? 'bg-wine text-white font-medium'
                    : 'text-cream/75 hover:text-cream hover:bg-emerald-mid/40'
                }`}
              >
                <Icon size={18} strokeWidth={1.7} />
                <span>{label}</span>
                {badge && <UnreadMessagesBadge className="ml-auto" />}
              </Link>
            )
          })}
        </nav>

        {/* Поиск */}
        <div className="px-5 pb-3">
          <Link
            href="/search"
            className="flex items-center justify-center gap-2 bg-cream/5 hover:bg-cream/10 text-cream/90 rounded py-2.5 text-sm transition-colors border border-cream/10"
          >
            <Search size={16} strokeWidth={1.8} />
            <span>Поиск</span>
          </Link>
        </div>

        {/* Создать пост */}
        <div className="px-5 pb-3">
          <Link
            href="/news/new"
            className="flex items-center justify-center gap-2 bg-wine hover:bg-wine-dark text-white rounded py-2.5 text-sm transition-colors"
          >
            <PenLine size={16} strokeWidth={1.8} />
            <span>Создать пост</span>
          </Link>
        </div>

        {/* Админ-панель */}
        {isStaff && (
          <div className="px-5 pb-3">
            <Link
              href="/admin"
              className="flex items-center justify-center gap-2 bg-brown hover:bg-brown-dark text-cream rounded py-2 text-sm transition-colors"
            >
              <Shield size={16} strokeWidth={1.8} />
              <span>Админ-панель</span>
            </Link>
          </div>
        )}

        {/* Пользователь или вход */}
        <div className="px-5 pb-4 border-t border-cream/10 pt-4">
          {user ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <Link
                  href="/profile"
                  className="flex items-center gap-2 text-sm truncate hover:text-cream-warm transition-colors"
                >
                  <User size={14} strokeWidth={1.8} />
                  <span className="truncate">
                    {profile?.username || user.email}
                  </span>
                </Link>
              </div>
              <Link
                href="/profile/edit"
                className="text-[11px] text-cream/40 hover:text-cream-warm transition-colors pl-5"
              >
                Редактировать профиль
              </Link>
              <button
                onClick={handleLogout}
                className="flex items-center gap-2 text-xs text-cream/50 hover:text-wine text-left transition-colors"
              >
                <LogOut size={13} strokeWidth={1.8} />
                <span>Выйти</span>
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <Link
                href="/login"
                className="flex items-center justify-center gap-2 border border-cream/25 text-cream hover:bg-cream/10 rounded py-2 text-sm transition-colors"
              >
                <LogIn size={15} strokeWidth={1.8} />
                <span>Войти</span>
              </Link>
              <Link
                href="/signup"
                className="flex items-center justify-center gap-2 bg-wine hover:bg-wine-dark text-white rounded py-2 text-sm transition-colors"
              >
                <UserPlus size={15} strokeWidth={1.8} />
                <span>Зарегистрироваться</span>
              </Link>
            </div>
          )}
        </div>

        {/* Цитата */}
        <div className="px-6 pb-6 pt-4 border-t border-cream/10">
          <p className="font-playfair text-xs italic text-cream/40 leading-relaxed">
            «Хорошие книги —<br />
            это часть жизни,<br />
            которая вдохновляет.»
          </p>
          {/* Переключатель темы — по левому краю, под первой буквой цитаты.
              -ml-2.5 компенсирует прозрачные поля кнопки (бокс 40px, иконка 18px),
              иначе солнце визуально съезжало бы вправо на ~11px. */}
          <div className="-ml-2.5 mt-2 flex w-full items-center justify-start">
            <ThemeToggle className="text-cream/50 hover:text-cream" />
            <WinterToggle on={winterOn} onToggle={toggleWinter} className="text-cream/50 hover:text-cream" />
          </div>
        </div>
      </aside>
    </>
  )
}