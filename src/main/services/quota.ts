import { promises as fs } from 'node:fs'
import type { Dirent } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RateLimitSource, RateLimitWindowSnapshot, UsageSnapshot } from '../../shared/capsule'

interface RawRateLimit {
  windowMinutes?: number
  usedPercent?: number
  resetsAtMs?: number
  resetsInSeconds?: number
}

interface RateLimitSnapshot {
  timestamp: Date
  primary?: RawRateLimit
  secondary?: RawRateLimit
}

export interface JsonlFileEntry {
  filePath: string
  mtimeMs: number
  size?: number
}

// auth.json 缺失也按 API 模式统计本地用量；只有取得 Key 才能读取真实账单。
type CredentialLookup =
  | { canRefresh: true; mode: 'chatgpt'; accessToken: string; accountId?: string }
  | { canRefresh: true; mode: 'api'; apiKey?: string }
  | { canRefresh: false; mode: 'none'; issue?: string }

const SESSION_SUBDIR = 'sessions'
// Codex 归档会话的独立目录(与 sessions 平级,不在其子目录内);不扫会丢 token
const SESSION_ARCHIVE_SUBDIR = 'archived_sessions'
const OFFICIAL_CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const OFFICIAL_RESET_CREDITS_URL =
  'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const OFFICIAL_QUOTA_TIMEOUT_MS = 8000
const OFFICIAL_QUOTA_RECHECK_DELAY_MS = 1000
const RESET_CREDIT_TIMEOUT_MS = 8000
// 重置卡到期前多久开始重新拉取下一张(秒)
const RESET_CREDIT_REFRESH_BEFORE_EXPIRY_SECONDS = 60
// 无可用重置卡/请求失败时,多久内不再重试(毫秒)
const RESET_CREDIT_EMPTY_RETRY_MS = 24 * 60 * 60 * 1000
const RESET_CREDIT_ERROR_RETRY_MS = 30 * 60 * 1000
const FILE_SCAN_LIMIT = 80
const RATE_LIMIT_SNAPSHOT_CACHE_LIMIT = FILE_SCAN_LIMIT * 2

interface ResetCreditCacheEntry {
  value: UsageSnapshot['resetCredit']
  fetchedAtMs: number
  state: 'ok' | 'empty' | 'error'
}

let resetCreditCache: ResetCreditCacheEntry | undefined

export function invalidateQuotaCaches(): void {
  resetCreditCache = undefined
  rateLimitSnapshotCache.clear()
  rateLimitSnapshotCacheRevision += 1
}

interface LocalQuotaData {
  rateLimits: UsageSnapshot['rateLimits']
  filesScanned: number
  sessionsPath?: string
}

type CodexQuotaData = Pick<
  UsageSnapshot,
  'rateLimits' | 'rateLimitSource' | 'officialIssue' | 'resetCredit'
>

export async function collectUsageSnapshot(): Promise<UsageSnapshot> {
  const local = await collectLocalQuotaData()
  const credentials = await readOfficialCodexCredentials()
  return createCodexUsageSnapshot(local, credentials, true)
}

export async function collectCodexCapsuleUsageSnapshot(): Promise<UsageSnapshot> {
  const credentials = await readOfficialCodexCredentials()
  const local = credentials.mode === 'api' ? undefined : await collectLocalQuotaData()
  return createCodexUsageSnapshot(local, credentials, false)
}

async function collectLocalQuotaData(): Promise<LocalQuotaData> {
  const cacheRevision = ++rateLimitSnapshotCacheRevision
  let sessionsPath: string | undefined
  const files: JsonlFileEntry[] = []

  for (const candidate of resolveSessionPaths()) {
    if (!(await pathExists(candidate))) continue
    sessionsPath ??= candidate
    files.push(...(await collectJsonlFiles(candidate, FILE_SCAN_LIMIT * 3)))
  }

  files.sort((left, right) => right.mtimeMs - left.mtimeMs)
  const limitedFiles = files.slice(0, FILE_SCAN_LIMIT)
  pruneRateLimitSnapshotCache(limitedFiles, cacheRevision)
  let latestLocalSnapshot: RateLimitSnapshot | undefined

  for (const entry of limitedFiles) {
    const snapshot = await readCachedRateLimitSnapshot(entry, cacheRevision)
    if (snapshot && (!latestLocalSnapshot || snapshot.timestamp > latestLocalSnapshot.timestamp)) {
      latestLocalSnapshot = snapshot
    }
  }

  return {
    rateLimits: toRateLimits(latestLocalSnapshot),
    filesScanned: limitedFiles.length,
    sessionsPath
  }
}

