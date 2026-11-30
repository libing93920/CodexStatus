import { promises as fs } from 'node:fs'
import { collectJsonlFiles, resolveSessionPaths } from './quota.ts'
import type { JsonlFileEntry } from './quota.ts'
import type {
  AgentId,
  ModelUsage,
  TokenUsageDay,
  TokenUsageOverview,
  UsageWindow
} from '../../shared/capsule'
import {
  listClaudeFiles,
  parseClaudeFile,
  scanOpenCodeEvents,
  OPENCODE_SCAN_WINDOW_MS,
  type UsageEvent
} from './agents.ts'
import {
  appendAntigravityUsageEvents,
  listAntigravityTranscripts,
  pruneAntigravityUsageFile,
  readAntigravityUsageFile,
  sameTranscriptVersion,
  type AntigravityTranscript,
  type AntigravityUsageFile,
  type AntigravityUsageStep
} from './antigravity-usage.ts'
import { computeCost, normalizeModel } from './rate.ts'
import { mergeRetainedCodex, mergeRetainedOpenCode, readRetainedUsage } from './usage-retention.ts'
import {
  dedupParsedFiles,
  parseSessionFileIncremental,
  type ParsedFile,
  type SessionParserState,
  type TokenDelta
} from './codex-session-parser.ts'

export { buildCodexDelta, dedupParsedFiles } from './codex-session-parser.ts'
export type { ParsedFile } from './codex-session-parser.ts'

// 展示窗口最大天数;buildSeries 按此取日期序列,事件层过滤由日期序列完成(对齐 cc-switch 查询层过滤)
const CACHE_TTL_MS = 60_000
// 增量缓存兜底:距上次全量重扫超过该时长强制全量对账,消除 mtime 不可靠导致的累计偏差
const FULL_RESCAN_INTERVAL_MS = 24 * 60 * 60 * 1000

/** 单个本地自然日的累计 */
type Accum = TokenDelta & { cost: number }

type DayMap = Map<string, Accum>

/** 单个文件的上次解析产物，保留增量读取或去重所需的信息。 */
type FileState =
  | {
      kind: 'codex'
      mtimeMs: number
      size: number
      parser: SessionParserState
    }
  | { kind: 'claude'; mtimeMs: number; events: UsageEvent[] }
  | ({ kind: 'antigravity' } & AntigravityUsageFile)

interface CacheEntry extends IncrementalScanResult {
  generation: number
  fetchedAtMs: number
  /** 最近一次全量重扫时间戳;距上次超过 FULL_RESCAN_INTERVAL_MS 强制全量对账 */
  fullScannedAtMs: number
}

/** 一次扫描的产物:按天聚合 + 事件级明细 */
interface ScannedData {
  days: DayMap
  events: UsageEvent[]
  antigravityCutoffMs?: number
}

/** 一次扫描的完整产物:在 ScannedData 基础上附带文件级增量状态 */
interface IncrementalScanResult extends ScannedData {
  files: Map<string, FileState>
}

// 每工具独立缓存，团队榜汇总时互不覆盖。
const cacheByAgent = new Map<AgentId, CacheEntry>()
// 并发去重:同一 agent 的并发扫描复用同一 Promise,避免 3 窗口并行拉取时重复扫描
const inflightByAgent = new Map<
  AgentId,
  { generation: number; antigravityCutoffMs?: number; promise: Promise<ScannedData> }
>()
let usageCacheGeneration = 0
let scanRevision = 0
type AgentTokenTotals = Partial<Record<UsageWindow, Partial<Record<AgentId, number>>>>
let publishedUsage:
  | {
      scanRevision: number
      day: string
      tokens: AgentTokenTotals
      costs: Partial<Record<UsageWindow, number>>
    }
  | undefined

/**
 * 获取 1/7/30 天 token 用量与估算花费。
 * 数据现算现得:扫描近 30 天 sessions JSONL,按"相邻事件 total 差值"归因到本地自然日。
 */
