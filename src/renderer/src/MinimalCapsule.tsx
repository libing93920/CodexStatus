import { useEffectEvent, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { RateLimitWindowSnapshot, ThemeId } from '../../shared/capsule'
import {
  clampProgressPercent,
  resolveMinimalMetricColor,
  WEEKLY_QUOTA_MINUTES
} from './minimal-quota'

const QUOTA_STROKE_WIDTH = 3.75
const WEEKLY_STROKE_WIDTH = 4.75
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
  sourceKey?: string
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

type RingProps = Pick<
  MinimalCapsuleProps,
  'quotaWindows' | 'size' | 'theme' | 'weeklyOnly' | 'sourceKey'
>

interface RingFrame extends RingProps {
  shape: string
  reading: string
  entering: boolean
  showProgress: boolean
}

function MinimalQuotaRings({
  frame,
  exiting,
  onHidden
}: {
  frame: RingFrame
  exiting: boolean
  onHidden: () => void
}): JSX.Element {
  const { quotaWindows, size, theme, weeklyOnly, sourceKey } = frame
  const svg = useRef<SVGSVGElement>(null)
  const retire = useEffectEvent(onHidden)
  useLayoutEffect(() => {
    if (!exiting || !svg.current) return
    let active = true
    const fades = svg.current.getAnimations().map((animation) => animation.finished)
    // 快速反向切换沿用这一层的实际透明度；关闭动画时也能及时移除旧层。
    void Promise.allSettled(fades).then(() => {
      if (active) retire()
    })
    return () => {
      active = false
    }
  }, [exiting])
  const windows: MinimalCapsuleProps['quotaWindows'] = quotaWindows.length
    ? quotaWindows
    : [{ id: 'empty' }]
  // 缺少 5h 时只保留它的底轨，中心额度仍取自实际窗口。
  const slots = weeklyOnly ? [undefined, ...windows] : windows
  const center = size / 2
  const widths = slots.map((window) =>
    window?.windowMinutes === WEEKLY_QUOTA_MINUTES ? WEEKLY_STROKE_WIDTH : QUOTA_STROKE_WIDTH
  )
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
      ref={svg}
      className={`capsule__minimal-ring-layer ${exiting ? 'capsule__minimal-ring-exit' : 'capsule__minimal-ring'}${frame.entering ? ' is-entering' : ''}`}
      viewBox={`0 0 ${size} ${size}`}
      width={size}
      height={size}
      aria-hidden="true"
    >
      <g transform={`translate(${center} ${center}) rotate(-90)`} fill="none">
        {slots.map((window, index) => {
          const progress = clampProgressPercent(window?.remainingPercent) ?? 0
          const { radius, width } = rings[index]
          return (
            <g key={window ? `quota:${window.id}` : 'missing-5h'} strokeWidth={width}>
              <circle
                className={
                  exiting
                    ? 'capsule__minimal-ring-exit-track'
                    : `capsule__minimal-ring-track${window ? '' : ' capsule__minimal-ring-inactive'}`
                }
                r={radius}
                stroke="var(--capsule-minimal-track)"
              />
              {window && frame.showProgress && (
                <circle
                  key={sourceKey}
                  className={
                    exiting
                      ? 'capsule__minimal-ring-exit-progress'
                      : 'capsule__minimal-ring-progress'
                  }
                  style={progress === 0 ? { transition: 'none' } : undefined}
                  r={radius}
                  stroke={resolveMinimalMetricColor(window.remainingPercent, theme)}
                  strokeLinecap={slots.length > 1 && progress > 0 ? 'round' : 'butt'}
                  pathLength={100}
                  strokeDasharray={100}
                  strokeDashoffset={100 - progress}
                />
              )}
            </g>
          )
        })}
      </g>
    </svg>
  )
}

