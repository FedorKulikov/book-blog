// Гирлянда над Hero главной страницы: тонкая нить с тёплыми огоньками.
// Разметка есть всегда, видимость решает CSS (.newyear на <html>),
// поэтому нет рассинхрона при гидратации и лишних перерисовок.
import { PineSprig } from './WinterDecor'

const BULBS = 15

const BULB_STYLES = [
  { glow: 'url(#garland-warm)', core: '#FFF8E6' },
  { glow: 'url(#garland-warm)', core: '#FFF8E6' },
  { glow: 'url(#garland-gold)', core: '#F6D48E' },
  { glow: 'url(#garland-ice)', core: '#CFEAF5' },
]

export default function NewYearGarland() {
  // Точки на квадратичной кривой: естественное провисание нити.
  const bulbs = Array.from({ length: BULBS }, (_, index) => {
    const t = (index + 0.8) / (BULBS + 0.6)
    const x = 2 * (1 - t) * t * 500 + t * t * 1000
    const y = (1 - t) * (1 - t) * 6 + 2 * (1 - t) * t * 54 + t * t * 6
    const style = BULB_STYLES[index % BULB_STYLES.length]
    return { x, y, style, delay: (index % 5) * 0.7 }
  })

  return (
    <div className="garland-overlay" aria-hidden="true">
      <svg viewBox="0 0 1000 64" preserveAspectRatio="none" className="h-full w-full">
        <defs>
          <radialGradient id="garland-warm">
            <stop offset="0" stopColor="#FFF3D0" stopOpacity="0.9" />
            <stop offset="1" stopColor="#FFF3D0" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="garland-gold">
            <stop offset="0" stopColor="#F2C879" stopOpacity="0.85" />
            <stop offset="1" stopColor="#F2C879" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="garland-ice">
            <stop offset="0" stopColor="#A9D8EA" stopOpacity="0.8" />
            <stop offset="1" stopColor="#A9D8EA" stopOpacity="0" />
          </radialGradient>
        </defs>
        <path className="garland-wire" d="M0,6 Q500,54 1000,6" />
        {bulbs.map((bulb, index) => (
          <g
            key={index}
            className={index % 2 === 1 ? 'garland-bulb garland-bulb--compact' : 'garland-bulb'}
            style={{ animationDelay: `${bulb.delay}s` }}
          >
            <circle cx={bulb.x} cy={bulb.y} r="12" fill={bulb.style.glow} />
            <circle cx={bulb.x} cy={bulb.y} r="2.6" fill={bulb.style.core} />
          </g>
        ))}
      </svg>
      <PineSprig className="garland-sprig" />
    </div>
  )
}