import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  AntigravityGeminiQuota,
  AntigravityGeminiQuotaWindow,
  RateLimitWindowSnapshot,
  UsageSnapshot
} from '../../shared/capsule'
import { logDiag } from './diag-log.ts'
import {
  getNonNegativeNumber,
  getRecord,
  getString,
  parseJsonObject,
  resolveWindowLabel
} from './quota.ts'

const ANTIGRAVITY_SOURCE_HOST = 'Antigravity Sidecar'
const GEMINI_GROUP_NAME = 'Gemini'
const THIRD_PARTY_GROUP_NAME = 'Claude/GPT'
const GEMINI_QUOTA_LABEL =
  /^gemini(?: models|[ -]\d+(?:\.\d+)*(?:[ -](?:pro|flash|neon)(?:[ -]high| \(high\))?)?)?$/
const THIRD_PARTY_QUOTA_LABEL = /claude|sonnet|opus|gpt|openai/
const THIRD_PARTY_WINDOW_PREFIX = '3p-'
const WINDOW_LABEL_FIELDS = ['window', 'windowType', 'period', 'displayName', 'display_name', 'id']
const WEEKLY_WINDOW_LABELS = new Set(['week', 'weekly', '7d', '周', 'gemini-weekly'])
const FIVE_HOUR_WINDOW_LABELS = new Set(['5h', 'five_hour', 'session', 'gemini-5h'])
const WINDOW_LENGTH_DECIMAL = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const FIVE_HOUR_MINUTES = 300
const WEEKLY_MINUTES = 10080
const MIN_SYNC_FRESHNESS_MS = 2 * 60 * 1000
const MISSED_POLL_LIMIT = 3
const MAX_POLL_INTERVAL_MS = 2_147_483_647
const MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000

export interface AntigravityQuotaOptions {
  filePath?: string
  now?: () => Date
}

export function resolveAntigravityQuotaFilePath(): string {
  const configured = process.env.ANTIGRAVITY_QUOTA_FILE?.trim()
  if (configured) {
    return path.resolve(os.homedir(), expandHome(configured))
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'quota.json')
}

export async function collectAntigravityUsageSnapshot(
  options?: AntigravityQuotaOptions
): Promise<UsageSnapshot> {
  const filePath = options?.filePath
    ? path.resolve(options.filePath)
    : resolveAntigravityQuotaFilePath()
  const now = options?.now ? options.now() : new Date()

  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return buildAntigravityErrorSnapshot(
        now,
        filePath,
        '等待 Antigravity Sidecar 同步额度（如首次使用，请在 Antigravity Customizations 中启用 codex-status-quota-bridge）'
      )
    }
    return buildAntigravityErrorSnapshot(
      now,
      filePath,
      `读取 Antigravity 额度文件失败：${error instanceof Error ? error.message : String(error)}`
    )
  }

  if (!stat.isFile()) {
    return buildAntigravityErrorSnapshot(now, filePath, `额度路径不是普通文件：${filePath}`)
  }

  let rawBuffer: Buffer
  try {
    rawBuffer = await fs.readFile(filePath)
  } catch (error) {
    return buildAntigravityErrorSnapshot(
      now,
      filePath,
      `读取 Antigravity 额度文件失败：${error instanceof Error ? error.message : String(error)}`
    )
  }

  const text = decodeQuotaBuffer(rawBuffer).trim()
  if (!text) {
    return buildAntigravityErrorSnapshot(
      now,
      filePath,
      'Antigravity 额度文件为空，等待 Sidecar 同步'
    )
  }

  const parsedJson = parseQuotaJsonText(text)
  if (!parsedJson) {
    return buildAntigravityErrorSnapshot(
      now,
      filePath,
      'Antigravity 额度文件 JSON 格式无效，等待 Sidecar 下次写入'
    )
  }

  // 支持 Sidecar 包装信封 { source, method, fetchedAt, payload }，也兼容裸 JSON
  const fetchedAtRaw = getString(parsedJson.fetchedAt)
  const fetchedAtMs = fetchedAtRaw ? Date.parse(fetchedAtRaw) : Number.NaN
  const observedAt = Number.isFinite(fetchedAtMs) ? new Date(fetchedAtMs) : new Date(stat.mtimeMs)
  const payload = getRecord(parsedJson.payload) ?? parsedJson
  const method = getString(parsedJson.method)
  const summaryDiag = getRecord(parsedJson.summaryDiag)
  if (method) {
    logDiag(
      `antigravity-quota parsed method=${method} summaryStatus=${String(summaryDiag?.status ?? 'n/a')} summaryKeys=${JSON.stringify(summaryDiag?.topKeys ?? [])}`
    )
  }

  const parsed = parseAntigravityQuotaPayload(payload, { now, observedAt })
  if (!parsed || parsed.rateLimits.length === 0) {
    return buildAntigravityErrorSnapshot(
      now,
      filePath,
      'Antigravity 额度文件中未找到可解析的额度窗口',
      observedAt,
      1
    )
  }

  const pollIntervalMs = Math.min(
    getNonNegativeNumber(parsedJson.pollIntervalMs) ?? 0,
    MAX_POLL_INTERVAL_MS
  )
  const maxAgeMs = Math.max(MIN_SYNC_FRESHNESS_MS, pollIntervalMs * MISSED_POLL_LIMIT)
  const issue = getResetExpiryIssue(parsed.expiredCount, parsed.rateLimits.length)
  const snapshot = expireAntigravityQuotaSnapshot(
    {
      agentId: 'antigravity',
      available: !parsed.allExpired,
      isRefreshing: false,
      canRefresh: true,
      authMode: 'antigravity',
      generatedAt: observedAt.toISOString(),
      antigravityFreshUntilMs: observedAt.getTime() + maxAgeMs,
      rateLimits: parsed.rateLimits,
      rateLimitSource: 'local',
      sourceHost: ANTIGRAVITY_SOURCE_HOST,
      officialIssue: issue,
      issues: issue ? [issue] : [],
      filesScanned: 1,
      sessionsPath: filePath
    },
    now.getTime()
  )

  if (snapshot.officialIssue) {
    logDiag(
      `antigravity-quota stale file=${JSON.stringify(filePath)} issue=${snapshot.officialIssue}`
    )
  }
  return snapshot
}