async function createCodexUsageSnapshot(
  local: LocalQuotaData | undefined,
  credentials: CredentialLookup,
  includeResetCredits: boolean
): Promise<UsageSnapshot> {
  const quota = await resolveCodexQuotaData(
    local?.rateLimits ?? [],
    credentials,
    includeResetCredits
  )
  return {
    agentId: 'codex',
    available: hasRateLimits(quota.rateLimits),
    isRefreshing: false,
    canRefresh: credentials.canRefresh,
    authMode: credentials.mode,
    generatedAt: new Date().toISOString(),
    rateLimits: quota.rateLimits,
    rateLimitSource: quota.rateLimitSource,
    sourceHost: resolveSourceHost(quota.rateLimitSource),
    officialIssue: quota.officialIssue,
    resetCredit: quota.resetCredit,
    issues: buildCodexQuotaIssues(local, quota.rateLimitSource, quota.officialIssue),
    filesScanned: local?.filesScanned ?? 0,
    sessionsPath: local?.sessionsPath
  }
}

async function resolveCodexQuotaData(
  localRateLimits: UsageSnapshot['rateLimits'],
  credentials: CredentialLookup,
  includeResetCredits: boolean
): Promise<CodexQuotaData> {
  let rateLimits = localRateLimits
  let rateLimitSource: RateLimitSource = hasRateLimits(localRateLimits) ? 'local' : 'none'
  let officialIssue: string | undefined
  let resetCredit: UsageSnapshot['resetCredit']
  if (credentials.mode === 'chatgpt') {
    const headers = buildOfficialHeaders({
      accessToken: credentials.accessToken,
      accountId: credentials.accountId
    })
    const lookup = await fetchOfficialRateLimits(headers, localRateLimits)
    if (lookup.rateLimits !== undefined) {
      rateLimits = lookup.rateLimits
      rateLimitSource = 'official'
    } else {
      officialIssue = lookup.issue
    }
    if (includeResetCredits) resetCredit = await getResetCreditWithCache(headers)
  } else if (credentials.mode === 'api') {
    // 历史 JSONL 可能来自订阅登录，不能带入当前 API 模式。
    rateLimits = []
    rateLimitSource = 'none'
    resetCreditCache = undefined
  } else {
    officialIssue = credentials.issue ?? '未找到 Codex 凭据'
  }

  return { rateLimits, rateLimitSource, officialIssue, resetCredit }
}

function buildCodexQuotaIssues(
  local: LocalQuotaData | undefined,
  rateLimitSource: RateLimitSource,
  officialIssue: string | undefined
): string[] {
  const issues: string[] = []
  if (rateLimitSource !== 'official' && officialIssue) {
    issues.push(`官方额度不可用：${officialIssue}`)
  }
  if (local && rateLimitSource === 'none' && !local.sessionsPath) {
    issues.push('未找到 Codex sessions 目录')
  }
  if (rateLimitSource === 'local' && local?.filesScanned === 0) {
    issues.push('本地 sessions 中没有可解析的额度窗口')
  }

  return Array.from(new Set(issues)).slice(0, 6)
}

async function fetchOfficialRateLimits(
  headers: Record<string, string>,
  localRateLimits: UsageSnapshot['rateLimits']
): Promise<{ rateLimits?: UsageSnapshot['rateLimits']; issue?: string }> {
  try {
    const first = await requestOfficialRateLimits(headers)
    if (first && shouldRecheckOfficialRateLimits(first, localRateLimits)) {
      // 第一次显示"额度恢复"(usedPercent 下降),但官方接口在重置边界可能返回陈旧高值;
      // 延迟复查一次,逐窗口取较低 usedPercent,避免旧数据覆盖恢复值
      await new Promise((resolve) => setTimeout(resolve, OFFICIAL_QUOTA_RECHECK_DELAY_MS))
      const second = await requestOfficialRateLimits(headers)
      if (second) {
        return { rateLimits: pickLowerUsage(first, second) }
      }
    }
    return first !== undefined
      ? { rateLimits: first }
      : { issue: '官方接口未返回额度信息' }
  } catch (error) {
    return { issue: error instanceof Error ? error.message : String(error) }
  }
}

