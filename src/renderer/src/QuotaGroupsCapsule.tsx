import type { CapsuleQuotas, LocaleCode, PercentageMode, ThemeId } from '../../shared/capsule'
import { resolveMinimalMetricColor } from './minimal-quota'
import { AgentIcon, GeminiColorIcon } from './tools/session-cleaner/AgentIcon'
import { AGENT_BRAND_COLORS } from './tools/session-cleaner/agent-brand'

interface QuotaGroupsCapsuleProps {
  quotas: CapsuleQuotas | undefined
  locale: LocaleCode
  percentageMode: PercentageMode
  theme: ThemeId
  vertical: boolean
}

const GROUPS = [
  { id: 'codex', label: 'Codex', icon: 'codex' },
  { id: 'antigravity', label: 'Antigravity', icon: 'gemini' }
] as const

function quotaText(value: number | undefined, percentageMode: PercentageMode): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return `${Math.round(percentageMode === 'used' ? 100 - value : value)}%`
}

export function QuotaGroupsCapsule({
  quotas,
  locale,
  percentageMode,
  theme,
  vertical
}: QuotaGroupsCapsuleProps): React.JSX.Element {
  return (
    <div className={`capsule__quota-groups${vertical ? ' is-vertical' : ''}`}>
      {GROUPS.map(({ id, label, icon }) => {
        const group = quotas?.[id]
        const weekly = quotaText(group?.weekly, percentageMode)
        const fiveHour = quotaText(group?.fiveHour, percentageMode)
        const empty = weekly === undefined && fiveHour === undefined
        return (
          <div
            aria-label={`${label}, ${locale === 'zh-CN' ? '周' : 'weekly'} ${weekly ?? '—'}, 5h ${fiveHour ?? '—'}`}
            className="capsule__quota-group"
            id={`quota-${id}`}
            key={id}
            role="group"
          >
            <span className="capsule__quota-icon" style={{ color: AGENT_BRAND_COLORS[icon] }}>
              {icon === 'gemini' ? <GeminiColorIcon /> : <AgentIcon kind={icon} />}
            </span>
            {weekly !== undefined ? (
              <span
                aria-label={`${locale === 'zh-CN' ? '周' : 'weekly'} ${weekly}`}
                className="capsule__quota-weekly"
                style={{ color: resolveMinimalMetricColor(group?.weekly, theme) }}
              >
                {weekly}
              </span>
            ) : null}
            {fiveHour !== undefined ? (
              <span aria-label={`5h ${fiveHour}`} className="capsule__quota-five-hour">
                {weekly === undefined ? `5h ${fiveHour}` : fiveHour}
              </span>
            ) : null}
            {empty ? <span className="capsule__quota-empty">—</span> : null}
          </div>
        )
      })}
    </div>
  )
}