function getResetExpiryIssue(expiredCount: number, windowCount: number): string | undefined {
  if (expiredCount === 0) return undefined
  return expiredCount === windowCount
    ? '额度快照已过重置时间，旧百分比已隐藏（请确认 Antigravity 与 Sidecar 插件正在运行）'
    : '部分窗口已过重置时间，旧百分比已隐藏（等待 Sidecar 同步最新额度）'
}

function getWindowExpiry(window: RateLimitWindowSnapshot, freshUntilMs = Infinity): number {
  const resetAtMs = window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt)
  return Math.min(freshUntilMs, Number.isFinite(resetAtMs) ? resetAtMs : Infinity)
}

export function getAntigravityGeminiQuota(
  snapshot: UsageSnapshot,
  nowMs = Date.now()
): AntigravityGeminiQuota | undefined {
  if (
    snapshot.agentId !== 'antigravity' ||
    snapshot.authMode !== 'antigravity' ||
    snapshot.antigravityFreshUntilMs === undefined
  )
    return undefined

  const fiveHour = getGeminiQuotaWindow(snapshot, FIVE_HOUR_MINUTES, nowMs)
  const weekly = getGeminiQuotaWindow(snapshot, WEEKLY_MINUTES, nowMs)
  if (!fiveHour && !weekly) return undefined
  return { ...(fiveHour && { '5h': fiveHour }), ...(weekly && { '7d': weekly }) }
}

function getGeminiQuotaWindow(
  snapshot: UsageSnapshot,
  windowMinutes: number,
  nowMs: number
): AntigravityGeminiQuotaWindow | undefined {
  // 仅有 Gemini 时，展示标签可以是 5h 或 7d。窗口 ID 始终包含模型组。
  const id = getBucketId(GEMINI_GROUP_NAME, windowMinutes)
  const window = snapshot.rateLimits.find((entry) => entry.id === id)
  if (window?.remainingPercent === undefined) return undefined
  const { remainingPercent } = window
  if (!Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100)
    return undefined
  const validUntilMs = getWindowExpiry(window, snapshot.antigravityFreshUntilMs)
  if (
    !Number.isSafeInteger(validUntilMs) ||
    validUntilMs <= nowMs ||
    validUntilMs > MAX_DATE_TIMESTAMP_MS
  )
    return undefined
  return { remainingPercent, validUntilMs }
}