function RingLayers(props: RingProps & { isApiMode: boolean }): JSX.Element {
  const { quotaWindows, weeklyOnly, isApiMode, size, theme, sourceKey } = props
  // 环的位置和粗细决定图层身份，反向切换时让同一 SVG 从当前透明度继续过渡。
  const shape = isApiMode
    ? 'none'
    : JSON.stringify([
        weeklyOnly,
        quotaWindows.map((w) => w.windowMinutes === WEEKLY_QUOTA_MINUTES)
      ])
  const reading = JSON.stringify(quotaWindows.map((w) => [w.id, w.remainingPercent]))
  const frame = {
    quotaWindows,
    weeklyOnly,
    size,
    theme,
    sourceKey,
    shape,
    reading,
    entering: false,
    showProgress: true
  }
  const [layers, setLayers] = useState<RingFrame[]>(() => [frame])
  const front = layers[layers.length - 1]
  const sourceChanged = front.sourceKey !== sourceKey
  if (
    front.shape !== shape ||
    front.reading !== reading ||
    front.size !== size ||
    front.theme !== theme ||
    sourceChanged
  ) {
    const discardProgress = sourceChanged || quotaWindows.some((w) => w.remainingPercent === 0)
    const outgoing = layers.filter((layer) => layer.shape !== shape && layer.shape !== 'none')
    setLayers([
      ...outgoing.map((layer) => (discardProgress ? { ...layer, showProgress: false } : layer)),
      { ...frame, entering: front.entering || front.shape !== shape }
    ])
  }
  return (
    <>
      {layers.map(
        (layer) =>
          layer.shape !== 'none' && (
            <MinimalQuotaRings
              key={layer.shape}
              frame={layer}
              exiting={layer !== front}
              onHidden={() =>
                setLayers((current) =>
                  current.filter(
                    (entry) => entry.shape !== layer.shape || entry === current[current.length - 1]
                  )
                )
              }
            />
          )
      )}
    </>
  )
}

type ValueProps = Pick<
  MinimalCapsuleProps,
  'theme' | 'valueText' | 'valueFontSize' | 'valueColor' | 'isApiMode' | 'sourceKey'
> & { compact: boolean }

function MinimalValue({
  theme,
  valueText,
  valueFontSize,
  valueColor,
  isApiMode,
  sourceKey,
  compact
}: ValueProps): JSX.Element {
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

  const placeholder = valueText === '--'
  const [lastNumber, setLastNumber] = useState({
    sourceKey,
    text: placeholder ? '' : valueText,
    color: valueColor,
    size: measuredFontSize,
    compact
  })
  if (
    sourceKey !== lastNumber.sourceKey ||
    (!placeholder &&
      (lastNumber.text !== valueText ||
        lastNumber.color !== valueColor ||
        lastNumber.size !== measuredFontSize ||
        lastNumber.compact !== compact))
  ) {
    // 立即清除上一来源的数据，同时让常驻的占位文字继续自己的透明度过渡。
    setLastNumber({
      sourceKey,
      text: placeholder ? '' : valueText,
      color: valueColor,
      size: measuredFontSize,
      compact
    })
  }

  const shown = 'capsule__minimal-text capsule__minimal-value'
  const hidden = 'capsule__minimal-text capsule__minimal-value-exit'
  const transition = valueText === '0' ? 'none' : undefined
  const placeholderColor =
    placeholder || isApiMode ? valueColor : resolveMinimalMetricColor(undefined, theme)
  return (
    <>
      <span
        ref={placeholder ? valueRef : undefined}
        className={placeholder ? shown : hidden}
        style={{ fontSize: measuredFontSize, color: placeholderColor, transition }}
      >
        --
      </span>
      <span
        ref={placeholder ? undefined : valueRef}
        className={placeholder ? hidden : shown}
        style={{
          fontSize: lastNumber.size,
          color: lastNumber.color,
          transform: lastNumber.compact ? 'scaleX(0.92)' : undefined,
          transition
        }}
      >
        {lastNumber.text}
      </span>
    </>
  )
}

export function MinimalCapsule(props: MinimalCapsuleProps): JSX.Element {
  const { isApiMode, quotaWindows, weeklyOnly, valueText } = props
  // 100 是唯一的三位额度数值，略收字宽给内环留白。
  const compact = !isApiMode && (quotaWindows.length > 1 || weeklyOnly) && valueText === '100'
  return (
    <div className="capsule__minimal" aria-hidden="true">
      <span className="capsule__minimal-deco" />
      <RingLayers {...props} />
      <MinimalValue {...props} compact={compact} />
    </div>
  )
}
