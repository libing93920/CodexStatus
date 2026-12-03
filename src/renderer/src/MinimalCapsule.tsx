import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { RateLimitWindowSnapshot, ThemeId } from '../../shared/capsule'
import {
  clampProgressPercent,
  resolveMinimalMetricColor,
  WEEKLY_QUOTA_MINUTES
} from './minimal-quota'

const QUOTA_STROKE_WIDTH = 3.75
const WEEKLY_STROKE_WIDTH = 4.75
const INACTIVE_STROKE_WIDTH = 2
const MINIMAL_RING_GAP = 2.75
const MINIMAL_RING_EDGE_INSET = 0.5
const MINIMAL_RING_CLEAR_RADIUS = 13
// 字号沿用原来的测量半径，调节环宽和间隙时不改变文字大小。
const MINIMAL_RING_TEXT_RADIUS = 15.8
const MINIMAL_TEXT_PADDING = 0.9
const MINIMAL_QUOTA_FONT_SCALE = 1.05
const MINIMAL_QUOTA_MIN_FONT_SIZE = 10.5
const MINIMAL_QUOTA_MAX_FONT_SIZE = 14.7

export interface MinimalCapsuleProps {
  theme: ThemeId
  valueText: string
  valueColor: string | undefined
  valueFontSize: number
  quotaWindows: readonly Pick<
    RateLimitWindowSnapshot,
    'id' | 'windowMinutes' | 'remainingPercent'
  >[]
  size: number
  weeklyOnly: boolean
  isApiMode: boolean
}

function resolveMeasuredFontSize(
  element: HTMLElement,
  baseFontSize: number,
  isApiMode: boolean
): number {
  // getBoundingClientRect 会受极简球入场 scale(.5) 影响,必须读取布局尺寸;
  // 否则首帧会把文字误判为更窄,动画结束后又放大到环边缘。
  const width = element.offsetWidth
  const height = element.offsetHeight
  if (width <= 0 || height <= 0) {
    return baseFontSize
  }
  const renderedFontSize = Number.parseFloat(getComputedStyle(element).fontSize)
  if (!Number.isFinite(renderedFontSize) || renderedFontSize <= 0) {
    return baseFontSize
  }

  const safeRadius = isApiMode ? 18.5 : MINIMAL_RING_TEXT_RADIUS
  const safeWidth =
    2 * Math.sqrt(Math.max(0, safeRadius ** 2 - (height / 2) ** 2)) * MINIMAL_TEXT_PADDING
  const safeHeight = safeRadius * 2 * MINIMAL_TEXT_PADDING
  const widthPerFontSize = width / renderedFontSize
  const heightPerFontSize = height / renderedFontSize
  const fittedFontSize = Math.min(
    baseFontSize,
    safeWidth / widthPerFontSize,
    safeHeight / heightPerFontSize
  )
  const adjustedFontSize = isApiMode
    ? fittedFontSize
    : Math.min(
        MINIMAL_QUOTA_MAX_FONT_SIZE,
        Math.max(MINIMAL_QUOTA_MIN_FONT_SIZE, fittedFontSize * MINIMAL_QUOTA_FONT_SCALE)
      )
  return Math.max(10, Math.floor(adjustedFontSize * 10) / 10)
}