export function getNextAntigravityQuotaExpiry(snapshot: UsageSnapshot): number | undefined {
  if (snapshot.agentId !== 'antigravity' || !snapshot.available) return undefined
  let earliest = Infinity
  for (const window of snapshot.rateLimits) {
    if (window.remainingPercent !== undefined) {
      earliest = Math.min(earliest, getWindowExpiry(window, snapshot.antigravityFreshUntilMs))
    }
  }
  return Number.isFinite(earliest) ? earliest : undefined
}

export function expireAntigravityQuotaSnapshot(
  snapshot: UsageSnapshot,
  nowMs: number
): UsageSnapshot {
  const nextExpiry = getNextAntigravityQuotaExpiry(snapshot)
  if (nextExpiry === undefined || nextExpiry > nowMs) return snapshot

  const rateLimits = snapshot.rateLimits.map((window) => {
    if (getWindowExpiry(window, snapshot.antigravityFreshUntilMs) > nowMs) return window
    const pastReset = window.resetsAt !== undefined && Date.parse(window.resetsAt) <= nowMs
    return {
      ...window,
      remainingPercent: undefined,
      usedPercent: undefined,
      resetsInSeconds: pastReset ? 0 : undefined
    }
  })
  const expiredCount = rateLimits.filter((window) => window.remainingPercent === undefined).length
  const syncExpired = (snapshot.antigravityFreshUntilMs ?? Infinity) <= nowMs
  const issue = syncExpired
    ? 'Antigravity Sidecar 同步超时，旧百分比已隐藏'
    : getResetExpiryIssue(expiredCount, rateLimits.length)
  return {
    ...snapshot,
    available: expiredCount < rateLimits.length,
    rateLimits,
    officialIssue: issue,
    issues: issue ? [issue] : []
  }
}

function buildAntigravityErrorSnapshot(
  now: Date,
  filePath: string,
  issue: string,
  generatedAt = now,
  filesScanned = 0
): UsageSnapshot {
  logDiag(`antigravity-quota error=${JSON.stringify(issue)}`)
  return {
    agentId: 'antigravity',
    available: false,
    isRefreshing: false,
    canRefresh: true,
    authMode: 'antigravity',
    generatedAt: generatedAt.toISOString(),
    rateLimits: [],
    rateLimitSource: 'none',
    sourceHost: ANTIGRAVITY_SOURCE_HOST,
    officialIssue: issue,
    issues: [issue],
    filesScanned,
    sessionsPath: filePath
  }
}

/** 兼容 UTF-8 BOM、UTF-16LE 与 UTF-16BE */
export function decodeQuotaBuffer(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le')
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buffer.length - 2)
    for (let i = 2; i + 1 < buffer.length; i += 2) {
      swapped[i - 2] = buffer[i + 1]
      swapped[i - 1] = buffer[i]
    }
    return swapped.toString('utf16le')
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8')
  }
  const text = buffer.toString('utf8')
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function parseQuotaJsonText(text: string): Record<string, unknown> | undefined {
  const direct = parseJsonObject(text)
  if (direct) return direct
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    return parseJsonObject(text.slice(start, end + 1))
  }
  return undefined
}

interface ParsedBucket {
  id: string
  groupName?: string
  windowMinutes?: number
  usedPercent?: number
  remainingPercent?: number
  resetsAtMs?: number
  resetsInSeconds?: number
  expired: boolean
}

export interface ParsedAntigravityPayload {
  rateLimits: RateLimitWindowSnapshot[]
  expiredCount: number
  hasExpired: boolean
  allExpired: boolean
}

