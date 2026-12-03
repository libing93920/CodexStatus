import { useEffect, useState, type CSSProperties } from 'react'
import {
  createEmptySnapshot,
  DEFAULT_SETTINGS,
  type AppSettings,
  type RateLimitWindowSnapshot,
  type UsageSnapshot
} from '../../shared/capsule'
import {
  FIVE_HOUR_QUOTA_MINUTES,
  WEEKLY_QUOTA_MINUTES,
  quotaWindowMinutes,
  resolveMinimalMetricColor
} from './minimal-quota'
import './capsule-hover.css'

function findHoverWindow(
  snapshot: UsageSnapshot,
  windowMinutes: number
): RateLimitWindowSnapshot | undefined {
  if (snapshot.agentId !== 'antigravity') {
    return snapshot.rateLimits.find(
      (window) => quotaWindowMinutes(window, snapshot.agentId) === windowMinutes
    )
  }

  // 快照已筛选 Gemini，悬停只匹配明确的 5h 和 7d 周期。
  let lowest: RateLimitWindowSnapshot | undefined
  for (const window of snapshot.rateLimits) {
    if (window.windowMinutes !== windowMinutes) continue
    const remaining = window.remainingPercent ?? Infinity
    const lowestRemaining = lowest?.remainingPercent ?? Infinity
    if (
      !lowest ||
      (Number.isFinite(remaining) &&
        (!Number.isFinite(lowestRemaining) || remaining < lowestRemaining))
    ) {
      lowest = window
    }
  }
  return lowest
}

export default function CapsuleHover(): React.JSX.Element | null {
  const [settings, setSettings] = useState<AppSettings>({ ...DEFAULT_SETTINGS })
  const [snapshot, setSnapshot] = useState<UsageSnapshot>(createEmptySnapshot)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    let active = true
    void window.codexStatus.bootstrap().then((payload) => {
      if (!active) return
      setSettings(payload.settings)
      setSnapshot(payload.snapshot)
      setReady(true)
    })
    const disposeSnapshot = window.codexStatus.onSnapshotUpdated(setSnapshot)
    const disposePreferences = window.codexStatus.onPreferencesUpdated((payload) => {
      setSettings(payload.settings)
    })
    return () => {
      active = false
      disposeSnapshot()
      disposePreferences()
    }
  }, [])

  useEffect(() => {
    if (!ready) return
    void window.codexStatus.notifyCapsuleHoverReady()
  }, [ready])

  const short = findHoverWindow(snapshot, FIVE_HOUR_QUOTA_MINUTES)
  const long = findHoverWindow(snapshot, WEEKLY_QUOTA_MINUTES)
  const values: Array<{ label: string; remaining: number | undefined }> = []
  if (short) values.push({ label: '5h', remaining: short.remainingPercent })
  if (long || snapshot.agentId !== 'antigravity') {
    values.push({ label: '7d', remaining: long?.remainingPercent })
  }
  if (values.length === 0) return null

  return (
    <div className="quota-hover-root" data-theme={settings.theme}>
      <div className="panel quota-hover-theme">
        <div className="team-row__tooltip quota-hover-tooltip" role="tooltip">
          {values.map(({ label, remaining }) => (
            <span className="quota-hover__group" key={label}>
              <span className="team-row__tooltip-label">{label}</span>
              <strong
                className="quota-hover__value"
                style={
                  {
                    '--metric-accent': resolveMinimalMetricColor(remaining, settings.theme)
                  } as CSSProperties
                }
              >
                {remaining === undefined || !Number.isFinite(remaining)
                  ? '--'
                  : `${Math.round(remaining)}%`}
              </strong>
            </span>
          ))}
        </div>
      </div>
    </div>
  )
}