export async function getTokenUsage(
  agentId: AgentId,
  window: UsageWindow
): Promise<TokenUsageOverview> {
  const { usage, readAtMs } = await loadUsageDetail(agentId)
  const readAt = new Date(readAtMs)
  const today = toLocalDayKey(readAt)
  const series = buildSeries(usage.days, window, today)
  const totals = computeTotals(series)
  return {
    available: totals.total > 0,
    generatedAt: readAt.toISOString(),
    days: series,
    totals,
    models: aggregateModels(usage.events, windowStartMs(window, today), readAtMs)
  }
}

/**
 * 自定义起止时间(毫秒)区间内的 token 用量与估算花费。
 * 在去重后的事件级明细上按 [startMs, endMs) 切片累加,边界精确到毫秒;
 * 区间超出扫描窗口(30 天)的部分自然取不到数据。
 */
export async function getTokenUsageRange(
  agentId: AgentId,
  startMs: number,
  endMs: number
): Promise<TokenUsageOverview> {
  const { usage, readAtMs } = await loadUsageDetail(agentId)
  const acc: Accum = { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, cost: 0 }
  for (const event of usage.events) {
    if (event.ts >= startMs && event.ts < endMs) {
      acc.input += event.tokens.input
      acc.cachedInput += event.tokens.cachedInput
      acc.output += event.tokens.output
      acc.reasoning += event.tokens.reasoning
      acc.total += event.tokens.input + event.tokens.output
      acc.cost += event.costUsd ?? computeCost(event.tokens, event.model)
    }
  }
  acc.cost = Math.round(acc.cost * 10000) / 10000
  const day: TokenUsageDay = {
    date: toLocalDayKey(new Date(startMs)),
    input: acc.input,
    cachedInput: acc.cachedInput,
    output: acc.output,
    reasoning: acc.reasoning,
    cost: acc.cost
  }
  return {
    available: acc.total > 0,
    generatedAt: new Date(readAtMs).toISOString(),
    days: [day],
    totals: {
      input: acc.input,
      cachedInput: acc.cachedInput,
      output: acc.output,
      reasoning: acc.reasoning,
      total: acc.total,
      cost: acc.cost
    },
    models: aggregateModels(usage.events, startMs, endMs)
  }
}

/** 同步返回每窗口每工具 token 总数(团队榜分段用);从未算过则 undefined */
export function getCachedAgentTokenTotals(): AgentTokenTotals | undefined {
  return publishedUsage?.tokens
}

/** 同步返回每窗口各工具的 Token 合计，从未算过时返回 undefined。 */
export function getCachedTokenTotals(): Partial<Record<UsageWindow, number>> | undefined {
  const agentTotals = getCachedAgentTokenTotals()
  if (!agentTotals) {
    return undefined
  }
  const totals: Partial<Record<UsageWindow, number>> = {}
  for (const [window, agents] of Object.entries(agentTotals)) {
    totals[window as UsageWindow] = Object.values(agents).reduce(
      (total, tokens) => total + (tokens ?? 0),
      0
    )
  }
  return totals
}

/** 同步返回每窗口估算花费总额(USD);从未算过则 undefined */
export function getCachedCostTotals(): Partial<Record<UsageWindow, number>> | undefined {
  return publishedUsage?.costs
}

/** 清空所有用量缓存。 */
export function invalidateUsageCache(): void {
  expireUsageCache()
  cacheByAgent.clear()
  publishedUsage = undefined
}

/** 切换工具时重新检查文件，同时保留可供排行使用的最近成功结果。 */
export function expireUsageCache({
  releaseAntigravity = false
}: { releaseAntigravity?: boolean } = {}): void {
  usageCacheGeneration += 1
  if (releaseAntigravity && cacheByAgent.delete('antigravity')) {
    scanRevision += 1
    publishUsageTotals(Date.now())
  }
}