export function parseAntigravityQuotaPayload(
  response: unknown,
  timing?: { now?: Date; observedAt?: Date }
): ParsedAntigravityPayload | undefined {
  const root = getRecord(response)
  if (!root) return undefined

  const now = timing?.now ?? new Date()
  const observedAt = timing?.observedAt ?? now
  const buckets: ParsedBucket[] = []

  // 格式 1: RetrieveUserQuotaSummary / agy JSON (groups[].buckets[])
  const groups = findGroupsArray(root)
  if (groups) {
    for (const groupEntry of groups) {
      const group = getRecord(groupEntry)
      if (!group) continue
      const groupName = normalizeGroupName(
        getString(group.label) ??
          getString(group.name) ??
          getString(group.displayName) ??
          getString(group.id)
      )
      const groupBuckets =
        (Array.isArray(group.buckets) ? group.buckets : undefined) ??
        (Array.isArray(group.quotaBuckets) ? group.quotaBuckets : undefined) ??
        (Array.isArray(group.windows) ? group.windows : undefined)
      if (!groupBuckets) continue

      for (const bucketEntry of groupBuckets) {
        const parsed = parseBucketRecord(getRecord(bucketEntry), groupName, now, observedAt)
        if (parsed) buckets.push(parsed)
      }
    }
  }

  // 格式 2: GetUserStatus (userStatus.cascadeModelConfigData.clientModelConfigs[])
  if (buckets.length === 0) {
    const modelConfigs = findClientModelConfigs(root)
    if (modelConfigs) {
      for (const configEntry of modelConfigs) {
        const config = getRecord(configEntry)
        const quotaInfo = getRecord(config?.quotaInfo ?? config?.quota_info)
        if (!config || !quotaInfo) continue
        const rawModelName =
          getString(config.label) ??
          getString(getRecord(config.modelOrAlias)?.model) ??
          getString(config.model)
        const groupName = inferModelFamily(rawModelName)
        const parsed = parseBucketRecord(quotaInfo, groupName, now, observedAt)
        if (parsed) buckets.push(parsed)
      }
    }
  }

  // 格式 3: 扁平 buckets[] / quotaBuckets[]
  if (buckets.length === 0) {
    const flatBuckets =
      (Array.isArray(root.buckets) ? root.buckets : undefined) ??
      (Array.isArray(root.quotaBuckets) ? root.quotaBuckets : undefined)
    if (flatBuckets) {
      for (const bucketEntry of flatBuckets) {
        const rec = getRecord(bucketEntry)
        const groupName = normalizeGroupName(
          getString(rec?.group) ?? getString(rec?.modelFamily) ?? getString(rec?.label)
        )
        const parsed = parseBucketRecord(rec, groupName, now, observedAt)
        if (parsed) buckets.push(parsed)
      }
    }
  }

  if (buckets.length === 0) {
    return undefined
  }

  // 同模型组同周期去重；周期缺失时保留独立的额度窗口。
  const deduped = new Map<string, ParsedBucket>()
  for (const bucket of buckets) {
    const key = bucket.id
    const prev = deduped.get(key)
    if (!prev) {
      deduped.set(key, bucket)
      continue
    }
    if (prev.expired && !bucket.expired) {
      deduped.set(key, bucket)
      continue
    }
    if (
      !bucket.expired &&
      bucket.remainingPercent !== undefined &&
      (prev.remainingPercent === undefined || bucket.remainingPercent < prev.remainingPercent)
    ) {
      deduped.set(key, bucket)
    }
  }

  // 若存在未识别组名(default)的桶，且与已识别模型组同周期同剩余同重置时间，则合并避免重复展示
  const namedBuckets = Array.from(deduped.values()).filter((b) => b.groupName !== undefined)
  for (const [key, bucket] of deduped.entries()) {
    if (bucket.groupName !== undefined) continue
    const duplicated = namedBuckets.some(
      (named) =>
        named.windowMinutes === bucket.windowMinutes &&
        named.remainingPercent === bucket.remainingPercent &&
        named.resetsAtMs === bucket.resetsAtMs
    )
    if (duplicated) {
      deduped.delete(key)
    }
  }

  const uniqueBuckets = Array.from(deduped.values())
  const distinctGroups = new Set(uniqueBuckets.map((b) => b.groupName ?? 'default'))
  const showGroupPrefix = distinctGroups.size > 1

  // 排序：按模型组归类（Gemini 在前，Claude/GPT 在后），同组内 5h 在前、7d 在后，适配详情页 2×2 对齐展示
  const groupOrder = (name: string | undefined): number => {
    if (name === GEMINI_GROUP_NAME) return 0
    if (name === THIRD_PARTY_GROUP_NAME) return 1
    return 2
  }
  uniqueBuckets.sort((left, right) => {
    const leftGroup = groupOrder(left.groupName)
    const rightGroup = groupOrder(right.groupName)
    if (leftGroup !== rightGroup) {
      return leftGroup - rightGroup
    }
    if ((left.groupName ?? '') !== (right.groupName ?? '')) {
      return (left.groupName ?? '').localeCompare(right.groupName ?? '')
    }
    const leftMinutes = left.windowMinutes ?? Infinity
    const rightMinutes = right.windowMinutes ?? Infinity
    if (leftMinutes !== rightMinutes) {
      return leftMinutes - rightMinutes
    }
    if (left.expired !== right.expired) {
      return Number(left.expired) - Number(right.expired)
    }
    const leftVal = left.remainingPercent ?? Infinity
    const rightVal = right.remainingPercent ?? Infinity
    if (leftVal !== rightVal) {
      return leftVal - rightVal
    }
    return left.id.localeCompare(right.id)
  })

  const expiredCount = uniqueBuckets.filter((b) => b.expired).length
  const rateLimits: RateLimitWindowSnapshot[] = uniqueBuckets.map((bucket) => {
    const windowTag = resolveWindowLabel(bucket.groupName ?? 'Antigravity', bucket.windowMinutes)
    const label =
      showGroupPrefix && bucket.groupName && bucket.windowMinutes !== undefined
        ? `${bucket.groupName} ${windowTag}`
        : windowTag
    return {
      id: bucket.id,
      label,
      windowMinutes: bucket.windowMinutes,
      usedPercent: bucket.usedPercent,
      remainingPercent: bucket.remainingPercent,
      resetsAt:
        bucket.resetsAtMs !== undefined ? new Date(bucket.resetsAtMs).toISOString() : undefined,
      resetsInSeconds: bucket.resetsInSeconds,
      observedAt: observedAt.toISOString()
    }
  })

  return {
    rateLimits,
    expiredCount,
    hasExpired: expiredCount > 0,
    allExpired: expiredCount === rateLimits.length
  }
}

