/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  collectUsageSnapshot,
  extractLatestRateLimitSnapshot,
  readLatestRateLimitSnapshot
} from '../src/main/services/quota.ts'

function tokenCountLine(timestamp, usedPercent) {
  return JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: usedPercent, window_minutes: 300 }
      }
    }
  })
}

test('提取多行内容中的最后一条额度快照(会话按时间顺序追加)', () => {
  const content = [
    tokenCountLine('2026-09-14T01:00:00Z', 10),
    JSON.stringify({ timestamp: '2026-09-14T02:00:00Z', type: 'event_msg', payload: { type: 'agent_message' } }),
    tokenCountLine('2026-09-14T02:30:00Z', 20),
    tokenCountLine('2026-09-14T03:00:00Z', 30)
  ].join('\n')
  const snapshot = extractLatestRateLimitSnapshot(content)
  assert.ok(snapshot)
  assert.equal(snapshot.timestamp.toISOString(), '2026-09-14T03:00:00.000Z')
  assert.equal(snapshot.primary?.usedPercent, 30)
})

test('无 token_count 行返回 undefined', () => {
  const content = [
    JSON.stringify({ timestamp: '2026-09-14T01:00:00Z', type: 'event_msg', payload: { type: 'agent_message' } }),
    ''
  ].join('\n')
  assert.equal(extractLatestRateLimitSnapshot(content), undefined)
})

test('尾部读文件:快照在文件末尾时直接命中(不回退全量)', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-tail-'))
  const filePath = path.join(directory, 'session.jsonl')
  context.after(() => fs.rm(directory, { recursive: true, force: true }))
  // 构造 >4MB 文件:头部大量无关行 + 尾部最新快照
  const filler = JSON.stringify({ padding: 'x'.repeat(64) })
  const lines = Array.from({ length: 70_000 }, () => filler)
  lines.push(tokenCountLine('2026-09-14T05:00:00Z', 55))
  await fs.writeFile(filePath, lines.join('\n'), 'utf8')
  const snapshot = await readLatestRateLimitSnapshot(filePath)
  assert.ok(snapshot)
  assert.equal(snapshot.timestamp.toISOString(), '2026-09-14T05:00:00.000Z')
  assert.equal(snapshot.primary?.usedPercent, 55)
})

test('尾部读回退:快照只在文件头部时仍能读出(语义保守)', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-tail-'))
  const filePath = path.join(directory, 'session.jsonl')
  context.after(() => fs.rm(directory, { recursive: true, force: true }))
  const filler = JSON.stringify({ padding: 'x'.repeat(64) })
  const lines = [tokenCountLine('2026-09-14T01:00:00Z', 8)]
  lines.push(...Array.from({ length: 70_000 }, () => filler))
  await fs.writeFile(filePath, lines.join('\n'), 'utf8')
  const snapshot = await readLatestRateLimitSnapshot(filePath)
  assert.ok(snapshot)
  assert.equal(snapshot.timestamp.toISOString(), '2026-09-14T01:00:00.000Z')
  assert.equal(snapshot.primary?.usedPercent, 8)
})

test('小文件整读不受影响', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-tail-'))
  const filePath = path.join(directory, 'session.jsonl')
  context.after(() => fs.rm(directory, { recursive: true, force: true }))
  await fs.writeFile(
    filePath,
    [tokenCountLine('2026-09-14T09:00:00Z', 42)].join('\n'),
    'utf8'
  )
  const snapshot = await readLatestRateLimitSnapshot(filePath)
  assert.ok(snapshot)
  assert.equal(snapshot.primary?.usedPercent, 42)
})

