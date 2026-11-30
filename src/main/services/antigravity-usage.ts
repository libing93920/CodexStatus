import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  ignoreMissingPath,
  parseLine,
  readUtf8Lines,
  time
} from '../tools/session-cleaner/catalog-io.ts'
import { resolveAgySessionRoots } from '../tools/session-cleaner/catalog-paths.ts'
import type { UsageEvent } from './agents.ts'

const TRANSCRIPT_PATH = ['.system_generated', 'logs', 'transcript_full.jsonl']
const SESSION_ID = /^[a-zA-Z0-9-]+$/
const MODEL_SELECTION_CHANGE = /changed setting `Model Selection` from [^\r\n]*? to ([^\r\n`]+)/
const REQUEST_END = '</USER_REQUEST>'

interface AntigravityTranscript {
  sessionId: string
  filePath: string
  mtimeMs: number
  size: number
}

// 字符串表示模型选择，和用量事件一起保留到会话合并完成。
export type AntigravityUsageStep = string | UsageEvent

export async function listAntigravityTranscripts(
  cutoffMs: number
): Promise<AntigravityTranscript[]> {
  const files = new Map<string, AntigravityTranscript>()
  const recentSessions = new Set<string>()
  for (const root of await resolveAgySessionRoots({ throwOnReadError: true })) {
    const canonicalRoot = await fs.realpath(root).catch(ignoreMissingPath)
    if (!canonicalRoot) continue
    const entries = await fs
      .readdir(canonicalRoot, { withFileTypes: true })
      .catch(ignoreMissingPath)
    if (!entries) continue
    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue
      const file = await inspectTranscript(canonicalRoot, entry.name)
      if (!file || files.has(file.filePath)) continue
      files.set(file.filePath, file)
      if (file.mtimeMs >= cutoffMs) recentSessions.add(file.sessionId)
    }
  }
  // 有近期用量的会话可能需要从较早的副本读取模型选择。
  return [...files.values()].filter(({ sessionId }) => recentSessions.has(sessionId))
}

async function inspectTranscript(
  root: string,
  sessionId: string
): Promise<AntigravityTranscript | undefined> {
  const candidate = path.join(root, sessionId, ...TRANSCRIPT_PATH)
  try {
    const info = await fs.lstat(candidate)
    if (!info.isFile() || info.size === 0) return undefined
    const filePath = await fs.realpath(candidate)
    const relative = path.relative(root, filePath)
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      return undefined
    return { filePath, sessionId, mtimeMs: info.mtimeMs, size: info.size }
  } catch (error) {
    return ignoreMissingPath(error)
  }
}

export async function readAntigravityUsageSteps(
  filePath: string,
  cutoffMs: number
): Promise<Map<number, AntigravityUsageStep> | undefined> {
  const steps = new Map<number, AntigravityUsageStep>()
  try {
    for await (const line of readUtf8Lines(filePath, undefined, 'skip-line')) {
      const row = parseLine(line)
      const index = nonNegativeInteger(row.step_index)
      if (index === undefined) continue
      const step =
        row.type === 'USER_INPUT' ? readModelSelection(row.content) : readResponse(row, cutoffMs)
      // 同一步会重写，最后一条合法记录可能替换计数，也可能将已完成状态改为其它状态。
      if (step === undefined) steps.delete(index)
      else steps.set(index, step)
    }
  } catch (error) {
    return ignoreMissingPath(error)
  }
  return steps
}

export function resolveAntigravityUsageEvents(
  steps: ReadonlyMap<number, AntigravityUsageStep>
): UsageEvent[] {
  const events: UsageEvent[] = []
  let selectedModel: string | undefined
  for (const [, step] of [...steps].sort(([left], [right]) => left - right)) {
    if (typeof step === 'string') selectedModel = step
    else
      events.push(
        step.model === undefined && selectedModel ? { ...step, model: selectedModel } : step
      )
  }
  return events
}

function readResponse(row: Record<string, unknown>, cutoffMs: number): UsageEvent | undefined {
  if (row.type !== 'PLANNER_RESPONSE' || row.status !== 'DONE') return undefined
  const ts = time(row.created_at)
  if (ts === undefined || !Number.isFinite(new Date(ts).getTime()) || ts < cutoffMs)
    return undefined
  const cacheCreation = nonNegativeInteger(row.cache_write_tokens) ?? 0
  const cachedInput = nonNegativeInteger(row.cache_read_tokens) ?? 0
  // 新输入不含缓存，缓存写入计入输入总量，但不算命中。输出已含思考。
  const input = (nonNegativeInteger(row.input_tokens) ?? 0) + cachedInput + cacheCreation
  const output = nonNegativeInteger(row.output_tokens) ?? 0
  const total = input + output
  if (total === 0 || !Number.isSafeInteger(total)) return undefined
  const reasoning = Math.min(output, nonNegativeInteger(row.reasoning_tokens) ?? 0)
  return {
    ts,
    model: normalizeAntigravityModel(row.model),
    tokens: { input, cachedInput, output, reasoning, total },
    costUsd: 0
  }
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readModelSelection(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const requestEnd = value.lastIndexOf(REQUEST_END)
  const metadata = requestEnd < 0 ? value : value.slice(requestEnd + REQUEST_END.length)
  const selection = MODEL_SELECTION_CHANGE.exec(metadata)?.[1]
  return normalizeAntigravityModel(selection?.split('. ', 1)[0].trim().replace(/\.$/, ''))
}

function normalizeAntigravityModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const model = value.trim().toLowerCase()
  if (!model || model === 'unknown' || model === 'none') return undefined
  return model.replace(/ \(/g, '-').replace(/[()]/g, '').replace(/\s+/g, '-')
}