function findGroupsArray(root: Record<string, unknown>, depth = 0): unknown[] | undefined {
  if (depth > 5) return undefined
  for (const key of ['groups', 'quotaGroups', 'modelGroups']) {
    const candidate = root[key]
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate
    }
  }
  for (const value of Object.values(root)) {
    const nested = getRecord(value)
    if (!nested) continue
    const found = findGroupsArray(nested, depth + 1)
    if (found) return found
  }
  return undefined
}

function findClientModelConfigs(root: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(root.clientModelConfigs)) return root.clientModelConfigs
  const userStatus = getRecord(root.userStatus ?? root.user_status)
  const cascade = getRecord(
    userStatus?.cascadeModelConfigData ?? userStatus?.cascade_model_config_data
  )
  if (Array.isArray(cascade?.clientModelConfigs)) return cascade.clientModelConfigs
  if (Array.isArray(cascade?.client_model_configs)) return cascade.client_model_configs
  return undefined
}

function parseBucketRecord(
  record: Record<string, unknown> | undefined,
  groupName: string | undefined,
  now: Date,
  observedAt: Date
): ParsedBucket | undefined {
  if (!record) return undefined

  const remainingPercent = extractRemainingPercent(record)
  if (remainingPercent === undefined) return undefined
  const clampedRemaining = clampPercent(remainingPercent)
  const clampedUsed = clampPercent(100 - clampedRemaining)

  const resetsAtMs = parseResetTimestampMs(
    record.resetTime ?? record.reset_time ?? record.resetsAt ?? record.resets_at
  )
  const rawResetsInSeconds = getNonNegativeNumber(
    record.resetsInSeconds ?? record.resets_in_seconds ?? record.resetInSeconds
  )
  const resolvedResetsAtMs =
    validateDateTimestamp(resetsAtMs) ??
    (rawResetsInSeconds !== undefined
      ? validateDateTimestamp(observedAt.getTime() + Math.round(rawResetsInSeconds) * 1000)
      : undefined)
  // 即便 Sidecar 刚写入文件，服务端提供的已过去重置时间仍意味着额度已失效。
  const expired = resolvedResetsAtMs !== undefined && resolvedResetsAtMs <= now.getTime()

  const resetsInSeconds =
    resolvedResetsAtMs !== undefined
      ? Math.max(0, Math.round((resolvedResetsAtMs - now.getTime()) / 1000))
      : undefined

  const windowLabels = WINDOW_LABEL_FIELDS.map((field) => getString(record[field])?.toLowerCase())
  // 周期解析有字段优先级，三方窗口归属需要检查每个标识字段。
  const windowGroupName = windowLabels.some((label) => label?.startsWith(THIRD_PARTY_WINDOW_PREFIX))
    ? THIRD_PARTY_GROUP_NAME
    : groupName
  const windowMinutes = resolveWindowMinutes(record, windowLabels.find(Boolean))
  const windowId = windowMinutes ?? `unknown:${getString(record.id) ?? resolvedResetsAtMs ?? ''}`

  return {
    id: getBucketId(windowGroupName, windowId),
    groupName: windowGroupName,
    windowMinutes,
    usedPercent: expired ? undefined : clampedUsed,
    remainingPercent: expired ? undefined : clampedRemaining,
    resetsAtMs: resolvedResetsAtMs,
    resetsInSeconds,
    expired
  }
}

