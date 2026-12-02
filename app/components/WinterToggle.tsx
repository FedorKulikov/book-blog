'use client'

import { useEffect, useState } from 'react'
import { Snowflake } from './icons'

// Зимнее оформление включается по сезону (декабрь–январь), но человек
// должен иметь возможность его выключить, не меняя светлую/тёмную тему.
// Выбор хранится отдельным ключом 'winter' = 'on' | 'off'.
export default function WinterToggle({
  className = '',
}: {
  className?: string
}) {
  const [on, setOn] = useState(false)

  useEffect(() => {
    setOn(document.documentElement.classList.contains('winter'))
  }, [])

  function toggle() {
    const next = !on
    setOn(next)
    document.documentElement.classList.toggle('winter', next)
    try {
      localStorage.setItem('winter', next ? 'on' : 'off')
    } catch {
      // приватный режим браузера — выбор просто не сохранится
    }
  }

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={on ? 'Отключить зимнее оформление' : 'Включить зимнее оформление'}
      aria-pressed={on}
      title={on ? 'Зимнее оформление включено' : 'Зимнее оформление выключено'}
      className={`appearance-none bg-transparent border-0 border-none outline-none focus:outline-none focus:ring-0 p-0 flex items-center justify-center h-10 w-10 leading-none rounded-full text-cream hover:text-cream transition-opacity cursor-pointer select-none ${
        on ? 'opacity-90' : 'opacity-40'
      } ${className}`}
    >
      <Snowflake size={18} strokeWidth={1.8} />
    </button>
  )
}