import { createHash, type Hash } from 'node:crypto'
import { promises as fs, type Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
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
const HASH_CHUNK_BYTES = 64 * 1024

class TranscriptChangedError extends Error {
  constructor() {
    super('Antigravity 日志在读取期间变更')
  }
}

interface TranscriptVersion {
  mtimeMs: number
  ctimeMs: number
  size: number
  identity: string
}

export interface AntigravityTranscript extends TranscriptVersion {
  root: string
  sessionId: string
  filePath: string
}

// 字符串表示模型选择，和用量事件一起保留到会话合并完成。
export type AntigravityUsageStep = string | UsageEvent
export interface AntigravityUsageFile extends AntigravityTranscript {
  steps: Map<number, AntigravityUsageStep>
  contentHash: string
  replayOffset: number
  tailUndo?: { index: number; step: AntigravityUsageStep | undefined }
}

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
    return { root, filePath, sessionId, ...transcriptVersion(info) }
  } catch (error) {
    return ignoreMissingPath(error)
  }
}

function transcriptVersion(stat: Stats): TranscriptVersion {
  return {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    identity: [stat.dev, stat.ino, stat.birthtimeMs].join(':')
  }
}

export function sameTranscriptVersion(left: TranscriptVersion, right: TranscriptVersion): boolean {
  return (
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.size === right.size &&
    left.identity === right.identity
  )
}

export function pruneAntigravityUsageFile(
  file: AntigravityUsageFile,
  cutoffMs: number
): AntigravityUsageFile {
  let steps: Map<number, AntigravityUsageStep> | undefined
  for (const [index, step] of file.steps) {
    if (typeof step === 'string' || step.ts >= cutoffMs) continue
    steps ??= new Map(file.steps)
    steps.delete(index)
  }
  let tailUndo = file.tailUndo
  const replaced = tailUndo?.step
  if (tailUndo && replaced && typeof replaced !== 'string' && replaced.ts < cutoffMs) {
    // 仍要撤销末行，原来被它覆盖的过期用量无需恢复。
    tailUndo = { index: tailUndo.index, step: undefined }
  }
  return steps || tailUndo !== file.tailUndo
    ? { ...file, steps: steps ?? file.steps, tailUndo }
    : file
}

export async function readAntigravityUsageFile(
  file: AntigravityTranscript,
  cutoffMs: number,
  previous?: AntigravityUsageFile
): Promise<AntigravityUsageFile | undefined> {
  try {
    return await readTranscriptSnapshot(file, cutoffMs, previous).catch(async (error: unknown) => {
      if (!(error instanceof TranscriptChangedError)) throw error
      const current = await inspectTranscript(file.root, file.sessionId)
      if (!current) return undefined
      return readTranscriptSnapshot(current, cutoffMs, previous)
    })
  } catch (error) {
    return ignoreMissingPath(error)
  }
}

async function readTranscriptSnapshot(
  entry: AntigravityTranscript,
  cutoffMs: number,
  previous: AntigravityUsageFile | undefined
): Promise<AntigravityUsageFile | undefined> {
  const handle = await fs.open(entry.filePath, 'r')
  try {
    // 枚举后发生的同文件写入允许进入本轮截面。
    const file = { ...entry, ...requireSameFile(entry, await handle.stat()) }
    if (file.size === 0) return undefined
    const usage = await parseTranscript(handle, file, cutoffMs, previous)
    await verifyTranscriptSnapshot(usage)
    return usage
  } finally {
    await handle.close()
  }
}