const ALL_AGENTS: readonly AgentId[] = ['codex', 'claude', 'opencode', 'antigravity']
const ALL_WINDOWS: readonly UsageWindow[] = ['1d', '7d', '30d']

/** 缓存每工具每窗口的 Token 和已有费用汇总，供团队榜排名和分段。 */
export async function warmAllAgentUsageTotals({
  includeAntigravity = true,
  recheckAntigravity = false
}: {
  includeAntigravity?: boolean
  recheckAntigravity?: boolean
} = {}): Promise<AgentTokenTotals | undefined> {
  const generation = usageCacheGeneration
  for (const agentId of ALL_AGENTS) {
    if (agentId === 'antigravity' && !includeAntigravity) continue
    const recheck = recheckAntigravity && agentId === 'antigravity'
    await loadScanned(agentId, recheck).catch(() => undefined)
    if (generation !== usageCacheGeneration) return undefined
  }
  return publishUsageTotals(Date.now())
}

async function loadUsageDetail(
  agentId: AgentId
): Promise<{ usage: ScannedData; readAtMs: number }> {
  const generation = usageCacheGeneration
  let usage = await loadScanned(agentId)
  let readAtMs = Date.now()
  if (
    generation === usageCacheGeneration &&
    usage.antigravityCutoffMs !== undefined &&
    antigravityUsageCutoffAt(readAtMs) < usage.antigravityCutoffMs
  ) {
    // 读取期间跨日回拨会扩大窗口，只补读一次，保留读取失败时的旧结果。
    usage = await loadScanned(agentId)
    readAtMs = Date.now()
  }
  if (generation === usageCacheGeneration) publishUsageTotals(readAtMs)
  return { usage, readAtMs }
}

function publishUsageTotals(readAtMs: number): AgentTokenTotals {
  const day = toLocalDayKey(new Date(readAtMs))
  const previous = publishedUsage
  if (previous?.scanRevision === scanRevision && previous.day === day) {
    return previous.tokens
  }
  const tokens: AgentTokenTotals = {}
  const costs: Partial<Record<UsageWindow, number>> = {}
  for (const agentId of ALL_AGENTS) {
    const usage = cacheByAgent.get(agentId)
    if (!usage) continue
    for (const window of ALL_WINDOWS) {
      const summary = computeTotals(buildSeries(usage.days, window, day))
      const byAgent = (tokens[window] ??= {})
      byAgent[agentId] = summary.total
      costs[window] = roundCost((costs[window] ?? 0) + summary.cost)
    }
  }
  if (
    previous &&
    ALL_WINDOWS.every(
      (window) =>
        previous.costs[window] === costs[window] &&
        ALL_AGENTS.every(
          (agentId) => previous.tokens[window]?.[agentId] === tokens[window]?.[agentId]
        )
    )
  ) {
    previous.scanRevision = scanRevision
    previous.day = day
    return previous.tokens
  }
  publishedUsage = { scanRevision, day, tokens, costs }
  return tokens
}