// 逐窗口取较低 usedPercent:recheck 第二次若返回更高值(陈旧反弹),保留第一次的恢复数据
function pickLowerUsage(
  first: UsageSnapshot['rateLimits'],
  second: UsageSnapshot['rateLimits']
): UsageSnapshot['rateLimits'] {
  const secondById = new Map(second.map((w) => [w.id, w]))
  return first.map((firstWindow) => {
    const secondWindow = secondById.get(firstWindow.id)
    if (!secondWindow) return firstWindow
    const a = firstWindow.usedPercent
    const b = secondWindow.usedPercent
    if (a === undefined) return secondWindow
    if (b === undefined) return firstWindow
    return b <= a ? secondWindow : firstWindow
  })
}

async function requestOfficialRateLimits(
  headers: Record<string, string>
): Promise<UsageSnapshot['rateLimits'] | undefined> {
  const response = await requestJson(OFFICIAL_CODEX_USAGE_URL, headers, OFFICIAL_QUOTA_TIMEOUT_MS)
  return parseOfficialRateLimits(response, new Date())
}

// 独立端点获取重置卡到期时间:
// GET /backend-api/wham/rate-limit-reset-credits
// 响应: { credits: [{ expires_at: "YYYY-MM-DDTHH:mm:ssZ" (RFC3339字符串) }, ...], available_count?: number }
// 取最近(最早)到期的一张返回;无可用卡或接口失败返回 undefined。
async function fetchOfficialResetCredit(
  headers: Record<string, string>
): Promise<UsageSnapshot['resetCredit'] | undefined> {
  const resetHeaders = {
    ...headers,
    Origin: 'https://chatgpt.com',
    Referer: 'https://chatgpt.com/'
  }
  const response = await requestJson(
    OFFICIAL_RESET_CREDITS_URL,
    resetHeaders,
    RESET_CREDIT_TIMEOUT_MS
  )
  return parseResetCredits(response)
}

function parseResetCredits(response: unknown): UsageSnapshot['resetCredit'] | undefined {
  const body = getRecord(response)
  const credits = Array.isArray(body?.credits) ? body.credits : undefined
  const availableCount = getNonNegativeNumber(body?.available_count ?? body?.availableCount)
  if (!credits || credits.length === 0) {
    // 没详情但有可用数量也无法显示到期时间
    return undefined
  }
  let earliestMs: number | undefined
  for (const entry of credits) {
    const record = getRecord(entry)
    if (!record) continue
    const expiresRaw = record.expires_at ?? record.expiresAt
    const expiresAt =
      typeof expiresRaw === 'string'
        ? parseRfc3339(expiresRaw)
        : typeof expiresRaw === 'number'
          ? normalizeEpochMs(expiresRaw)
          : undefined
    if (expiresAt === undefined) continue
    if (earliestMs === undefined || expiresAt < earliestMs) {
      earliestMs = expiresAt
    }
  }
  if (earliestMs === undefined) {
    return undefined
  }
  return {
    availableCount: availableCount ?? 1,
    expiresAt: new Date(earliestMs).toISOString()
  }
}

function parseRfc3339(value: string): number | undefined {
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : undefined
}

