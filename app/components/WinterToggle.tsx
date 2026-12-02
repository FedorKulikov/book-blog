'use client'

import { Snowflake } from './icons'

// Управляемый переключатель зимнего оформления.
// Состояние живёт в Header, потому что кнопок две — в мобильной шапке
// и в сайдбаре. Собственный useState в каждой копии приводил к тому,
// что после нажатия одной кнопки вторая показывала старое состояние.
// Здесь только показ и вызов обработчика: одна правда — в Header.
export default function WinterToggle({
  on,
  onToggle,
  className = '',
}: {
  on: boolean
  onToggle: () => void
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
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