// 自动刷新复用近期的聚合结果。显式重查仍可复用指纹未变的文件。
async function loadScanned(agentId: AgentId, recheck = false): Promise<ScannedData> {
  const now = Date.now()
  const generation = usageCacheGeneration
  const antigravityCutoffMs = agentId === 'antigravity' ? antigravityUsageCutoffAt(now) : undefined
  const cached = cacheByAgent.get(agentId)
  if (
    !recheck &&
    cached?.generation === generation &&
    now >= cached.fetchedAtMs &&
    now - cached.fetchedAtMs < CACHE_TTL_MS &&
    cached.antigravityCutoffMs === antigravityCutoffMs
  ) {
    return cached
  }
  const existing = inflightByAgent.get(agentId)
  if (existing) {
    if (
      !recheck &&
      existing.generation === generation &&
      existing.antigravityCutoffMs === antigravityCutoffMs
    ) {
      return existing.promise
    }
    // 新时间窗或重查需要等待同来源的当前扫描结束。
    await existing.promise.catch(() => undefined)
    if (generation !== usageCacheGeneration) throw new Error('用量请求已失效')
    return loadScanned(agentId, recheck)
  }
  const promise = (async () => {
    try {
      // 手动重查和定期核对不依赖追加判定，能纠正文件中段的就地修改。
      const forceFull =
        (agentId === 'antigravity' && recheck) ||
        (cached !== undefined && now - cached.fullScannedAtMs >= FULL_RESCAN_INTERVAL_MS)
      const previous = forceFull ? undefined : cached
      const scanned =
        antigravityCutoffMs === undefined
          ? await scanIncrementally(agentId, previous?.files)
          : await incrementalScanAntigravity(previous, antigravityCutoffMs)
      if (generation === usageCacheGeneration) {
        if (cached === scanned) {
          cached.generation = generation
          cached.fetchedAtMs = now
        } else {
          cacheByAgent.set(agentId, {
            ...scanned,
            generation,
            fetchedAtMs: now,
            fullScannedAtMs: forceFull ? now : (cached?.fullScannedAtMs ?? now)
          })
          scanRevision += 1
        }
      }
      return {
        days: scanned.days,
        events: scanned.events,
        antigravityCutoffMs: scanned.antigravityCutoffMs
      }
    } catch (error) {
      if (!cached || cacheByAgent.get(agentId) !== cached) throw error
      // 明细和排行都沿用最近成功的结果，下一次刷新仍需尝试读取。
      cached.fetchedAtMs = Number.NEGATIVE_INFINITY
      return cached
    } finally {
      inflightByAgent.delete(agentId)
    }
  })()
  inflightByAgent.set(agentId, { generation, antigravityCutoffMs, promise })
  return promise
}

// —— 用量扫描:按 agentId 分派 ——
// 统一产出 UsageEvent[] 后,由 aggregateDays 归桶 + 计费。
async function scanIncrementally(
  agentId: AgentId,
  prevFiles: Map<string, FileState> | undefined
): Promise<IncrementalScanResult> {
  if (agentId === 'codex') {
    return incrementalScanCodex(prevFiles)
  }
  if (agentId === 'claude') {
    return incrementalScanClaude(prevFiles)
  }
  if (agentId !== 'opencode') throw new Error(`不支持的用量来源：${agentId}`)
  const cutoffMs = Date.now() - OPENCODE_SCAN_WINDOW_MS
  const live = await scanOpenCodeEvents(cutoffMs)
  const retained = await readRetainedUsage('opencode')
  const retainedEvents = retained.flatMap((source) => source.events ?? [])
  const events = mergeRetainedOpenCode(live, retainedEvents, cutoffMs)
  return { days: aggregateDays(events), events, files: new Map() }
}

