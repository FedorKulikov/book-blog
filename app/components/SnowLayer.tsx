// Снег — отдельный фиксированный слой.
// Движение через transform, а не background-position: так браузер
// композитит кадр вместо перерисовки всего фона. На iOS Safari
// background-attachment: fixed к тому же ведёт себя нестабильно.
const LAYERS = [
  { size: 560, dot: 2.4, duration: '28s', opacity: 0.9 },
  { size: 380, dot: 1.8, duration: '19s', opacity: 0.7 },
  { size: 240, dot: 1.2, duration: '13s', opacity: 0.5 },
]

export default function SnowLayer() {
  return (
    <div className="snow" aria-hidden="true">
      {LAYERS.map((layer, index) => (
        <span
          key={layer.size}
          className={`snow__layer${index === 2 ? ' snow__layer--third' : ''}`}
          style={{
            backgroundImage: [
              `radial-gradient(${layer.dot}px ${layer.dot}px at 18% 24%, var(--winter-snow), transparent 62%)`,
              `radial-gradient(${layer.dot}px ${layer.dot}px at 72% 62%, var(--winter-snow), transparent 62%)`,
              `radial-gradient(${layer.dot}px ${layer.dot}px at 44% 10%, var(--winter-snow), transparent 62%)`,
            ].join(', '),
            backgroundSize: `${layer.size}px ${layer.size}px`,
            animationDuration: layer.duration,
            opacity: layer.opacity,
          }}
        />
      ))}
    </div>
  )
}