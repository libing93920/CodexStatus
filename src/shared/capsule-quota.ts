import type {
  AgentId,
  AntigravityGeminiQuota,
  CapsuleContentMode,
  CapsuleQuotas,
  RateLimitWindowSnapshot,
  UsageSnapshot
} from './capsule.ts'

export const DEFAULT_CAPSULE_CONTENT_MODE = 'single'
export const FIVE_HOUR_QUOTA_MINUTES = 5 * 60
export const WEEKLY_QUOTA_MINUTES = 7 * 24 * 60

export function normalizeCapsuleContentMode(value: unknown): CapsuleContentMode {
  return value === 'multi' ? 'multi' : DEFAULT_CAPSULE_CONTENT_MODE
}

export function quotaWindowMinutes(
  window: RateLimitWindowSnapshot,
  agentId: AgentId | undefined
): number | undefined {
  if (window.windowMinutes !== undefined || agentId === 'antigravity') return window.windowMinutes
  // Codex 官方窗口有时只有 primary / secondary 标识。
  if (window.id === 'primary') return FIVE_HOUR_QUOTA_MINUTES
  return window.id === 'secondary' ? WEEKLY_QUOTA_MINUTES : undefined
}

export function getCodexCapsuleQuota(snapshot: UsageSnapshot): CapsuleQuotas['codex'] {
  if (snapshot.agentId !== undefined && snapshot.agentId !== 'codex') return undefined
  const official = snapshot.rateLimitSource === 'official' && snapshot.authMode === 'chatgpt'
  const local =
    snapshot.rateLimitSource === 'local' &&
    (snapshot.authMode === 'chatgpt' || snapshot.authMode === 'none')
  if (!official && !local) return undefined

  const quota: NonNullable<CapsuleQuotas['codex']> = {}
  for (const window of snapshot.rateLimits) {
    const minutes = quotaWindowMinutes(window, snapshot.agentId)
    const remaining = getRemainingPercent(window.remainingPercent)
    if (remaining === undefined) continue
    if (minutes === WEEKLY_QUOTA_MINUTES) quota.weekly ??= remaining
    if (minutes === FIVE_HOUR_QUOTA_MINUTES) quota.fiveHour ??= remaining
  }
  return quota.weekly === undefined && quota.fiveHour === undefined ? undefined : quota
}

/** 调用方先按 Sidecar 的同步时间和窗口重置时间筛除旧值。 */
export function getGeminiCapsuleQuota(
  quota: AntigravityGeminiQuota | undefined
): CapsuleQuotas['antigravity'] {
  const weekly = getRemainingPercent(quota?.['7d']?.remainingPercent)
  const fiveHour = getRemainingPercent(quota?.['5h']?.remainingPercent)
  return weekly === undefined && fiveHour === undefined
    ? undefined
    : { ...(weekly !== undefined && { weekly }), ...(fiveHour !== undefined && { fiveHour }) }
}

function getRemainingPercent(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined
}
