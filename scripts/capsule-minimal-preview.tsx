import { createRoot } from 'react-dom/client'
import type { JSX } from 'react'
import '../src/renderer/src/assets/main.css'
import '../src/renderer/src/assets/themes.css'
import './capsule-minimal-preview.css'
import {
  CAPSULE_MINIMAL_WINDOW_SIZE,
  THEME_IDS,
  getMinimalQuotaLayout,
  type ThemeId
} from '../src/shared/capsule'
import { MinimalCapsule } from '../src/renderer/src/MinimalCapsule'
import { fitFontSize, formatCompactTokensDisplay } from '../src/renderer/src/formatters'
import {
  FIVE_HOUR_QUOTA_MINUTES,
  WEEKLY_QUOTA_MINUTES,
  resolveMinimalMetricColor
} from '../src/renderer/src/minimal-quota'

interface PreviewCase {
  theme: ThemeId
  state: string
  remaining: number[]
  periods?: number[]
  tokens?: number
}

const previewCases: PreviewCase[] = [
  { theme: 'midnight', state: 'weekly-99', remaining: [99], periods: [WEEKLY_QUOTA_MINUTES] },
  { theme: 'midnight', state: 'weekly-100', remaining: [100], periods: [WEEKLY_QUOTA_MINUTES] },
  { theme: 'midnight', state: 'short-exhausted', remaining: [0, 99] },
  { theme: 'midnight', state: 'double-short-low', remaining: [18, 86] },
  { theme: 'midnight', state: 'double-72-25', remaining: [72, 25] },
  { theme: 'poster', state: 'double-edge', remaining: [100, 0] },
  { theme: 'cyber', state: 'triple', remaining: [80, 50, 10] },
  { theme: 'midnight', state: 'single-25', remaining: [25] },
  { theme: 'midnight', state: 'double-full', remaining: [100, 100] },
  { theme: 'inksong', state: 'double-full', remaining: [100, 100] },
  ...THEME_IDS.flatMap((theme) => [
    { theme, state: '100', remaining: [100] },
    { theme, state: '0', remaining: [0] }
  ]),
  { theme: 'midnight', state: '72', remaining: [72] },
  { theme: 'poster', state: 'weekly-5', remaining: [5], periods: [WEEKLY_QUOTA_MINUTES] },
  { theme: 'memphis', state: '50', remaining: [50] },
  { theme: 'inksong', state: 'empty', remaining: [] },
  {
    theme: 'midnight',
    state: 'four-windows',
    remaining: [90, 60, 44, 33],
    periods: [300, 10080, 20160, 43200]
  },
  { theme: 'cyber', state: 'api-10k', remaining: [], tokens: 120000 },
  { theme: 'cyber', state: 'api-100m', remaining: [], tokens: 123456789 }
]

function PreviewSample({
  theme,
  state,
  remaining,
  tokens,
  periods = [FIVE_HOUR_QUOTA_MINUTES, WEEKLY_QUOTA_MINUTES, 30 * 24 * 60]
}: PreviewCase): JSX.Element {
  const isApiMode = tokens !== undefined
  const lowest = remaining.length ? Math.min(...remaining) : undefined
  const valueText = isApiMode ? formatCompactTokensDisplay(tokens, 'zh-CN') : String(lowest ?? '--')
  const base = CAPSULE_MINIMAL_WINDOW_SIZE.width
  const fontSize = fitFontSize(valueText, Math.round(base * 0.36), base - 8)
  const quotaWindows = remaining.map((remainingPercent, index) => ({
    id: String(index),
    windowMinutes: periods[index],
    remainingPercent
  }))
  const { size, weeklyOnly } = getMinimalQuotaLayout(base, quotaWindows)
  const label = weeklyOnly
    ? `仅周额度 ${remaining[0]}%`
    : remaining.length === 2
      ? `5h ${remaining[0]}% · 周 ${remaining[1]}%`
      : `${theme} · ${state}`
  return (
    <div
      className="minimal-preview__sample"
      data-api={isApiMode}
      data-progress={remaining.join(',')}
      data-periods={quotaWindows.map((window) => window.windowMinutes).join(',')}
      data-size={size}
      data-state={state}
      data-theme={theme}
      id={`sample-${theme}-${state}`}
    >
      <section
        className={`capsule capsule--capsule capsule--minimal${remaining.length <= 1 && !weeklyOnly ? ' has-update' : ''}`}
        role="button"
        style={{ width: size, height: size }}
      >
        <MinimalCapsule
          theme={theme}
          valueText={valueText}
          valueColor={isApiMode ? undefined : resolveMinimalMetricColor(lowest, theme)}
          valueFontSize={theme === 'memphis' && !isApiMode ? Math.min(fontSize, 12) : fontSize}
          quotaWindows={quotaWindows}
          weeklyOnly={weeklyOnly}
          size={size}
          isApiMode={isApiMode}
        />
      </section>
      <span className="minimal-preview__label">{label}</span>
    </div>
  )
}

export function Preview(): JSX.Element {
  return (
    <main className="minimal-preview">
      {previewCases.map((sample) => (
        <PreviewSample key={`${sample.theme}-${sample.state}`} {...sample} />
      ))}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Preview />)
