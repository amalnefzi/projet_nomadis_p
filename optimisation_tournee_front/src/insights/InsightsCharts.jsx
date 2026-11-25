import { useId, useRef, useState } from 'react'
import { fmtCompact, fmtPct, fmtTnd, niceTicks } from './insightsFormat'

// Graphiques SVG faits main (pas de librairie) : un seul axe Y, traits fins, grille
// discrete, info-bulle au survol et au clavier.

const PLOT = { left: 46, right: 12, top: 14, bottom: 26 }

// area : remplissage degrade sous la courbe ; les points sont marques quand ils sont peu nombreux.
export function TrendChart({ points, series, formatX, height = 230, ariaLabel, area = false, showLegend = true }) {
  const gradientId = useId()
  const svgRef = useRef(null)
  const [hover, setHover] = useState(null)
  const width = 720
  const plotWidth = width - PLOT.left - PLOT.right
  const plotHeight = height - PLOT.top - PLOT.bottom
  const max = Math.max(1, ...points.flatMap(point => series.map(item => Number(point[item.key]) || 0)))
  const ticks = niceTicks(max)
  const top = ticks[ticks.length - 1]
  const x = index => PLOT.left + (points.length <= 1 ? plotWidth / 2 : (index / (points.length - 1)) * plotWidth)
  const y = value => PLOT.top + plotHeight - (value / top) * plotHeight
  const labelEvery = Math.max(1, Math.ceil(points.length / 8))

  function locate(clientX) {
    const box = svgRef.current?.getBoundingClientRect()
    if (!box || !points.length) return
    const ratio = ((clientX - box.left) / box.width) * width
    const index = Math.round(((ratio - PLOT.left) / plotWidth) * (points.length - 1))
    setHover(Math.min(points.length - 1, Math.max(0, index)))
  }

  if (!points.length) return <div className="ins-empty">Aucune donnée sur la période.</div>

  const active = hover == null ? null : points[hover]
  const markers = points.length <= 16
  const linePoints = item => points.map((point, index) => `${x(index)},${y(Number(point[item.key]) || 0)}`)
  return <div className="ins-chart">
    {showLegend && <div className="ins-legend">{series.map(item => <span key={item.key}><i style={{ background: item.color }} />{item.label}</span>)}</div>}
    <div className="ins-chart-frame">
      <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} tabIndex={0}
        onPointerMove={event => locate(event.clientX)} onPointerLeave={() => setHover(null)}
        onKeyDown={event => {
          if (event.key === 'ArrowRight') setHover(current => Math.min(points.length - 1, (current ?? -1) + 1))
          if (event.key === 'ArrowLeft') setHover(current => Math.max(0, (current ?? points.length) - 1))
        }}
        onBlur={() => setHover(null)}>
        {ticks.map(tick => <g key={tick}>
          <line x1={PLOT.left} x2={width - PLOT.right} y1={y(tick)} y2={y(tick)} className={tick === 0 ? 'ins-axis' : 'ins-gridline'} />
          <text x={PLOT.left - 8} y={y(tick) + 4} textAnchor="end" className="ins-tick">{fmtCompact(tick)}</text>
        </g>)}
        {points.map((point, index) => (index % labelEvery === 0 || index === points.length - 1) &&
          <text key={point.bucket} x={x(index)} y={height - 8} textAnchor="middle" className="ins-tick">{formatX(point.bucket)}</text>)}
        {area && <defs>{series.map((item, index) => <linearGradient key={item.key} id={`${gradientId}-${index}`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={item.color} stopOpacity=".32" /><stop offset="100%" stopColor={item.color} stopOpacity=".02" />
        </linearGradient>)}</defs>}
        {area && points.length > 1 && series.map((item, index) => <path key={'area-' + item.key} fill={`url(#${gradientId}-${index})`} stroke="none"
          d={`M${x(0)},${y(0)} L${linePoints(item).join(' L')} L${x(points.length - 1)},${y(0)} Z`} />)}
        {series.map(item => <polyline key={item.key} fill="none" stroke={item.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"
          points={linePoints(item).join(' ')} />)}
        {markers && series.map(item => points.map((point, index) => <circle key={item.key + point.bucket} cx={x(index)} cy={y(Number(point[item.key]) || 0)} r="3.5" fill={item.color} stroke="#fff" strokeWidth="1.5" />))}
        {active && <g>
          <line x1={x(hover)} x2={x(hover)} y1={PLOT.top} y2={PLOT.top + plotHeight} className="ins-crosshair" />
          {series.map(item => <circle key={item.key} cx={x(hover)} cy={y(Number(active[item.key]) || 0)} r="4.5" fill={item.color} stroke="#fff" strokeWidth="2" />)}
        </g>}
      </svg>
      {active && <div className="ins-tooltip" style={{ left: `${(x(hover) / width) * 100}%` }}>
        <span className="ins-tooltip-title">{formatX(active.bucket, true)}</span>
        {series.map(item => <span key={item.key} className="ins-tooltip-row"><i style={{ background: item.color }} /><strong>{fmtTnd(active[item.key])}</strong><small>{item.label}</small></span>)}
      </div>}
    </div>
  </div>
}

export function ColumnChart({ items, color = '#4c44e6', height = 190, formatValue = fmtTnd, ariaLabel, highlightIndex = null }) {
  const [hover, setHover] = useState(null)
  const width = 640
  const plotWidth = width - PLOT.left - PLOT.right
  const plotHeight = height - PLOT.top - PLOT.bottom
  const max = Math.max(1, ...items.map(item => Number(item.value) || 0))
  const ticks = niceTicks(max, 3)
  const top = ticks[ticks.length - 1]
  const slot = plotWidth / Math.max(1, items.length)
  const barWidth = Math.min(38, slot - 6)
  const y = value => PLOT.top + plotHeight - (value / top) * plotHeight
  const active = hover == null ? null : items[hover]

  return <div className="ins-chart-frame">
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel}>
      {ticks.map(tick => <g key={tick}>
        <line x1={PLOT.left} x2={width - PLOT.right} y1={y(tick)} y2={y(tick)} className={tick === 0 ? 'ins-axis' : 'ins-gridline'} />
        <text x={PLOT.left - 8} y={y(tick) + 4} textAnchor="end" className="ins-tick">{fmtCompact(tick)}</text>
      </g>)}
      {items.map((item, index) => {
        const value = Number(item.value) || 0
        const cx = PLOT.left + slot * index + slot / 2
        const barHeight = Math.max(0, y(0) - y(value))
        const radius = Math.min(4, barHeight / 2, barWidth / 2)
        const left = cx - barWidth / 2
        const topY = y(value)
        const path = barHeight > 0
          ? `M${left},${y(0)} V${topY + radius} Q${left},${topY} ${left + radius},${topY} H${left + barWidth - radius} Q${left + barWidth},${topY} ${left + barWidth},${topY + radius} V${y(0)} Z`
          : ''
        return <g key={item.label} tabIndex={0} role="img" aria-label={`${item.label} : ${formatValue(value)}`}
          onPointerEnter={() => setHover(index)} onPointerLeave={() => setHover(null)} onFocus={() => setHover(index)} onBlur={() => setHover(null)}>
          <rect x={PLOT.left + slot * index} y={PLOT.top} width={slot} height={plotHeight} fill="transparent" />
          {path && <path d={path} fill={color} opacity={highlightIndex == null || highlightIndex === index ? (hover === index ? 0.82 : 1) : 0.45} />}
          <text x={cx} y={height - 8} textAnchor="middle" className="ins-tick">{item.label}</text>
        </g>
      })}
    </svg>
    {active && <div className="ins-tooltip" style={{ left: `${((PLOT.left + slot * hover + slot / 2) / width) * 100}%` }}>
      <span className="ins-tooltip-title">{active.title || active.label}</span>
      <span className="ins-tooltip-row"><strong>{formatValue(active.value)}</strong>{active.note ? <small>{active.note}</small> : null}</span>
    </div>}
  </div>
}