// 重置卡缓存:
// - 有卡且未到快到期时间,直接返回缓存,不打接口
// - 卡已到期或快到期,重新拉取下一张
// - 上次结果是空(无卡),24h 内不重试
// - 上次请求失败,30min 内用错误缓存(不显示)
async function getResetCreditWithCache(
  headers: Record<string, string>
): Promise<UsageSnapshot['resetCredit'] | undefined> {
  const now = Date.now()
  if (resetCreditCache) {
    const age = now - resetCreditCache.fetchedAtMs
    if (resetCreditCache.state === 'ok' && resetCreditCache.value) {
      const expiresAtMs = resetCreditCache.value.expiresAt
        ? Date.parse(resetCreditCache.value.expiresAt)
        : NaN
      const expired =
        Number.isFinite(expiresAtMs) &&
        expiresAtMs - now < RESET_CREDIT_REFRESH_BEFORE_EXPIRY_SECONDS * 1000
      if (!expired) {
        // 卡未到刷新窗口,直接用缓存
        return resetCreditCache.value
      }
    } else if (resetCreditCache.state === 'empty') {
      if (age < RESET_CREDIT_EMPTY_RETRY_MS) {
        return undefined
      }
    } else if (resetCreditCache.state === 'error') {
      if (age < RESET_CREDIT_ERROR_RETRY_MS) {
        return undefined
      }
    }
  }

  try {
    const value = await fetchOfficialResetCredit(headers)
    if (value) {
      resetCreditCache = { value, fetchedAtMs: Date.now(), state: 'ok' }
      return value
    }
    resetCreditCache = { value: undefined, fetchedAtMs: Date.now(), state: 'empty' }
    return undefined
  } catch {
    resetCreditCache = { value: undefined, fetchedAtMs: Date.now(), state: 'error' }
    // 请求失败时,如果之前有缓存值(比如卡还没到期),继续显示旧值比什么都不显示好
    return undefined
  }
}

export function shouldRecheckOfficialRateLimits(
  officialRateLimits: UsageSnapshot['rateLimits'],
  localRateLimits: UsageSnapshot['rateLimits']
): boolean {
  const localById = new Map(localRateLimits.map((windowState) => [windowState.id, windowState]))
  return (
    officialRateLimits.length > 0 &&
    officialRateLimits.length === localRateLimits.length &&
    officialRateLimits.every((officialWindow) => {
      const localWindow = localById.get(officialWindow.id)
      return (
        officialWindow.usedPercent !== undefined &&
        localWindow?.usedPercent !== undefined &&
        officialWindow.usedPercent < localWindow.usedPercent
      )
    })
  )
}

export function parseOfficialDispatchResetAts(
  response: unknown
): Record<string, number> | null | undefined {
  const body = getRecord(response)
  const rateLimit = getRecord(body?.rate_limit ?? body?.rateLimit)
  if (!rateLimit) {
    return undefined
  }

  const result: Record<string, number> = {}
  for (const [windowId, keys] of [
    ['primary', ['primary_window', 'primaryWindow']],
    ['secondary', ['secondary_window', 'secondaryWindow']]
  ] as const) {
    const windowState = getRecord(rateLimit[keys[0]] ?? rateLimit[keys[1]])
    const resetAt = getNonNegativeNumber(
      windowState?.reset_at ?? windowState?.resetAt ?? windowState?.resets_at ?? windowState?.resetsAt
    )
    if (resetAt !== undefined) {
      result[windowId] = resetAt
    }
  }
  return Object.keys(result).length > 0 ? result : null
}

