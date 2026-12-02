'use client'

import { useEffect, useState } from 'react'
import { Sun, Moon, Snowflake } from './icons'

type Theme = 'light' | 'dark' | 'winter'

const OPTIONS: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Светлая тема', icon: Sun },
  { value: 'dark', label: 'Тёмная тема', icon: Moon },
  { value: 'winter', label: 'Зимняя тема', icon: Snowflake },
]

export default function ThemeToggle({
  className = '',
}: {
  className?: string
}) {
  const [theme, setTheme] = useState<Theme>('light')

  // Синхронизируемся с классом на <html>: его мог выставить инлайн-скрипт
  // в layout до гидратации. localStorage в рендере не читаем (рассинхрон).
  useEffect(() => {
    const el = document.documentElement
    setTheme(
      el.classList.contains('winter')
        ? 'winter'
        : el.classList.contains('dark')
          ? 'dark'
          : 'light',
    )
  }, [])

  function apply(next: Theme) {
    setTheme(next)
    const el = document.documentElement
    el.classList.toggle('dark', next === 'dark')
    el.classList.toggle('winter', next === 'winter')
    try {
      localStorage.setItem('theme', next)
    } catch {
      // приватный режим браузера — тема просто не сохранится
    }
  }

  return (
    <div
      className={`flex items-center gap-1 ${className}`}
      role="group"
      aria-label="Тема оформления"
    >
      {OPTIONS.map((option) => {
        const Icon = option.icon
        const active = theme === option.value
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => apply(option.value)}
            aria-label={option.label}
            aria-pressed={active}
            title={option.label}
            // Жёсткий сброс дефолтных стилей браузера: виден только значок.
            // h-9 w-9 — область нажатия, фон прозрачный, у активного режима
            // лёгкая подложка.
            className={`appearance-none border-0 border-none outline-none focus:outline-none focus:ring-0 p-0 flex items-center justify-center h-9 w-9 leading-none rounded-full transition-colors cursor-pointer select-none ${
              active ? 'text-cream bg-cream/10' : 'text-cream/45 hover:text-cream'
            }`}
          >
            <Icon size={17} strokeWidth={1.8} />
          </button>
        )
      })}
    </div>
  )
}