function getBucketId(groupName: string | undefined, windowId: number | string): string {
  return `ag:${groupName ?? 'default'}:${windowId}`
}

function extractRemainingPercent(record: Record<string, unknown>): number | undefined {
  const remainingFraction = getNonNegativeNumber(
    record.remainingFraction ?? record.remaining_fraction
  )
  if (remainingFraction !== undefined) {
    return remainingFraction <= 1 ? remainingFraction * 100 : remainingFraction
  }
  const remainingPercent = getNonNegativeNumber(record.remainingPercent ?? record.remaining_percent)
  if (remainingPercent !== undefined) {
    return remainingPercent
  }
  const usedFraction = getNonNegativeNumber(record.usedFraction ?? record.used_fraction)
  if (usedFraction !== undefined) {
    const used = usedFraction <= 1 ? usedFraction * 100 : usedFraction
    return 100 - used
  }
  const usedPercent = getNonNegativeNumber(record.usedPercent ?? record.used_percent)
  if (usedPercent !== undefined) {
    return 100 - usedPercent
  }
  return undefined
}

function resolveWindowMinutes(
  record: Record<string, unknown>,
  windowLabel: string | undefined
): number | undefined {
  // 已声明的数值周期优先，非法值不能用标签补成已确认周期。
  const rawMinutes = record.windowMinutes ?? record.window_minutes
  if (rawMinutes != null) return parseWindowLength(rawMinutes)
  const rawSeconds = record.windowSeconds ?? record.window_seconds ?? record.limitWindowSeconds
  if (rawSeconds != null) {
    const seconds = parseWindowLength(rawSeconds)
    return seconds === undefined ? undefined : seconds / 60
  }
  const period = windowLabel?.startsWith(THIRD_PARTY_WINDOW_PREFIX)
    ? windowLabel.slice(THIRD_PARTY_WINDOW_PREFIX.length)
    : (windowLabel ?? '')
  if (WEEKLY_WINDOW_LABELS.has(period)) return WEEKLY_MINUTES
  if (FIVE_HOUR_WINDOW_LABELS.has(period)) return FIVE_HOUR_MINUTES
  // 重置时间只说明本轮何时结束，无法确定窗口的完整周期。
  return undefined
}

function parseWindowLength(value: unknown): number | undefined {
  const text = getString(value)
  const length = text && WINDOW_LENGTH_DECIMAL.test(text) ? Number(text) : value
  return typeof length === 'number' && Number.isFinite(length) && length > 0 ? length : undefined
}

function parseResetTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  }
  const proto = getRecord(value)
  if (proto) {
    const seconds = Number(proto.seconds)
    const nanos = Number(proto.nanos ?? 0)
    if (Number.isFinite(seconds) && seconds > 0) {
      return seconds * 1000 + (Number.isFinite(nanos) ? Math.round(nanos / 1e6) : 0)
    }
  }
  return undefined
}

function validateDateTimestamp(timestamp: number | undefined): number | undefined {
  return timestamp !== undefined && Math.abs(timestamp) <= MAX_DATE_TIMESTAMP_MS
    ? Math.trunc(timestamp)
    : undefined
}

function normalizeGroupName(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const family = inferModelFamily(raw)
  if (family) return family
  const cleaned = raw.trim()
  return cleaned.length > 0 ? cleaned.slice(0, 16) : undefined
}

function inferModelFamily(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (GEMINI_QUOTA_LABEL.test(lower)) return GEMINI_GROUP_NAME
  // 混合标签保留原名，避免同周期去重时覆盖已确认的额度池。
  // Antigravity 桌面端 Claude 与 GPT 共用同一套三方模型额度池
  if (!/\bgemini\b/.test(lower) && THIRD_PARTY_QUOTA_LABEL.test(lower)) {
    return THIRD_PARTY_GROUP_NAME
  }
  return undefined
}

function clampPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10
}

function expandHome(value: string): string {
  if (value === '~') return os.homedir()
  if (value.startsWith(`~${path.sep}`) || value.startsWith('~/')) {
    return path.join(os.homedir(), value.slice(2))
  }
  return value
}