function MinimalQuotaRings({
  quotaWindows,
  size,
  theme,
  weeklyOnly
}: Pick<MinimalCapsuleProps, 'quotaWindows' | 'size' | 'theme' | 'weeklyOnly'>): JSX.Element {
  const windows: MinimalCapsuleProps['quotaWindows'] = quotaWindows.length
    ? quotaWindows
    : [{ id: 'empty' }]
  const center = size / 2
  const widths = windows.map((window) =>
    window.windowMinutes === WEEKLY_QUOTA_MINUTES ? WEEKLY_STROKE_WIDTH : QUOTA_STROKE_WIDTH
  )
  // 预留 5h 的位置，周环在短周期额度消失或恢复时仍落在同一条轨道上。
  if (weeklyOnly) widths.unshift(QUOTA_STROKE_WIDTH)
  const bandWidth = widths.reduce(
    (sum, width) => sum + width,
    (widths.length - 1) * MINIMAL_RING_GAP
  )
  const outerLimit = center - MINIMAL_RING_EDGE_INSET
  // 达到窗口尺寸上限时，环宽和净间隙一起等比收缩，中央仍留给数字。
  const availableWidth = Math.max(widths[0], outerLimit - MINIMAL_RING_CLEAR_RADIUS)
  const scale = Math.min(1, availableWidth / bandWidth)
  let innerEdge = outerLimit - bandWidth * scale
  const rings: { width: number; radius: number }[] = []
  for (const nominalWidth of widths) {
    const width = nominalWidth * scale
    rings.push({ width, radius: innerEdge + width / 2 })
    innerEdge += width + MINIMAL_RING_GAP * scale
  }
  return (
    <svg
      className="capsule__minimal-ring"
      viewBox={`0 0 ${size} ${size}`}
      width={size}
      height={size}
      aria-hidden="true"
    >
      <g transform={`translate(${center} ${center}) rotate(-90)`} fill="none">
        {weeklyOnly && (
          <circle
            className="capsule__minimal-ring-inactive"
            r={rings[0].radius}
            stroke="rgba(128, 128, 128, 0.4)"
            strokeWidth={INACTIVE_STROKE_WIDTH * scale}
          />
        )}
        {windows.map((window, index) => {
          const progress = clampProgressPercent(window.remainingPercent) ?? 0
          const { radius, width } = rings[weeklyOnly ? index + 1 : index]
          return (
            <g key={window.id} strokeWidth={width}>
              <circle
                className="capsule__minimal-ring-track"
                r={radius}
                stroke="var(--capsule-minimal-track)"
              />
              <circle
                className="capsule__minimal-ring-progress"
                r={radius}
                stroke={resolveMinimalMetricColor(window.remainingPercent, theme)}
                strokeLinecap={windows.length > 1 && progress > 0 ? 'round' : 'butt'}
                pathLength={100}
                strokeDasharray={100}
                strokeDashoffset={100 - progress}
              />
            </g>
          )
        })}
      </g>
    </svg>
  )
}

export function MinimalCapsule({
  theme,
  valueText,
  valueColor,
  valueFontSize,
  quotaWindows,
  size,
  weeklyOnly,
  isApiMode
}: MinimalCapsuleProps): JSX.Element {
  const valueRef = useRef<HTMLSpanElement | null>(null)
  const [measuredFontSize, setMeasuredFontSize] = useState(valueFontSize)

  useLayoutEffect(() => {
    let disposed = false
    const measure = (): void => {
      if (disposed || !valueRef.current) return
      const nextFontSize = resolveMeasuredFontSize(valueRef.current, valueFontSize, isApiMode)
      setMeasuredFontSize((current) => (current === nextFontSize ? current : nextFontSize))
    }

    const fontsReady = document.fonts?.ready
    if (fontsReady) {
      void fontsReady.then(measure)
    } else {
      measure()
    }

    return () => {
      disposed = true
    }
  }, [isApiMode, theme, valueFontSize, valueText])

  // 100 是唯一的三位额度数值，略收字宽给内环留白。
  const compactNumber = !isApiMode && (quotaWindows.length > 1 || weeklyOnly) && valueText === '100'
  return (
    <div className="capsule__minimal" aria-hidden="true" style={{ color: valueColor }}>
      <span className="capsule__minimal-deco" />
      {!isApiMode ? (
        <MinimalQuotaRings
          quotaWindows={quotaWindows}
          size={size}
          theme={theme}
          weeklyOnly={weeklyOnly}
        />
      ) : null}
      <span
        ref={valueRef}
        className="capsule__minimal-value"
        style={{
          fontSize: `${measuredFontSize}px`,
          transform: compactNumber ? 'scaleX(0.92)' : undefined
        }}
      >
        {valueText}
      </span>
    </div>
  )
}