async function incrementalScanAntigravity(
  previous: IncrementalScanResult | undefined,
  cutoffMs: number
): Promise<IncrementalScanResult> {
  const entries = await listAntigravityTranscripts(cutoffMs)
  if (
    previous?.antigravityCutoffMs === cutoffMs &&
    haveSameAntigravityTranscripts(entries, previous.files)
  ) {
    return previous
  }
  // 时钟或时区回退时，需要重新解析此前被日期窗口排除的记录。
  const prevFiles =
    previous?.antigravityCutoffMs !== undefined && previous.antigravityCutoffMs <= cutoffMs
      ? previous.files
      : undefined
  const cutoffAdvanced = prevFiles !== undefined && previous?.antigravityCutoffMs !== cutoffMs
  const files = new Map<string, FileState>()
  const bySession = new Map<string, Array<ReadonlyMap<number, AntigravityUsageStep>>>()
  for (const entry of entries) {
    const cached = prevFiles?.get(entry.filePath)
    const prev =
      cached?.kind === 'antigravity' && cached.sessionId === entry.sessionId ? cached : undefined
    const loaded =
      prev && sameTranscriptVersion(prev, entry)
        ? prev
        : await readAntigravityUsageFile(entry, cutoffMs, prev)
    if (!loaded || files.has(loaded.filePath)) continue
    const file = prev && cutoffAdvanced ? pruneAntigravityUsageFile(loaded, cutoffMs) : loaded
    files.set(file.filePath, { ...file, kind: 'antigravity' })
    const sources = bySession.get(file.sessionId)
    if (sources) sources.push(file.steps)
    else bySession.set(file.sessionId, [file.steps])
  }
  const events: UsageEvent[] = []
  for (const sources of bySession.values()) {
    const steps = sources.length === 1 ? sources[0] : mergeAntigravitySteps(sources, cutoffMs)
    appendAntigravityUsageEvents(steps, cutoffMs, events)
  }
  return { days: aggregateDays(events), events, files, antigravityCutoffMs: cutoffMs }
}

function haveSameAntigravityTranscripts(
  entries: AntigravityTranscript[],
  previous: Map<string, FileState>
): boolean {
  if (entries.length !== previous.size) return false
  // 不同来源的顺序决定重复步骤的优先级。
  const versions = previous.values()
  return entries.every((entry) => {
    const cached = versions.next().value
    return (
      cached?.kind === 'antigravity' &&
      cached.filePath === entry.filePath &&
      cached.sessionId === entry.sessionId &&
      sameTranscriptVersion(cached, entry)
    )
  })
}

function mergeAntigravitySteps(
  sources: ReadonlyMap<number, AntigravityUsageStep>[],
  cutoffMs: number
): Map<number, AntigravityUsageStep> {
  const merged = new Map<number, AntigravityUsageStep>()
  for (const steps of sources) {
    for (const [index, step] of steps) {
      const isUsage = typeof step !== 'string'
      if (isUsage && step.ts < cutoffMs) continue
      const previous = merged.get(index)
      // 保留首条完成记录，模型选择可补齐另一个副本的后续步骤。
      if (previous === undefined || (typeof previous === 'string' && isUsage))
        merged.set(index, step)
    }
  }
  return merged
}

// Claude 增量扫描:按 mtime diff 只重扫变化/新增文件,未变化文件复用上次事件(无跨文件去重)
async function incrementalScanClaude(
  prevFiles: Map<string, FileState> | undefined
): Promise<IncrementalScanResult> {
  const entries = await listClaudeFiles()
  const files = new Map<string, FileState>()
  const events: UsageEvent[] = []
  for (const entry of entries) {
    const prev = prevFiles?.get(entry.filePath)
    if (prev?.kind === 'claude' && prev.mtimeMs === entry.mtimeMs) {
      files.set(entry.filePath, prev)
      events.push(...prev.events)
      continue
    }
    const fileEvents = await parseClaudeFile(entry.filePath)
    files.set(entry.filePath, { kind: 'claude', mtimeMs: entry.mtimeMs, events: fileEvents })
    events.push(...fileEvents)
  }
  // Claude 会跨文件重复同一 message.id(续会话/会话副本),按 id 全局只留 usage 更大的代表
  const retained = await readRetainedUsage('claude')
  events.push(...retained.flatMap((source) => source.events ?? []))
  const deduped = dedupClaudeEvents(events)
  return { days: aggregateDays(deduped), events: deduped, files }
}

// Claude 全局去重:同一 message.id 保留 usage(输出)更大的代表,无 id 事件直接保留
export function dedupClaudeEvents(events: UsageEvent[]): UsageEvent[] {
  const best = new Map<string, UsageEvent>()
  const out: UsageEvent[] = []
  for (const event of events) {
    if (event.messageId !== undefined) {
      const prev = best.get(event.messageId)
      if (prev && prev.tokens.output >= event.tokens.output) {
        continue
      }
      best.set(event.messageId, event)
      continue
    }
    out.push(event)
  }
  return [...best.values()].concat(out)
}