export function areOfficialDispatchResetAtsStable(
  first: Record<string, number>,
  second: Record<string, number>,
  toleranceSeconds: number
): boolean {
  const keys = Object.keys(first)
  if (
    keys.length === 0 ||
    keys.length !== Object.keys(second).length ||
    !Number.isFinite(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    return false
  }
  return keys.every((key) => {
    const firstResetAt = first[key]
    const secondResetAt = second[key]
    return (
      Number.isFinite(firstResetAt) &&
      Number.isFinite(secondResetAt) &&
      Math.abs(firstResetAt - secondResetAt) <= toleranceSeconds
    )
  })
}

function buildOfficialHeaders(credentials: {
  accessToken: string
  accountId?: string
}): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credentials.accessToken}`,
    'User-Agent': 'codex-cli',
    Accept: 'application/json'
  }

  if (credentials.accountId) {
    headers['ChatGPT-Account-Id'] = credentials.accountId
  }

  return headers
}

export async function readOfficialCodexCredentials(): Promise<CredentialLookup> {
  const authPath = resolveCodexAuthPath()

  try {
    const content = await fs.readFile(authPath, 'utf8')
    const auth = parseJsonObject(content)
    if (!auth) {
      return { canRefresh: false, mode: 'none', issue: 'Codex auth.json 不是有效 JSON' }
    }

    const mode = getString(auth.auth_mode ?? auth.authMode)
    const tokens = getRecord(auth.tokens)

    // Codex API Key 模式:key 存顶层 OPENAI_API_KEY(大写),auth_mode 可能缺失未标注。
    // 只要找到 API Key 就判为 api 模式;无 key 时按 auth_mode 判 chatgpt。
    const apiKey = getString(
      auth.OPENAI_API_KEY ?? tokens?.api_key ?? tokens?.apiKey ?? auth.api_key ?? auth.apiKey
    )
    if (apiKey) {
      return { canRefresh: true, mode: 'api', apiKey }
    }

    if (mode !== 'chatgpt') {
      return { canRefresh: false, mode: 'none', issue: 'Codex 未识别登录模式' }
    }

    const accessToken = getString(tokens?.access_token ?? tokens?.accessToken)
    if (!accessToken) {
      return { canRefresh: false, mode: 'none', issue: 'Codex auth.json 缺少 access_token' }
    }

    return {
      canRefresh: true,
      mode: 'chatgpt',
      accessToken,
      accountId: getString(tokens?.account_id ?? tokens?.accountId)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { canRefresh: true, mode: 'api' }
    }
    return { canRefresh: false, mode: 'none', issue: '无法读取 Codex auth.json' }
  }
}

async function requestJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<unknown> {
  // 优先用 Electron net 模块(Chromium 网络栈,自动走系统代理、HTTP/2、会话);
  // 测试环境下 electron 不可用,回落到全局 fetch(不发送真实请求也不会被测试调用到)。
  const fetchImpl = resolveFetchImplementation()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'follow'
    })
    if (response.status === 401 || response.status === 403) {
      throw new Error(`官方额度接口鉴权失败 HTTP ${response.status}`)
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`官方额度接口返回 HTTP ${response.status}`)
    }
    const text = await response.text()
    return text.trim().length > 0 ? JSON.parse(text) : {}
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('官方额度接口请求超时')
    }
    throw error instanceof Error ? error : new Error(String(error))
  } finally {
    clearTimeout(timer)
  }
}

function resolveFetchImplementation(): typeof fetch {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as typeof import('electron') | undefined
    const netFetch = electron?.net?.fetch
    if (electron && typeof netFetch === 'function') {
      return netFetch.bind(electron.net) as unknown as typeof fetch
    }
  } catch {
    // not in electron environment (e.g. tests)
  }
  if (typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis)
  }
  throw new Error('No HTTP client available')
}

export function parseOfficialRateLimits(
  response: unknown,
  observedAt: Date
): UsageSnapshot['rateLimits'] | undefined {
  const body = getRecord(response)
  const rateLimit = getRecord(body?.rate_limit ?? body?.rateLimit)
  if (!rateLimit) {
    return undefined
  }

  const windows = getOfficialWindowEntries(rateLimit)
    .map(([id, record]) => createOfficialRateLimitWindow(id, record, observedAt))
    .filter((windowState): windowState is RateLimitWindowSnapshot => windowState !== undefined)
  return windows.length > 0 ? windows : undefined
}

function createOfficialRateLimitWindow(
  id: string,
  record: Record<string, unknown> | undefined,
  observedAt: Date
): RateLimitWindowSnapshot | undefined {  if (!record) {
    return undefined
  }

  const limitWindowSeconds = getNonNegativeNumber(
    record.limit_window_seconds ?? record.limitWindowSeconds
  )
  const usedPercent = getNonNegativeNumber(record.used_percent ?? record.usedPercent)
  const resetsAtMs = normalizeEpochMs(
    record.reset_at ?? record.resetAt ?? record.resets_at ?? record.resetsAt
  )
  const resetsInSeconds = getNonNegativeNumber(
    record.resets_in_seconds ??
      record.reset_in_seconds ??
      record.resetsInSeconds ??
      record.resetInSeconds
  )

  if (usedPercent === undefined && resetsAtMs === undefined && resetsInSeconds === undefined) {
    return undefined
  }

  return createRateLimitWindow(
    id,
    {
      windowMinutes: limitWindowSeconds !== undefined ? limitWindowSeconds / 60 : undefined,
      usedPercent,
      resetsAtMs,
      resetsInSeconds
    },
    observedAt,
    true
  )
}

export function resolveCodexAuthPath(): string {
  return path.join(resolveCodexConfigDir(), 'auth.json')
}

function resolveCodexConfigDir(): string {
  const codexHome = process.env.CODEX_HOME?.trim()
  return codexHome ? path.resolve(expandHome(codexHome)) : path.join(os.homedir(), '.codex')
}

export function resolveSessionPaths(): string[] {
  const paths: string[] = []
  const codexHome = process.env.CODEX_HOME?.trim()

  if (codexHome) {
    const home = path.resolve(expandHome(codexHome))
    paths.push(path.join(home, SESSION_SUBDIR))
    paths.push(path.join(home, SESSION_ARCHIVE_SUBDIR))
  }

  paths.push(path.join(os.homedir(), '.codex', SESSION_SUBDIR))
  paths.push(path.join(os.homedir(), '.codex', SESSION_ARCHIVE_SUBDIR))
  return Array.from(new Set(paths))
}

function expandHome(value: string): string {
  if (value === '~') {
    return os.homedir()
  }
  if (value.startsWith(`~${path.sep}`) || value.startsWith('~/')) {
    return path.join(os.homedir(), value.slice(2))
  }
  return value
}

export async function collectJsonlFiles(
  root: string,
  maxEntries: number
): Promise<JsonlFileEntry[]> {
  const entries: JsonlFileEntry[] = []
  await collectJsonlFilesInto(root, entries, maxEntries)
  return entries
}

async function collectJsonlFilesInto(
  root: string,
  entries: JsonlFileEntry[],
  maxEntries: number
): Promise<void> {
  if (entries.length >= maxEntries) {
    return
  }

  let dirents: Dirent[]
  try {
    dirents = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return
  }

  const sortedDirents = dirents.sort((left, right) => {
    const leftDir = left.isDirectory() ? 1 : 0
    const rightDir = right.isDirectory() ? 1 : 0
    if (leftDir !== rightDir) {
      return rightDir - leftDir
    }
    return right.name.localeCompare(left.name)
  })

  for (const dirent of sortedDirents) {
    if (entries.length >= maxEntries) {
      return
    }

    const fullPath = path.join(root, dirent.name)
    if (dirent.isDirectory()) {
      await collectJsonlFilesInto(fullPath, entries, maxEntries)
      continue
    }

    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) {
      continue
    }

    try {
      const stat = await fs.stat(fullPath)
      entries.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, size: stat.size })
    } catch {
      continue
    }
  }
}

// —— 额度快照读取:尾部优先 + 指纹缓存 ——
// 原实现每轮刷新(默认 30s)对 top-80 文件全量 readFile + 全行 JSON.parse,
// 为减少主进程解析与分配开销,采用两个降本手段:
// 1) 尾部读:token_count 快照通常出现在会话最近事件中,只读末尾 TAIL_READ_BYTES;
//    尾部无完整有效快照时回退全量读。单文件始终取最后一条有效记录,不取最大时间戳。
// 2) 指纹缓存:(mtimeMs, size) 未变的文件直接复用上次结果,零 IO
interface RateLimitSnapshotCacheEntry {
  mtimeMs: number
  size: number
  snapshot: RateLimitSnapshot | undefined
}

const rateLimitSnapshotCache = new Map<string, RateLimitSnapshotCacheEntry>()
let rateLimitSnapshotCacheRevision = 0
// 4MB 是读取预算,不是单行长度上限；超长行可能需要一次尾读后再全读。
const TAIL_READ_BYTES = 4 * 1024 * 1024

function pruneRateLimitSnapshotCache(files: JsonlFileEntry[], revision: number): void {
  if (revision !== rateLimitSnapshotCacheRevision) return
  const activePaths = new Set(files.map((entry) => entry.filePath))
  for (const filePath of rateLimitSnapshotCache.keys()) {
    if (!activePaths.has(filePath)) rateLimitSnapshotCache.delete(filePath)
  }
}

function cacheRateLimitSnapshot(
  filePath: string,
  entry: RateLimitSnapshotCacheEntry,
  revision: number
): void {
  if (revision !== rateLimitSnapshotCacheRevision) return
  rateLimitSnapshotCache.delete(filePath)
  rateLimitSnapshotCache.set(filePath, entry)
  while (rateLimitSnapshotCache.size > RATE_LIMIT_SNAPSHOT_CACHE_LIMIT) {
    const oldestPath = rateLimitSnapshotCache.keys().next().value
    if (oldestPath === undefined) return
    rateLimitSnapshotCache.delete(oldestPath)
  }
}

async function readCachedRateLimitSnapshot(
  entry: JsonlFileEntry,
  revision: number
): Promise<RateLimitSnapshot | undefined> {
  const cached = rateLimitSnapshotCache.get(entry.filePath)
  if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) {
    rateLimitSnapshotCache.delete(entry.filePath)
    rateLimitSnapshotCache.set(entry.filePath, cached)
    return cached.snapshot
  }
  // 未命中/指纹变化:读文件(内部会回填缓存);旧调用方无 size 时 mtime 相同也放行读
  if (revision === rateLimitSnapshotCacheRevision) {
    rateLimitSnapshotCache.delete(entry.filePath)
  }
  return readRateLimitSnapshot(entry.filePath, revision)
}

export function readLatestRateLimitSnapshot(
  filePath: string
): Promise<RateLimitSnapshot | undefined> {
  // 直接读取也可能与旧读取交错，旧结果只返回给原调用方。
  return readRateLimitSnapshot(filePath, ++rateLimitSnapshotCacheRevision)
}

async function readRateLimitSnapshot(
  filePath: string,
  cacheRevision: number
): Promise<RateLimitSnapshot | undefined> {
  const cachedAtStart = rateLimitSnapshotCache.get(filePath)
  try {
    const stat = await fs.stat(filePath)
    const content =
      stat.size > TAIL_READ_BYTES
        ? await readTail(filePath, stat.size)
        : await fs.readFile(filePath, 'utf8')
    let snapshot = extractLatestRateLimitSnapshot(content)
    // 尾部没有完整有效快照(可能位于前段或跨越读取边界),全读保留原有语义。
    if (!snapshot && stat.size > TAIL_READ_BYTES) {
      snapshot = extractLatestRateLimitSnapshot(await fs.readFile(filePath, 'utf8'))
    }
    cacheRateLimitSnapshot(
      filePath,
      { mtimeMs: stat.mtimeMs, size: stat.size, snapshot },
      cacheRevision
    )
    return snapshot
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' &&
      cacheRevision === rateLimitSnapshotCacheRevision &&
      rateLimitSnapshotCache.get(filePath) === cachedAtStart
    ) {
      rateLimitSnapshotCache.delete(filePath)
    }
    return undefined
  }
}

async function readTail(filePath: string, fileSize: number): Promise<string> {
  const handle = await fs.open(filePath, 'r')
  try {
    const length = Math.min(TAIL_READ_BYTES, fileSize)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, fileSize - length)
    // 从首个换行截起,避免行首半行被当独立 JSON 解析
    const text = buffer.toString('utf8')
    const firstNewline = text.indexOf('\n')
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
  } finally {
    await handle.close()
  }
}

// 与原全读实现一致：按文件顺序取最后一条有效记录，时间戳只用于跨文件比较。
export function extractLatestRateLimitSnapshot(content: string): RateLimitSnapshot | undefined {
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0)
  let latestSnapshot: RateLimitSnapshot | undefined

  for (const rawLine of lines) {
    const parsed = parseJsonObject(rawLine)
    if (!parsed) {
      continue
    }

    const entryType = getString(parsed.type)
    const payload = getRecord(parsed.payload)
    if (entryType !== 'event_msg' || !payload || getString(payload.type) !== 'token_count') {
      continue
    }

    const rateLimits = getRecord(payload.rate_limits)
    const timestamp = parseTimestamp(parsed)
    if (!rateLimits || !timestamp) {
      continue
    }

    latestSnapshot = {
      timestamp,
      primary: normalizeRateLimit(getRecord(rateLimits.primary)),
      secondary: normalizeRateLimit(getRecord(rateLimits.secondary))
    }
  }

  return latestSnapshot
}

function normalizeRateLimit(record: Record<string, unknown> | undefined): RawRateLimit | undefined {
  if (!record) {
    return undefined
  }

  const windowMinutes = getNonNegativeNumber(record.window_minutes ?? record.windowMinutes)
  const usedPercent = getNonNegativeNumber(record.used_percent ?? record.usedPercent)
  const resetsInSeconds = getNonNegativeNumber(
    record.resets_in_seconds ?? record.reset_in_seconds ?? record.resetsInSeconds
  )
  const resetsAtMs = normalizeEpochMs(
    record.resets_at ?? record.reset_at ?? record.resetsAt ?? record.resetAt
  )

  if (
    windowMinutes === undefined &&
    usedPercent === undefined &&
    resetsInSeconds === undefined &&
    resetsAtMs === undefined
  ) {
    return undefined
  }

  return { windowMinutes, usedPercent, resetsInSeconds, resetsAtMs }
}

function toRateLimits(snapshot: RateLimitSnapshot | undefined): UsageSnapshot['rateLimits'] {
  if (!snapshot) {
    return []
  }

  return [
    snapshot.primary
      ? createRateLimitWindow('primary', snapshot.primary, snapshot.timestamp)
      : undefined,
    snapshot.secondary
      ? createRateLimitWindow('secondary', snapshot.secondary, snapshot.timestamp)
      : undefined
  ].filter((windowState): windowState is RateLimitWindowSnapshot => windowState !== undefined)
}

function createRateLimitWindow(
  id: string,
  raw: RawRateLimit,
  snapshotTime: Date,
  preserveExpiredUsage = false
): RateLimitWindowSnapshot {
  const now = Date.now()
  const resetsAt =
    raw.resetsAtMs !== undefined
      ? new Date(raw.resetsAtMs)
      : raw.resetsInSeconds !== undefined
        ? new Date(snapshotTime.getTime() + raw.resetsInSeconds * 1000)
        : undefined
  const hasExpired = resetsAt !== undefined && resetsAt.getTime() <= now
  // 官方快照的 used_percent 用于判断重置后是否已有其他请求;本地旧日志仍需归零避免展示陈旧额度。
  const usedPercent =
    hasExpired && !preserveExpiredUsage ? 0 : clampPercent(raw.usedPercent)
  const remainingPercent = usedPercent === undefined ? undefined : clampPercent(100 - usedPercent)
  const resetsInSeconds =
    resetsAt === undefined ? undefined : Math.max(0, Math.floor((resetsAt.getTime() - now) / 1000))

  return {
    id,
    label: resolveWindowLabel(id, raw.windowMinutes),
    windowMinutes: raw.windowMinutes,
    usedPercent,
    remainingPercent,
    resetsAt: resetsAt?.toISOString(),
    resetsInSeconds,
    observedAt: snapshotTime.toISOString()
  }
}

export function resolveWindowLabel(id: string, windowMinutes: number | undefined): string {
  if (windowMinutes === undefined) {
    return id
  }
  if (windowMinutes >= 1440) {
    return `${Math.round(windowMinutes / 1440)}d`
  }
  if (windowMinutes >= 60) {
    return `${Math.round(windowMinutes / 60)}h`
  }
  return `${Math.round(windowMinutes)}m`
}

function resolveSourceHost(rateLimitSource: RateLimitSource): string {
  if (rateLimitSource === 'official') {
    return 'chatgpt.com'
  }
  if (rateLimitSource === 'local') {
    return 'sessions JSONL'
  }
  return 'No data'
}

export function parseJsonObject(value: string): Record<string, unknown> | undefined {
  try {
    return getRecord(JSON.parse(value))
  } catch {
    return undefined
  }
}

export function parseTimestamp(record: Record<string, unknown>): Date | undefined {
  const value = getString(record.timestamp ?? record.time ?? record.created_at ?? record.createdAt)
  if (!value) {
    return undefined
  }

  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

function normalizeEpochMs(value: unknown): number | undefined {
  const raw = getNonNegativeNumber(value)
  if (raw === undefined) {
    return undefined
  }

  return raw >= 1_000_000_000_000 ? raw : raw * 1000
}

function clampPercent(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) {
    return undefined
  }

  return Math.max(0, Math.min(100, value))
}

function hasRateLimits(rateLimits: UsageSnapshot['rateLimits']): boolean {
  return rateLimits.length > 0
}

function getOfficialWindowEntries(
  rateLimit: Record<string, unknown>
): Array<[string, Record<string, unknown>]> {
  const windows = new Map<string, Record<string, unknown>>()
  for (const [key, value] of Object.entries(rateLimit)) {
    const suffix = key.endsWith('_window') ? '_window' : key.endsWith('Window') ? 'Window' : ''
    const windowState = suffix ? getRecord(value) : undefined
    if (windowState) {
      windows.set(key.slice(0, -suffix.length), windowState)
    }
  }
  return Array.from(windows.entries())
}

export function getRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function getNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  return undefined
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}