async function parseTranscript(
  handle: FileHandle,
  file: AntigravityTranscript,
  cutoffMs: number,
  previous: AntigravityUsageFile | undefined
): Promise<AntigravityUsageFile> {
  const { resume, hash } = await prepareTranscript(handle, file, previous)
  const steps = new Map(resume?.steps)
  if (resume?.tailUndo) replaceStep(steps, resume.tailUndo.index, resume.tailUndo.step)
  let finalLineBytes = 0
  let tailUndo: AntigravityUsageFile['tailUndo']
  let offset = resume?.replayOffset ?? 0
  const lines = readUtf8Lines(file.filePath, undefined, 'skip-line', {
    handle,
    start: offset,
    end: file.size - 1,
    onChunk: (chunk) => {
      hash.update(chunk)
      offset += chunk.length
    },
    onFinalLineBytes: (bytes) => {
      finalLineBytes = bytes
    }
  })
  for await (const line of lines) {
    const row = parseLine(line)
    const index = nonNegativeInteger(row.step_index)
    if (index === undefined) continue
    if (finalLineBytes > 0) tailUndo = { index, step: steps.get(index) }
    const step =
      row.type === 'USER_INPUT' ? readModelSelection(row.content) : readResponse(row, cutoffMs)
    // 同一步可能被新记录覆盖为不同用量或状态。
    replaceStep(steps, index, step)
  }
  if (offset !== file.size) throw new TranscriptChangedError()
  return {
    ...file,
    contentHash: hash.digest('base64'),
    replayOffset: file.size - finalLineBytes,
    steps,
    tailUndo
  }
}

function replaceStep(
  steps: Map<number, AntigravityUsageStep>,
  index: number,
  step: AntigravityUsageStep | undefined
): void {
  if (step === undefined) steps.delete(index)
  else steps.set(index, step)
}

async function prepareTranscript(
  handle: FileHandle,
  file: AntigravityTranscript,
  previous: AntigravityUsageFile | undefined
): Promise<{ resume?: AntigravityUsageFile; hash: Hash }> {
  if (
    previous &&
    previous.identity === file.identity &&
    previous.sessionId === file.sessionId &&
    previous.size < file.size
  ) {
    // 校验整段旧数据。回到最后一条完整行的摘要，随后把重放的实际字节一起计入。
    const hash = await hashTranscriptBytes(handle, 0, previous.replayOffset)
    const oldContent = await hashTranscriptBytes(
      handle,
      previous.replayOffset,
      previous.size,
      hash.copy()
    )
    if (oldContent.digest('base64') === previous.contentHash) return { resume: previous, hash }
  }
  return { hash: createHash('sha256') }
}

async function verifyTranscriptSnapshot(file: AntigravityUsageFile): Promise<void> {
  const current = requireSameFile(file, await fs.lstat(file.filePath))
  if (sameTranscriptVersion(file, current)) return
  if (current.size < file.size) throw new TranscriptChangedError()
  const handle = await fs.open(file.filePath, 'r')
  try {
    const version = requireSameFile(file, await handle.stat())
    if (version.size < file.size) throw new TranscriptChangedError()
    const hash = await hashTranscriptBytes(handle, 0, file.size)
    if (hash.digest('base64') !== file.contentHash) throw new TranscriptChangedError()
    // 保留读到的大小，后续刷新仍能发现这次读取期间新增的部分。
    if (requireSameFile(file, await fs.lstat(file.filePath)).size < file.size)
      throw new TranscriptChangedError()
  } finally {
    await handle.close()
  }
}

function requireSameFile(file: AntigravityTranscript, stat: Stats): TranscriptVersion {
  const version = transcriptVersion(stat)
  if (!stat.isFile() || version.identity !== file.identity) throw new TranscriptChangedError()
  return version
}

async function hashTranscriptBytes(
  handle: FileHandle,
  start: number,
  end: number,
  hash = createHash('sha256')
): Promise<Hash> {
  const buffer = Buffer.allocUnsafe(Math.min(end - start, HASH_CHUNK_BYTES))
  for (let offset = start; offset < end; ) {
    const length = Math.min(buffer.length, end - offset)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    if (bytesRead === 0) throw new TranscriptChangedError()
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  return hash
}

export function appendAntigravityUsageEvents(
  steps: ReadonlyMap<number, AntigravityUsageStep>,
  cutoffMs: number,
  events: UsageEvent[]
): void {
  let selectedModel: string | undefined
  for (const index of [...steps.keys()].sort((left, right) => left - right)) {
    const step = steps.get(index)
    if (typeof step === 'string') selectedModel = step
    else if (step && step.ts >= cutoffMs)
      events.push(
        step.model === undefined && selectedModel ? { ...step, model: selectedModel } : step
      )
  }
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