test('乱序时间戳仍取最后有效记录，大文件尾读与全读一致', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-tail-unordered-'))
  const filePath = path.join(directory, 'session.jsonl')
  context.after(() => fs.rm(directory, { recursive: true, force: true }))
  const newer = tokenCountLine('2026-09-14T10:00:00Z', 99)
  const older = tokenCountLine('2026-09-14T08:00:00Z', 7)
  const filler = `${JSON.stringify({ padding: 'x'.repeat(1024) })}\n`
  const content = `${newer}\n${filler.repeat(6100)}${older}\n`
  await fs.writeFile(filePath, content, 'utf8')
  const full = extractLatestRateLimitSnapshot(content)
  assert.equal(full?.timestamp.toISOString(), '2026-09-14T08:00:00.000Z')
  assert.equal(full?.primary?.usedPercent, 7)
  assert.deepEqual(extractLatestRateLimitSnapshot(`${newer}\n${older}\n`), full)
  assert.deepEqual(await readLatestRateLimitSnapshot(filePath), full)
})

test('普通扫描会清理删除路径的缓存，路径复用时读取新内容', async (context) => {
  const home = await createQuotaHome(context)
  const filePath = path.join(home, 'sessions', 'session.jsonl')
  const timestamp = new Date('2026-09-14T01:00:00Z')
  const firstStat = await writeQuotaSession(filePath, 5, timestamp)
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 5)

  await fs.unlink(filePath)
  assert.equal((await collectUsageSnapshot()).filesScanned, 0)
  const nextStat = await writeQuotaSession(filePath, 6, timestamp)
  assert.equal(nextStat.size, firstStat.size)
  assert.equal(nextStat.mtimeMs, firstStat.mtimeMs)
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 6)
})

test('直接读取入口遇到已删除路径时清理旧条目', async (context) => {
  const home = await createQuotaHome(context)
  const filePath = path.join(home, 'sessions', 'session.jsonl')
  const timestamp = new Date('2026-09-14T01:30:00Z')
  const firstStat = await writeQuotaSession(filePath, 5, timestamp)
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 5)

  await fs.unlink(filePath)
  assert.equal(await readLatestRateLimitSnapshot(filePath), undefined)
  const nextStat = await writeQuotaSession(filePath, 6, timestamp)
  assert.equal(nextStat.size, firstStat.size)
  assert.equal(nextStat.mtimeMs, firstStat.mtimeMs)
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 6)
})

test('直接读取入口的在途结果不能回填已清理的旧缓存', async (context) => {
  const home = await createQuotaHome(context)
  const filePath = path.join(home, 'sessions', 'session.jsonl')
  const timestamp = new Date('2026-09-14T02:00:00Z')
  const initialStat = await writeQuotaSession(filePath, 5, timestamp)

  const actualReadFile = fs.readFile.bind(fs)
  let releaseRead
  let notifyReadStarted
  const readGate = new Promise((resolve) => (releaseRead = resolve))
  const readStarted = new Promise((resolve) => (notifyReadStarted = resolve))
  let paused = false
  context.mock.method(fs, 'readFile', async (target, ...args) => {
    const content = await actualReadFile(target, ...args)
    if (target === filePath && !paused) {
      paused = true
      notifyReadStarted()
      await readGate
    }
    return content
  })

  const pendingRead = readLatestRateLimitSnapshot(filePath)
  await readStarted
  await fs.unlink(filePath)
  await collectUsageSnapshot()
  releaseRead()
  assert.equal((await pendingRead)?.primary?.usedPercent, 5)

  const recreatedStat = await writeQuotaSession(filePath, 6, timestamp)
  assert.equal(recreatedStat.size, initialStat.size)
  assert.equal(recreatedStat.mtimeMs, initialStat.mtimeMs)
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 6)
})

test('同一路径直接重读后，先发起的读取不能回填旧额度', async (context) => {
  const home = await createQuotaHome(context)
  const filePath = path.join(home, 'sessions', 'session.jsonl')
  const timestamp = new Date('2026-09-14T02:30:00Z')
  await writeQuotaSession(filePath, 5, timestamp)
  const readFile = fs.readFile.bind(fs)
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  context.mock.method(
    fs,
    'readFile',
    async (...args) => {
      const content = await readFile(...args)
      started.resolve()
      await resume.promise
      return content
    },
    { times: 1 }
  )

  const first = readLatestRateLimitSnapshot(filePath)
  await started.promise
  await writeQuotaSession(filePath, 6, timestamp)
  assert.equal((await readLatestRateLimitSnapshot(filePath))?.primary?.usedPercent, 6)
  resume.resolve()
  assert.equal((await first)?.primary?.usedPercent, 5)
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 6)
})

