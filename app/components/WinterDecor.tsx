// Небольшие зимние детали: еловая ветка и звёздочка у логотипа.
// Чистая SVG-графика — без изображений, ассетов и внешних библиотек.
export function PineSprig({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className={className} fill="none">
      <path
        d="M32 60 L32 16"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        opacity="0.5"
      />
      {[0, 1, 2, 3, 4].map((i) => (
        <g key={i} opacity={0.9 - i * 0.12}>
          <path
            d={`M32 ${47 - i * 7} L${21 - i} ${39 - i * 7}`}
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
          <path
            d={`M32 ${47 - i * 7} L${43 + i} ${39 - i * 7}`}
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </g>
      ))}
      <circle cx="26" cy="19" r="1.5" fill="#E8F4FA" opacity="0.9" />
      <circle cx="39" cy="25" r="1.1" fill="#E8F4FA" opacity="0.8" />
      <circle cx="22" cy="32" r="0.9" fill="#E8F4FA" opacity="0.7" />
    </svg>
  )
}

export function SnowStar({ className = '' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
    >
      <path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3L5.3 18.7" opacity="0.75" />
    </svg>
  )
}

// Звёздочка рядом с логотипом. Абсолютная позиция — чтобы не сдвигать
// ни логотип, ни соседние элементы навигации.
export function LogoStar() {
  return (
    <span aria-hidden="true" className="logo-star">
      ✦
    </span>
  )
}