// Barres horizontales : libelle a gauche, valeur a droite (peu d'items, toujours lisibles).
export function BarList({ items, color = '#4c44e6', formatValue = fmtTnd, onSelect }) {
  const max = Math.max(1, ...items.map(item => Number(item.value) || 0))
  if (!items.length) return <div className="ins-empty">Aucune donnée.</div>
  return <ul className="ins-barlist">
    {items.map(item => {
      const content = <>
        <span className="ins-barlist-label" title={item.label}>{item.label}</span>
        <span className="ins-barlist-track"><span style={{ width: (Number(item.value) || 0) > 0 ? `${Math.max(2, ((Number(item.value) || 0) / max) * 100)}%` : 0, background: color }} /></span>
        <span className="ins-barlist-value">{formatValue(item.value)}</span>
      </>
      return <li key={item.key || item.label}>
        {onSelect ? <button type="button" onClick={() => onSelect(item)} title={'Ouvrir la fiche de ' + item.label}>{content}</button> : <div>{content}</div>}
      </li>
    })}
  </ul>
}

// Petite courbe de tendance des cartes chiffres (sans axe : la valeur est affichee a cote).
export function Sparkline({ values, color, ariaLabel }) {
  const gradientId = useId()
  const numbers = values.map(value => Number(value) || 0)
  if (numbers.length < 2) return null
  const width = 160
  const height = 44
  const max = Math.max(...numbers)
  const min = Math.min(...numbers)
  const span = max - min || 1
  const x = index => (index / (numbers.length - 1)) * width
  const y = value => 4 + (height - 8) * (1 - (value - min) / span)
  const line = numbers.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`)
  return <svg className="ins-spark" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={ariaLabel}>
    <defs><linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity=".38" /><stop offset="100%" stopColor={color} stopOpacity="0" /></linearGradient></defs>
    <path d={`M0,${height} L${line.join(' L')} L${width},${height} Z`} fill={`url(#${gradientId})`} />
    <path d={`M${line.join(' L')}`} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
  </svg>
}

// Anneau : parts d'un total, legende avec pourcentage a droite.
export function Donut({ items, centerValue, centerLabel, formatValue = value => String(value), ariaLabel }) {
  const [hover, setHover] = useState(null)
  const total = items.reduce((sum, item) => sum + (Number(item.value) || 0), 0)
  if (!items.length || total <= 0) return <div className="ins-empty">Aucune donnée sur la période.</div>
  const radius = 44
  const circumference = 2 * Math.PI * radius
  let offset = 0
  const active = hover == null ? null : items[hover]
  return <div className="ins-donut">
    <div className="ins-donut-ring">
      <svg viewBox="0 0 120 120" role="img" aria-label={ariaLabel}>
        <circle className="ins-donut-track" cx="60" cy="60" r={radius} fill="none" stroke="#eef0f5" strokeWidth="20" />
        {items.map((item, index) => {
          const length = ((Number(item.value) || 0) / total) * circumference
          const segment = <circle key={item.label} cx="60" cy="60" r={radius} fill="none" stroke={item.color} strokeWidth={hover === index ? 24 : 20}
            strokeDasharray={`${Math.max(0, length - (items.length > 1 ? 1.2 : 0))} ${circumference}`} strokeDashoffset={-offset} transform="rotate(-90 60 60)"
            onPointerEnter={() => setHover(index)} onPointerLeave={() => setHover(null)} />
          offset += length
          return segment
        })}
      </svg>
      <div className="ins-donut-center">
        <strong>{active ? formatValue(active.value) : centerValue}</strong>
        <span>{active ? active.label : centerLabel}</span>
      </div>
    </div>
    <ul className="ins-donut-legend">
      {items.map((item, index) => <li key={item.label} className={hover === index ? 'is-active' : ''} tabIndex={0}
        onPointerEnter={() => setHover(index)} onPointerLeave={() => setHover(null)} onFocus={() => setHover(index)} onBlur={() => setHover(null)}>
        <i style={{ background: item.color }} /><span title={item.label}>{item.label}</span>
        <b>{fmtPct(((Number(item.value) || 0) / total) * 100)}</b>
      </li>)}
    </ul>
  </div>
}

// Jauge demi-cercle de 0 a max % (aiguille bloquee au maximum si le taux le depasse).
export function ArcGauge({ percent, max = 150, color = '#16a34a', ariaLabel }) {
  const cx = 100
  const cy = 96
  const radius = 76
  const ratio = Math.min(1, Math.max(0, (Number(percent) || 0) / max))
  const point = (t, r = radius) => {
    const angle = Math.PI * (1 - t)
    return [cx + r * Math.cos(angle), cy - r * Math.sin(angle)]
  }
  const arc = t => {
    const [startX, startY] = point(0)
    const [endX, endY] = point(t)
    return `M${startX},${startY} A${radius},${radius} 0 0 1 ${endX.toFixed(2)},${endY.toFixed(2)}`
  }
  const [needleX, needleY] = point(ratio, radius - 26)
  return <svg className="ins-arc-gauge" viewBox="0 0 200 112" role="img" aria-label={ariaLabel}>
    <path d={arc(1)} fill="none" stroke="#e3e5ec" strokeWidth="18" strokeLinecap="round" />
    {ratio > 0 && <path className="ins-arc-value" d={arc(ratio)} fill="none" stroke={color} strokeWidth="18" strokeLinecap="round" />}
    <path d={`M${cx},${cy} L${needleX.toFixed(2)},${needleY.toFixed(2)}`} stroke="#1f2937" strokeWidth="3" strokeLinecap="round" />
    <circle cx={cx} cy={cy} r="5" fill="#1f2937" />
  </svg>
}