test('较旧扫描后续文件读取不能覆盖较新扫描的缓存', async (context) => {
  const home = await createQuotaHome(context)
  const sessionsPath = path.join(home, 'sessions')
  const firstPath = path.join(sessionsPath, 'first.jsonl')
  const secondPath = path.join(sessionsPath, 'second.jsonl')
  const firstTime = new Date('2026-09-14T03:00:00Z')
  const secondTime = new Date('2026-09-14T04:00:00Z')
  await writeQuotaSession(firstPath, 10, firstTime)
  const firstFileMtime = new Date(secondTime.getTime() + 10_000)
  await fs.utimes(firstPath, firstFileMtime, firstFileMtime)
  await writeQuotaSession(secondPath, 5, secondTime)
  const actualReadFile = fs.readFile.bind(fs)
  const oldSecondContent = await actualReadFile(secondPath, 'utf8')
  let releaseFirstRead
  let notifyFirstRead
  const firstReadGate = new Promise((resolve) => (releaseFirstRead = resolve))
  const firstReadStarted = new Promise((resolve) => (notifyFirstRead = resolve))
  let pausedFirstRead = false
  let returnStaleSecondRead = false
  context.mock.method(fs, 'readFile', async (target, ...args) => {
    if (target === secondPath && returnStaleSecondRead) {
      returnStaleSecondRead = false
      return oldSecondContent
    }
    const content = await actualReadFile(target, ...args)
    if (target === firstPath && !pausedFirstRead) {
      pausedFirstRead = true
      notifyFirstRead()
      await firstReadGate
    }
    return content
  })

  const oldScan = collectUsageSnapshot()
  await firstReadStarted
  const newTime = new Date(secondTime.getTime() + 2_000)
  await writeQuotaSession(secondPath, 6, newTime)
  const newScan = await collectUsageSnapshot()
  assert.equal(newScan.rateLimits[0]?.usedPercent, 6)

  returnStaleSecondRead = true
  releaseFirstRead()
  await oldScan
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 6)
})

test('直接读取入口超过缓存容量时淘汰最旧路径', async (context) => {
  const home = await createQuotaHome(context)
  const sessionsPath = path.join(home, 'sessions')
  const timestamp = new Date('2026-09-14T03:00:00Z')
  const oldestPath = path.join(sessionsPath, 'oldest.jsonl')
  const oldestStat = await writeQuotaSession(oldestPath, 5, timestamp)
  await readLatestRateLimitSnapshot(oldestPath)

  const otherPaths = []
  for (let index = 0; index < 160; index++) {
    const filePath = path.join(sessionsPath, `entry-${index}.jsonl`)
    await writeQuotaSession(filePath, index % 90, timestamp)
    await readLatestRateLimitSnapshot(filePath)
    otherPaths.push(filePath)
  }

  const recreatedStat = await writeQuotaSession(oldestPath, 6, timestamp)
  assert.equal(recreatedStat.size, oldestStat.size)
  assert.equal(recreatedStat.mtimeMs, oldestStat.mtimeMs)
  await Promise.all(otherPaths.map((filePath) => fs.unlink(filePath)))
  assert.equal((await collectUsageSnapshot()).rateLimits[0]?.usedPercent, 6)
})

async function createQuotaHome(context) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-cache-'))
  const previousHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = directory
  context.mock.method(os, 'homedir', () => directory)
  await fs.mkdir(path.join(directory, 'sessions'))
  await fs.writeFile(path.join(directory, 'auth.json'), '{broken')
  context.after(async () => {
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    await fs.rm(directory, { recursive: true, force: true })
  })
  return directory
}

async function writeQuotaSession(filePath, usedPercent, timestamp) {
  await fs.writeFile(filePath, tokenCountLine(timestamp.toISOString(), usedPercent), 'utf8')
  await fs.utimes(filePath, timestamp, timestamp)
  return fs.stat(filePath)
}
