import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { RateLimitWindowSnapshot, ThemeId } from '../../shared/capsule'
import {
  clampProgressPercent,
  resolveMinimalMetricColor,
  WEEKLY_QUOTA_MINUTES
} from './minimal-quota'

const MINIMAL_RING_RADIUS = 18
const QUOTA_STROKE_WIDTH = 2.2
const WEEKLY_STROKE_WIDTH = 3.4
const OUTER_RING_INSET = 2.5
const MINIMAL_RING_INNER_RADIUS = MINIMAL_RING_RADIUS - QUOTA_STROKE_WIDTH / 2
const MINIMAL_RING_TEXT_RADIUS = MINIMAL_RING_INNER_RADIUS - 1.1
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
  theme
}: Pick<MinimalCapsuleProps, 'quotaWindows' | 'size' | 'theme'>): JSX.Element {
  const windows: MinimalCapsuleProps['quotaWindows'] = quotaWindows.length
    ? quotaWindows
    : [{ id: 'empty' }]
  const center = size / 2
  const ringStep =
    windows.length > 1
      ? (center - OUTER_RING_INSET - MINIMAL_RING_RADIUS) / (windows.length - 1)
      : 0
  return (
    <svg
      className="capsule__minimal-ring"
      viewBox={`0 0 ${size} ${size}`}
      width={size}
      height={size}
      aria-hidden="true"
    >
      <g transform={`translate(${center} ${center}) rotate(-90)`} fill="none">
        {windows.map((window, index) => {
          const progress = clampProgressPercent(window.remainingPercent) ?? 0
          const radius = MINIMAL_RING_RADIUS + index * ringStep
          const width =
            window.windowMinutes === WEEKLY_QUOTA_MINUTES ? WEEKLY_STROKE_WIDTH : QUOTA_STROKE_WIDTH
          // 窗口直径有上限。环数增加时给相邻轨道留出间隙。
          const strokeWidth = ringStep ? Math.min(width, ringStep * 0.8) : width
          return (
            <g key={window.id} strokeWidth={strokeWidth}>
              <circle
                className="capsule__minimal-ring-track"
                r={radius}
                stroke="var(--capsule-minimal-track)"
              />
              <circle
                className="capsule__minimal-ring-progress"
                r={radius}
                stroke={resolveMinimalMetricColor(window.remainingPercent, theme)}
                strokeLinecap={ringStep && progress > 0 ? 'round' : 'butt'}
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

  return (
    <div className="capsule__minimal" aria-hidden="true" style={{ color: valueColor }}>
      <span className="capsule__minimal-deco" />
      {!isApiMode ? (
        <MinimalQuotaRings quotaWindows={quotaWindows} size={size} theme={theme} />
      ) : null}
      <span
        ref={valueRef}
        className="capsule__minimal-value"
        style={{ fontSize: `${measuredFontSize}px` }}
      >
        {valueText}
      </span>
    </div>
  )
}