// Codex 两遍扫描:
// 第一遍解析每个 session 文件(session_meta 父子关系 + turn_context 模型 + token_count 差值),
// 第二遍带 parent 的子会话与父会话做 token 签名匹配,跳过重放前缀,只累计各自的新工作。
// 背景:Codex 子代理线程会重放父会话的累计上下文,直接求和会把同一份 token 重复计入(实测最高 9.5 倍)。
// 增量:未变化文件复用解析状态,变化文件只从上次字节偏移读取追加内容;
// 截断/替换由 parser 回退全量解析;去重仍在完整集合上重跑。
async function incrementalScanCodex(
  prevFiles: Map<string, FileState> | undefined
): Promise<IncrementalScanResult> {
  const entries = await collectRecentFiles()
  const files = new Map<string, FileState>()
  const parsed: Array<{ threadId: string | undefined; file: ParsedFile }> = []
  for (const entry of entries) {
    const prev = prevFiles?.get(entry.filePath)
    const unchanged =
      prev?.kind === 'codex' &&
      prev.mtimeMs === entry.mtimeMs &&
      (entry.size === undefined || prev.size === entry.size)
    if (unchanged) {
      files.set(entry.filePath, prev)
      parsed.push({ threadId: threadIdFromFilename(entry.filePath), file: prev.parser.parsed })
      continue
    }
    const threadId = threadIdFromFilename(entry.filePath)
    const result = await parseSessionFileIncremental(
      entry.filePath,
      threadId,
      prev?.kind === 'codex' ? prev.parser : undefined
    )
    if (!result) {
      continue
    }
    files.set(entry.filePath, {
      kind: 'codex',
      mtimeMs: entry.mtimeMs,
      size: result.state.byteOffset,
      parser: result.state
    })
    parsed.push({ threadId, file: result.state.parsed })
  }
  const retained = await readRetainedUsage('codex')
  const events = dedupParsedFiles(mergeRetainedCodex(parsed, retained))
  return { days: aggregateDays(events), events, files }
}

// 事件级明细 → 本地自然日桶;成本优先取 provider 直接给出的 costUsd(OpenCode),否则按价目估算
function aggregateDays(events: UsageEvent[]): DayMap {
  const days: DayMap = new Map()
  for (const event of events) {
    const dateKey = toLocalDayKey(new Date(event.ts))
    let acc = days.get(dateKey)
    if (!acc) {
      acc = { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, cost: 0 }
      days.set(dateKey, acc)
    }
    acc.input += event.tokens.input
    acc.cachedInput += event.tokens.cachedInput
    acc.output += event.tokens.output
    acc.reasoning += event.tokens.reasoning
    acc.total += event.tokens.total
    acc.cost += event.costUsd ?? computeCost(event.tokens, event.model)
  }
  return days
}

// 事件级明细 → 按模型聚合(归一化模型名分组),按 total 降序;供模型用量榜使用
function aggregateModels(events: UsageEvent[], startMs: number, endMs: number): ModelUsage[] {
  const byModel = new Map<string, Accum>()
  for (const event of events) {
    if (event.ts < startMs || event.ts >= endMs) {
      continue
    }
    const model = event.model ? normalizeModel(event.model) : 'unknown'
    let acc = byModel.get(model)
    if (!acc) {
      acc = { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, cost: 0 }
      byModel.set(model, acc)
    }
    acc.input += event.tokens.input
    acc.cachedInput += event.tokens.cachedInput
    acc.output += event.tokens.output
    acc.reasoning += event.tokens.reasoning
    acc.total += event.tokens.total
    acc.cost += event.costUsd ?? computeCost(event.tokens, event.model)
  }
  return [...byModel.entries()]
    .map(([model, acc]) => ({
      model,
      input: acc.input,
      cachedInput: acc.cachedInput,
      output: acc.output,
      reasoning: acc.reasoning,
      total: acc.total,
      cost: Math.round(acc.cost * 10000) / 10000
    }))
    .sort((left, right) => right.total - left.total)
}

// 窗口最早自然日的本地 00:00 时间戳(与 buildSeries 的日期范围对齐)
function windowStartMs(window: UsageWindow, today = toLocalDayKey(new Date())): number {
  const earliest = addDays(today, -(WINDOW_DAYS[window] - 1))
  const [year, month, day] = earliest.split('-').map(Number)
  return new Date(year, month - 1, day).getTime()
}

function antigravityUsageCutoffAt(now: number): number {
  return windowStartMs('30d', toLocalDayKey(new Date(now)))
}

// 收集所有 Codex JSONL 文件(按路径排序,保证遍历顺序确定)
// 对齐 cc-switch collect_codex_session_files:不按 mtime 剪枝,扫全量建 rollout_index,
// 否则父文件 mtime>30天会漏扫,子会话误判孤儿跳过(实测少算 7 倍)。
// 事件计入的 30 天窗口由 buildSeries 按日期序列过滤,与 cc-switch 查询层过滤语义一致。
async function collectRecentFiles(): Promise<JsonlFileEntry[]> {
  const entries: JsonlFileEntry[] = []
  for (const root of resolveSessionPaths()) {
    if (!(await pathExists(root))) {
      continue
    }
    entries.push(...(await collectJsonlFiles(root, Number.MAX_SAFE_INTEGER)))
  }
  return entries.sort((left, right) => left.filePath.localeCompare(right.filePath))
}

// 从 rollout 文件名提取尾部 UUID(线程 id):rollout-<时间>-<uuid>.jsonl
function threadIdFromFilename(filePath: string): string | undefined {
  const name = filePath.split(/[/\\]/).pop()
  if (!name) {
    return undefined
  }
  const match = name.match(
    /rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
  )
  return match ? match[1] : undefined
}

// 窗口内日期序列,升序、零填充(补全缺失日)
function buildSeries(
  days: DayMap,
  window: UsageWindow,
  today = toLocalDayKey(new Date())
): TokenUsageDay[] {
  const length = WINDOW_DAYS[window]
  const series: TokenUsageDay[] = []
  for (let offset = length - 1; offset >= 0; offset--) {
    const dateKey = addDays(today, -offset)
    const acc = days.get(dateKey)
    series.push(
      acc
        ? {
            date: dateKey,
            input: acc.input,
            cachedInput: acc.cachedInput,
            output: acc.output,
            reasoning: acc.reasoning,
            cost: acc.cost
          }
        : { date: dateKey, input: 0, cachedInput: 0, output: 0, reasoning: 0, cost: 0 }
    )
  }
  return series
}

function computeTotals(days: TokenUsageDay[]): TokenUsageOverview['totals'] {
  const totals: TokenUsageOverview['totals'] = {
    input: 0,
    cachedInput: 0,
    output: 0,
    reasoning: 0,
    total: 0,
    cost: 0
  }
  for (const day of days) {
    totals.input += day.input
    totals.cachedInput += day.cachedInput
    totals.output += day.output
    totals.reasoning += day.reasoning
    totals.total += day.input + day.output
    totals.cost += day.cost
  }
  totals.cost = roundCost(totals.cost)
  return totals
}

function roundCost(cost: number): number {
  return Math.round(cost * 10000) / 10000
}

const WINDOW_DAYS: Record<UsageWindow, number> = { '1d': 1, '7d': 7, '30d': 30 }

function toLocalDayKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function addDays(dateKey: string, offset: number): string {
  const [year, month, day] = dateKey.split('-').map(Number)
  return toLocalDayKey(new Date(year, month - 1, day + offset))
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}
