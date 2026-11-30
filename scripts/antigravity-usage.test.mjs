/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import nodeFs, { promises as fs } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  listAntigravityTranscripts,
  pruneAntigravityUsageFile,
  readAntigravityUsageFile
} from '../src/main/services/antigravity-usage.ts'
import {
  expireUsageCache,
  getCachedAgentTokenTotals,
  getCachedCostTotals,
  getCachedTokenTotals,
  getTokenUsage,
  getTokenUsageRange,
  invalidateUsageCache,
  warmAllAgentUsageTotals
} from '../src/main/services/usage.ts'

const SCRATCH_DIRECTORY = process.env.PI_SCRATCH_DIR
assert.ok(SCRATCH_DIRECTORY, '请通过 scripts/run-with-test-scratch.mjs 运行测试')

const CLI_ROOT = '.gemini/antigravity-cli/brain'
const DESKTOP_ROOT = '.gemini/antigravity/brain'
const PROFILE_ROOT = '.cc-switch/agy/provider-fixture/antigravity-cli/brain'
const TRANSCRIPT_PATH = '.system_generated/logs/transcript_full.jsonl'
const SECOND_MS = 1_000
const AFTER_CACHE_MS = 61 * SECOND_MS
const DAY_MS = 24 * 60 * 60 * SECOND_MS

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'agy-usage-'))
  const previousEnv = process.env
  process.env = { CC_SWITCH_TEST_HOME: directory }
  t.mock.method(os, 'homedir', () => directory)
  t.after(() => {
    process.env = previousEnv
    invalidateUsageCache()
  })
  invalidateUsageCache()
  const now = new Date()
  now.setHours(15, 0, 0, 0)
  t.mock.timers.enable({ apis: ['Date'], now: now.getTime() })
  return { directory, now: now.getTime() }
}

async function writeTranscript(directory, session, records) {
  const file = path.join(directory, session, TRANSCRIPT_PATH)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(
    file,
    records.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n')
  )
  return file
}

function response(stepIndex, createdAt, tokens) {
  return {
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    step_index: stepIndex,
    created_at: createdAt,
    ...tokens
  }
}

async function mockTranscriptRead(t, transcript, read) {
  const canonical = await fs.realpath(transcript)
  const open = nodeFs.createReadStream
  const mock = t.mock.method(nodeFs, 'createReadStream', (file, options) =>
    file === canonical ? Readable.from(read(() => open(file, options))) : open(file, options)
  )
  syncBuiltinESMExports()
  return () => {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
}

async function mockTranscriptOpen(t, transcript, beforeOpen) {
  const canonical = await fs.realpath(transcript)
  const open = fs.open
  const mock = t.mock.method(fs, 'open', async (filePath, ...options) => {
    if (filePath === canonical) await beforeOpen()
    return open(filePath, ...options)
  })
  return () => mock.mock.restore()
}

function observeTranscriptReads(t) {
  const starts = []
  const open = nodeFs.createReadStream
  const mock = t.mock.method(nodeFs, 'createReadStream', (file, options) => {
    if (typeof file === 'string' && path.basename(file) === 'transcript_full.jsonl')
      starts.push(options?.start ?? 0)
    return open(file, options)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  return starts
}

test('Antigravity 会话按步骤去重并汇总新输入、缓存读写、输出到详情和排行', async (t) => {
  const { directory, now } = await fixture(t)
  const requestMs = now - SECOND_MS
  const requestAt = new Date(requestMs).toISOString()
  const yesterday = Math.floor((now - DAY_MS) / SECOND_MS)
  await writeTranscript(directory, `${CLI_ROOT}/shared`, [
    response(2, requestAt, { input_tokens: 999 }),
    {
      step_index: 0,
      type: 'USER_INPUT',
      content:
        '<USER_REQUEST>Sample</USER_REQUEST>\nchanged setting `Model Selection` from None to Gemini 3.8 Flash (High).'
    },
    response(2, requestAt, {
      input_tokens: 100,
      cache_read_tokens: 40,
      cache_write_tokens: 10,
      output_tokens: 20,
      reasoning_tokens: 5
    }),
    response(3, requestAt, { output_tokens: 100 }),
    response(3, requestAt, { status: 'RUNNING', output_tokens: 100 }),
    response(4, undefined, { input_tokens: 100 }),
    response(5, now - 31 * DAY_MS, { input_tokens: 100 }),
    '{"step_index":2,'
  ])
  await writeTranscript(directory, `${DESKTOP_ROOT}/shared`, [
    response(2, requestAt, { input_tokens: 10_000 }),
    response(6, yesterday, { output_tokens: 10 })
  ])
  await writeTranscript(directory, `${CLI_ROOT}/desktop-only`, [])
  await writeTranscript(directory, `${DESKTOP_ROOT}/desktop-only`, [
    response(2, yesterday, { input_tokens: 200, output_tokens: 20 })
  ])
  await writeTranscript(directory, `${PROFILE_ROOT}/private`, [
    response(2, now - 10 * DAY_MS, { cache_write_tokens: 30 })
  ])

  const today = await getTokenUsage('antigravity', '1d')
  assert.equal(today.available, true)
  assert.deepEqual(today.totals, {
    input: 150,
    cachedInput: 40,
    output: 20,
    reasoning: 5,
    total: 170,
    cost: 0
  })
  assert.deepEqual(today.models, [{ model: 'gemini-3.8-flash-high', ...today.totals }])
  assert.equal((await getTokenUsageRange('antigravity', requestMs, now)).totals.total, 170)
  assert.equal((await getTokenUsageRange('antigravity', requestMs - 1, requestMs)).available, false)
  assert.equal((await getTokenUsage('antigravity', '7d')).totals.total, 400)
  const month = await getTokenUsage('antigravity', '30d')
  assert.equal(month.totals.total, 430)
  const cacheWriteOnly = await getTokenUsageRange(
    'antigravity',
    now - 10 * DAY_MS,
    now - 10 * DAY_MS + SECOND_MS
  )
  assert.equal(cacheWriteOnly.totals.input, 30)
  assert.equal(cacheWriteOnly.totals.cachedInput, 0)

  const totals = await warmAllAgentUsageTotals()
  assert.equal(totals['1d'].antigravity, 170)
  assert.equal(totals['7d'].antigravity, 400)
  assert.equal(totals['30d'].antigravity, 430)
  assert.deepEqual(getCachedTokenTotals(), { '1d': 170, '7d': 400, '30d': 430 })
  assert.deepEqual(getCachedCostTotals(), { '1d': 0, '7d': 0, '30d': 0 })
})

test('Antigravity 合并跨目录会话后识别模型，包括较早副本中的选择', async (t) => {
  const { directory, now } = await fixture(t)
  const olderCopy = await writeTranscript(directory, `${CLI_ROOT}/split-model`, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: 'changed setting `Model Selection` from None to Gemini 3.8 Flash (High).'
    }
  ])
  const olderDate = new Date(now - 31 * DAY_MS)
  await fs.utimes(olderCopy, olderDate, olderDate)
  await writeTranscript(directory, `${DESKTOP_ROOT}/split-model`, [
    response(1, now - SECOND_MS, { output_tokens: 35 }),
    response(2, now - SECOND_MS, { model: 'Gemini 3.8 Pro', output_tokens: 15 })
  ])

  const usage = await getTokenUsage('antigravity', '1d')
  assert.equal(usage.totals.total, 50)
  assert.deepEqual(
    usage.models.map(({ model, total }) => ({ model, total })),
    [
      { model: 'gemini-3.8-flash-high', total: 35 },
      { model: 'gemini-3.8-pro', total: 15 }
    ]
  )
})

test('Antigravity 没有日志时返回空用量，写入与重写后按现有刷新周期重新解析', async (t) => {
  const { directory, now } = await fixture(t)
  const empty = await getTokenUsage('antigravity', '1d')
  assert.equal(empty.available, false)
  assert.equal(empty.totals.total, 0)

  const filename = await writeTranscript(directory, `${DESKTOP_ROOT}/live`, [
    response(1, now - SECOND_MS, { model: 'gemini-3.8-flash', output_tokens: 20 })
  ])
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 20)

  const invalidUtf8Line = Buffer.from([0x0a, 0xff])
  await fs.appendFile(filename, invalidUtf8Line)
  await fs.appendFile(
    filename,
    '\n' +
      JSON.stringify(
        response(1, now - SECOND_MS, { model: 'gemini-3.8-flash', output_tokens: 120 })
      )
  )
  t.mock.timers.tick(AFTER_CACHE_MS)
  const updated = await getTokenUsage('antigravity', '1d')
  assert.equal(updated.totals.total, 120)
  assert.deepEqual(updated.models, [{ model: 'gemini-3.8-flash', ...updated.totals }])
  const ranking = getCachedAgentTokenTotals()
  t.mock.timers.tick(AFTER_CACHE_MS)
  await getTokenUsage('antigravity', '1d')
  assert.equal(getCachedAgentTokenTotals(), ranking)
})

test('Antigravity 明细与排行以同一时间为准跨过午夜', async (t) => {
  const { directory, now } = await fixture(t)
  const midnight = new Date(now).setHours(24, 0, 0, 0)
  const lastMoment = midnight - 1
  t.mock.timers.setTime(lastMoment)
  await writeTranscript(directory, `${DESKTOP_ROOT}/midnight`, [
    response(1, midnight - SECOND_MS, { output_tokens: 20 })
  ])
  assert.equal((await warmAllAgentUsageTotals())['1d'].antigravity, 20)

  const MockedDate = Date
  let clock = lastMoment
  globalThis.Date = class extends MockedDate {
    constructor(...args) {
      super(...(args.length === 0 ? [clock] : args))
      if (args.length === 0) clock = midnight
    }

    static now() {
      return clock
    }
  }
  try {
    assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 20)
    assert.equal(getCachedTokenTotals()['1d'], 20)
    clock = midnight
    assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 0)
    assert.equal(getCachedTokenTotals()['1d'], 0)
  } finally {
    globalThis.Date = MockedDate
  }
})

test('Antigravity 时间窗前移后释放过期步骤并保留旧模型选择', async (t) => {
  const { directory, now } = await fixture(t)
  const old = now - DAY_MS
  const cutoff = now - SECOND_MS * 2
  const filename = await writeTranscript(directory, CLI_ROOT + '/aged-tail', [
    response(1, old, { output_tokens: 10 }),
    {
      step_index: 2,
      type: 'USER_INPUT',
      content: 'changed setting \x60Model Selection\x60 from None to Gemini 3 Flash.'
    },
    response(3, old, { output_tokens: 20 }),
    response(3, now - SECOND_MS, { output_tokens: 30 })
  ])
  const [entry] = await listAntigravityTranscripts(now - 2 * DAY_MS)
  const scanned = await readAntigravityUsageFile(entry, now - 2 * DAY_MS)
  const pruned = pruneAntigravityUsageFile(scanned, cutoff)
  assert.deepEqual([...scanned.steps.keys()], [1, 2, 3])
  assert.deepEqual([...pruned.steps.keys()], [2, 3])
  assert.equal(pruned.steps.get(2), 'gemini-3-flash')
  assert.deepEqual(pruned.tailUndo, { index: 3, step: undefined })

  await fs.appendFile(filename, ' malformed\n')
  const [grown] = await listAntigravityTranscripts(now - 2 * DAY_MS)
  const afterAppend = await readAntigravityUsageFile(grown, cutoff, pruned)
  assert.deepEqual([...afterAppend.steps], [[2, 'gemini-3-flash']])
})

test('Antigravity 手动重查立即读到缓存期内新增的步骤', async (t) => {
  const { directory, now } = await fixture(t)
  const transcript = await writeTranscript(directory, `${DESKTOP_ROOT}/manual-refresh`, [
    response(1, now - SECOND_MS, { output_tokens: 20 })
  ])
  await warmAllAgentUsageTotals()
  await fs.appendFile(
    transcript,
    '\n' + JSON.stringify(response(2, now - SECOND_MS, { output_tokens: 10 }))
  )
  assert.equal((await warmAllAgentUsageTotals())['1d'].antigravity, 20)
  assert.equal((await warmAllAgentUsageTotals({ recheckAntigravity: true }))['1d'].antigravity, 30)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 30)
})

test('Antigravity 从尾部处理新增记录并恢复被无效末行覆盖的步骤', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const original = JSON.stringify(response(1, at, { output_tokens: 30 }))
  const overwritten = JSON.stringify(response(1, at, { output_tokens: 20 }))
  const ignored = JSON.stringify({ type: 'TOOL', content: 'x'.repeat(24 * 1024) })
  const prefix = original + '\n' + ignored + '\n'
  const file = await writeTranscript(directory, DESKTOP_ROOT + '/append', [
    original,
    ignored,
    overwritten
  ])
  const starts = observeTranscriptReads(t)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 20)

  const next = JSON.stringify(response(2, at, { output_tokens: 10 }))
  await fs.appendFile(file, ' malformed\n' + next.slice(0, -3))
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 30)
  assert.deepEqual(starts, [0, Buffer.byteLength(prefix)])

  await fs.appendFile(file, next.slice(-3) + '\n')
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 40)
  const completedSize = (await fs.stat(file)).size
  await fs.appendFile(file, JSON.stringify(response(3, at, { output_tokens: 5 })) + '\n')
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 45)
  assert.deepEqual(starts, [
    0,
    Buffer.byteLength(prefix),
    Buffer.byteLength(prefix + overwritten + ' malformed\n'),
    completedSize
  ])
})

test('Antigravity 覆盖增长、截断和替换时重新读取完整文件', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const padding = { type: 'TOOL', content: 'x'.repeat(24 * 1024) }
  const file = await writeTranscript(directory, CLI_ROOT + '/rewrite', [
    response(1, at, { output_tokens: 20 }),
    padding
  ])
  const starts = observeTranscriptReads(t)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 20)
  await writeTranscript(directory, CLI_ROOT + '/rewrite', [
    response(1, at, { output_tokens: 90 }),
    padding,
    response(2, at, { output_tokens: 10 })
  ])
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 100)
  await fs.writeFile(file, JSON.stringify(response(1, at, { output_tokens: 12 })))
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 12)
  await fs.writeFile(file + '.next', JSON.stringify(response(1, at, { output_tokens: 123 })))
  await fs.rename(file + '.next', file)
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 123)
  assert.deepEqual(starts, [0, 0, 0, 0])
})

test('普通刷新识别同一日志的中段改写后增长', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const padding = JSON.stringify({ type: 'TOOL', content: 'x'.repeat(8 * 1024) })
  const file = await writeTranscript(directory, CLI_ROOT + '/middle-rewrite', [
    padding,
    response(1, at, { output_tokens: 10 }),
    padding
  ])
  assert.equal((await warmAllAgentUsageTotals())['1d'].antigravity, 10)

  const before = await fs.stat(file)
  const handle = await fs.open(file, 'r+')
  try {
    const updated = JSON.stringify(response(1, at, { output_tokens: 90 }))
    const write = await handle.write(updated, Buffer.byteLength(padding + '\n'), 'utf8')
    assert.equal(write.bytesWritten, Buffer.byteLength(updated))
  } finally {
    await handle.close()
  }
  await fs.appendFile(file, '\n' + JSON.stringify(response(2, at, { output_tokens: 11 })))
  const after = await fs.stat(file)
  assert.equal(after.ino, before.ino)
  assert.ok(after.size > before.size)
  t.mock.timers.tick(AFTER_CACHE_MS)
  const totals = await warmAllAgentUsageTotals()
  assert.equal(totals['1d'].antigravity, 101)
})

for (const [state, hasCache] of [
  ['冷读', false],
  ['已有缓存', true]
]) {
  test(`Antigravity ${state}扫描到边界后追加，保留当前用量与其他会话`, async (t) => {
    const { directory, now } = await fixture(t)
    const at = now - SECOND_MS
    const active = await writeTranscript(directory, DESKTOP_ROOT + '/active-append', [
      response(1, at, { output_tokens: 20 }),
      ''
    ])
    if (hasCache) assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 20)
    await fs.appendFile(active, JSON.stringify(response(2, at, { output_tokens: 11 })) + '\n')
    await writeTranscript(directory, DESKTOP_ROOT + '/other-session', [
      response(1, at, { output_tokens: 50 })
    ])
    t.mock.timers.tick(AFTER_CACHE_MS)

    let appended = false
    const restore = await mockTranscriptRead(t, active, async function* (read) {
      yield* read()
      if (!appended) {
        appended = true
        await fs.appendFile(active, JSON.stringify(response(3, at, { output_tokens: 7 })) + '\n')
      }
    })
    try {
      assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 81)
      assert.equal(getCachedAgentTokenTotals()['1d'].antigravity, 81)
      assert.equal(appended, true)
    } finally {
      restore()
    }
    t.mock.timers.tick(AFTER_CACHE_MS)
    assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 88)
    assert.equal(getCachedAgentTokenTotals()['1d'].antigravity, 88)
  })
}

test('Antigravity 枚举后打开前日志增长，按实际文件大小读取', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const transcript = await writeTranscript(directory, DESKTOP_ROOT + '/append-before-open', [
    response(1, at, { output_tokens: 20 }),
    ''
  ])
  let appended = false
  const restore = await mockTranscriptOpen(t, transcript, async () => {
    if (!appended) {
      appended = true
      await fs.appendFile(transcript, JSON.stringify(response(2, at, { output_tokens: 7 })) + '\n')
    }
  })
  try {
    assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 27)
    assert.equal(appended, true)
  } finally {
    restore()
  }
})

test('Antigravity 打开前原子替换日志，同轮读取新文件', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const transcript = await writeTranscript(directory, DESKTOP_ROOT + '/replace-before-open', [
    response(1, at, { output_tokens: 20 })
  ])
  const replacement = transcript + '.next'
  await fs.writeFile(replacement, JSON.stringify(response(2, at, { output_tokens: 71 })))
  const before = await fs.stat(transcript)
  let replaced = false
  const restore = await mockTranscriptOpen(t, transcript, async () => {
    if (!replaced) {
      replaced = true
      await fs.rename(replacement, transcript)
    }
  })
  try {
    assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 71)
    assert.equal(getCachedAgentTokenTotals()['1d'].antigravity, 71)
    assert.notEqual((await fs.stat(transcript)).ino, before.ino)
  } finally {
    restore()
  }
})

test('Antigravity 读完旧边界后原子替换，不沿用旧代日志和缓存', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const transcript = await writeTranscript(directory, DESKTOP_ROOT + '/replace-after-read', [
    response(1, at, { output_tokens: 20 })
  ])
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 20)
  await fs.appendFile(transcript, '\n' + JSON.stringify(response(2, at, { output_tokens: 11 })))
  const replacement = transcript + '.next'
  await fs.writeFile(replacement, JSON.stringify(response(3, at, { output_tokens: 80 })))
  const before = await fs.stat(transcript)
  t.mock.timers.tick(AFTER_CACHE_MS)

  let replaced = false
  const restore = await mockTranscriptRead(t, transcript, async function* (read) {
    yield* read()
    if (!replaced) {
      replaced = true
      await fs.rename(replacement, transcript)
    }
  })
  try {
    assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 80)
    assert.equal(getCachedAgentTokenTotals()['1d'].antigravity, 80)
    assert.notEqual((await fs.stat(transcript)).ino, before.ino)
  } finally {
    restore()
  }
  await fs.appendFile(transcript, '\n' + JSON.stringify(response(4, at, { output_tokens: 7 })))
  t.mock.timers.tick(AFTER_CACHE_MS)
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 87)
  assert.equal(getCachedAgentTokenTotals()['1d'].antigravity, 87)
})

test('后台无需 Antigravity 时跳过日志，退出需求后释放排行和缓存', async (t) => {
  const { directory, now } = await fixture(t)
  await writeTranscript(directory, CLI_ROOT + '/released', [
    response(1, now - SECOND_MS, { output_tokens: 21 })
  ])
  const starts = observeTranscriptReads(t)
  const inactive = await warmAllAgentUsageTotals({ includeAntigravity: false })
  assert.equal(inactive['1d'].antigravity, undefined)
  assert.deepEqual(starts, [])
  await warmAllAgentUsageTotals()
  assert.equal(getCachedAgentTokenTotals()['1d'].antigravity, 21)

  expireUsageCache({ releaseAntigravity: true })
  assert.equal(getCachedAgentTokenTotals()['1d'].antigravity, undefined)
  await warmAllAgentUsageTotals({ includeAntigravity: false, recheckAntigravity: true })
  assert.deepEqual(starts, [0])
  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 21)
  assert.deepEqual(starts, [0, 0])
})

test('Antigravity 读取中断时保留明细和排行，恢复后普通刷新可重试', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const transcript = await writeTranscript(directory, `${DESKTOP_ROOT}/locked`, [
    response(1, at, { output_tokens: 20 })
  ])
  await warmAllAgentUsageTotals()
  await fs.appendFile(transcript, '\n' + JSON.stringify(response(2, at, { output_tokens: 10 })))

  const restore = await mockTranscriptRead(t, transcript, async function* () {
    yield Buffer.from(JSON.stringify(response(1, at, { output_tokens: 90 })) + '\n')
    throw Object.assign(new Error('fixture log is busy'), { code: 'EBUSY' })
  })
  try {
    assert.equal(
      (await warmAllAgentUsageTotals({ recheckAntigravity: true }))['1d'].antigravity,
      20
    )
    assert.equal(getCachedTokenTotals()['1d'], 20)
    assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 20)
    assert.equal((await getTokenUsageRange('antigravity', at, now)).totals.total, 20)
  } finally {
    restore()
  }

  assert.equal((await getTokenUsage('antigravity', '1d')).totals.total, 30)
  assert.equal(getCachedTokenTotals()['1d'], 30)
  await fs.unlink(transcript)
  assert.equal((await warmAllAgentUsageTotals({ recheckAntigravity: true }))['1d'].antigravity, 0)
  assert.equal((await getTokenUsage('antigravity', '1d')).available, false)
})

test('CC Switch 配置或目录暂时不可读时保留 Antigravity 用量和数据来源', async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const configRoot = path.join(directory, 'cc-switch-data')
  const profilesRoot = path.join(configRoot, 'agy')
  const appData =
    {
      win32: 'AppData/Roaming',
      darwin: 'Library/Application Support'
    }[process.platform] ?? '.local/share'
  const store = path.join(directory, appData, 'com.ccswitch.desktop', 'app_paths.json')
  await fs.mkdir(path.dirname(store), { recursive: true })
  await fs.writeFile(store, JSON.stringify({ app_config_dir_override: configRoot }))
  await writeTranscript(directory, PROFILE_ROOT + '/default', [
    response(1, at, { output_tokens: 90 })
  ])
  const transcript = await writeTranscript(configRoot, 'agy/private/antigravity-cli/brain/used', [
    response(1, at, { output_tokens: 25 })
  ])
  assert.equal((await warmAllAgentUsageTotals())['1d'].antigravity, 25)
  for (const [method, target, code, step] of [
    ['readFile', store, 'EBUSY', 2],
    ['readdir', profilesRoot, 'EACCES', 3]
  ]) {
    const before = 25 + (step - 2) * 10
    await fs.appendFile(
      transcript,
      '\n' + JSON.stringify(response(step, at, { output_tokens: 10 }))
    )
    const read = fs[method]
    const mock = t.mock.method(fs, method, async (pathname, ...options) => {
      if (pathname === target)
        throw Object.assign(new Error('fixture path is unreadable'), { code })
      return read(pathname, ...options)
    })
    syncBuiltinESMExports()
    try {
      const totals = await warmAllAgentUsageTotals({ recheckAntigravity: true })
      assert.equal(totals['1d'].antigravity, before)
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal((await warmAllAgentUsageTotals())['1d'].antigravity, before + 10)
  }
  await fs.unlink(store)
  assert.equal((await warmAllAgentUsageTotals({ recheckAntigravity: true }))['1d'].antigravity, 90)
})

test('切换工具后在途的旧扫描不能发布排行或供新明细复用', { timeout: 6000 }, async (t) => {
  const { directory, now } = await fixture(t)
  const at = now - SECOND_MS
  const transcript = await writeTranscript(directory, `${DESKTOP_ROOT}/switch`, [
    response(1, at, { output_tokens: 20 })
  ])
  const initialTranscript = await fs.readFile(transcript)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const restore = await mockTranscriptRead(t, transcript, async function* () {
    started.resolve()
    await finish.promise
    yield initialTranscript
  })
  const previousRanking = warmAllAgentUsageTotals()
  let newDetail
  try {
    await started.promise
    await fs.appendFile(transcript, '\n' + JSON.stringify(response(2, at, { output_tokens: 10 })))
    expireUsageCache()
    newDetail = getTokenUsage('antigravity', '1d')
  } finally {
    restore()
    finish.resolve()
  }
  assert.equal(await previousRanking, undefined)
  assert.equal(getCachedTokenTotals(), undefined)
  assert.equal((await newDetail).totals.total, 30)
  assert.equal((await warmAllAgentUsageTotals())['1d'].antigravity, 30)
})

test('释放后已排队的 Antigravity 重查不会重新填充缓存', { timeout: 6000 }, async (t) => {
  const { directory, now } = await fixture(t)
  const file = await writeTranscript(directory, CLI_ROOT + '/stale-queued-read', [
    response(1, now - SECOND_MS, { output_tokens: 42 })
  ])
  await warmAllAgentUsageTotals({ includeAntigravity: false })
  const initial = await fs.readFile(file)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const restore = await mockTranscriptRead(t, file, async function* () {
    started.resolve()
    await finish.promise
    yield initial
  })
  const detail = getTokenUsage('antigravity', '1d')
  let queued
  try {
    await started.promise
    queued = warmAllAgentUsageTotals({ recheckAntigravity: true })
    await new Promise(setImmediate)
    expireUsageCache({ releaseAntigravity: true })
  } finally {
    restore()
    finish.resolve()
  }
  await detail
  assert.equal(await queued, undefined)
  const inactive = await warmAllAgentUsageTotals({ includeAntigravity: false })
  assert.equal(inactive['1d'].antigravity, undefined)
})

test('跨日回拨时新请求不复用旧的 Antigravity 截止日期', { timeout: 6000 }, async (t) => {
  const { directory, now } = await fixture(t)
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const oldest = new Date(midnight)
  oldest.setDate(oldest.getDate() - 30)
  oldest.setHours(12)
  const file = await writeTranscript(directory, CLI_ROOT + '/clock-rescan', [
    response(1, oldest.getTime(), { output_tokens: 42 })
  ])
  const initial = await fs.readFile(file)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const restore = await mockTranscriptRead(t, file, async function* () {
    started.resolve()
    await finish.promise
    yield initial
  })
  const first = getTokenUsage('antigravity', '30d')
  let afterChange
  try {
    await started.promise
    t.mock.timers.setTime(midnight - SECOND_MS)
    afterChange = getTokenUsageRange('antigravity', oldest.getTime(), midnight)
  } finally {
    restore()
    finish.resolve()
  }
  assert.equal((await first).totals.total, 42)
  assert.equal((await afterChange).totals.total, 42)
})

test('OpenCode 库无法查询或未初始化时，Antigravity 仍计入 Token 排行', async (t) => {
  const { directory, now } = await fixture(t)
  const openCodeDatabase = path.join(directory, '.local', 'share', 'opencode', 'opencode.db')
  await fs.mkdir(path.dirname(openCodeDatabase), { recursive: true })
  await writeTranscript(directory, `${DESKTOP_ROOT}/independent`, [
    response(1, now - SECOND_MS, { output_tokens: 20 })
  ])

  for (const contents of ['not a sqlite database', '']) {
    await fs.writeFile(openCodeDatabase, contents)
    if (contents === '') {
      const { DatabaseSync } = await import('node:sqlite')
      const database = new DatabaseSync(openCodeDatabase)
      database.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY)')
      database.close()
    }
    const totals = await warmAllAgentUsageTotals()
    assert.equal(totals['1d'].opencode, undefined)
    assert.equal(totals['1d'].antigravity, 20)
    assert.equal(getCachedTokenTotals()['1d'], 20)
  }
})

test('OpenCode 临时锁库时保留已知用量，与其他工具的最新结果一起计入排行', async (t) => {
  const { directory, now } = await fixture(t)
  const openCodeDatabase = path.join(directory, '.local', 'share', 'opencode', 'opencode.db')
  await fs.mkdir(path.dirname(openCodeDatabase), { recursive: true })
  const { DatabaseSync } = await import('node:sqlite')
  const writer = new DatabaseSync(openCodeDatabase)
  t.after(() => writer.close())
  writer.exec(
    "PRAGMA journal_mode=DELETE; CREATE TABLE session(id TEXT PRIMARY KEY); CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT); INSERT INTO session VALUES ('s')"
  )
  const at = now - SECOND_MS
  const message = {
    role: 'assistant',
    time: { created: at, completed: at },
    tokens: { input: 80 },
    cost: 1.25
  }
  writer
    .prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
    .run('m', 's', at, JSON.stringify(message))
  const transcript = await writeTranscript(directory, `${DESKTOP_ROOT}/team-fallback`, [
    response(1, at, { output_tokens: 20 })
  ])
  await warmAllAgentUsageTotals()
  assert.equal(getCachedTokenTotals()['1d'], 100)

  await fs.appendFile(transcript, '\n' + JSON.stringify(response(2, at, { output_tokens: 10 })))
  writer.exec('BEGIN EXCLUSIVE')
  expireUsageCache()
  assert.equal((await getTokenUsage('opencode', '1d')).totals.total, 80)
  assert.equal((await getTokenUsageRange('opencode', at, now)).totals.total, 80)
  const duringLock = await warmAllAgentUsageTotals()
  assert.equal(duringLock['1d'].opencode, 80)
  assert.equal(duringLock['1d'].antigravity, 30)
  assert.equal(getCachedTokenTotals()['1d'], 110)
  assert.equal(getCachedCostTotals()['1d'], 1.25)

  writer.exec('ROLLBACK')
  message.tokens.input = 90
  message.cost = 2
  writer.prepare('UPDATE message SET data=?').run(JSON.stringify(message))
  assert.equal((await getTokenUsage('opencode', '1d')).totals.total, 90)
  assert.equal(getCachedTokenTotals()['1d'], 120)
  assert.equal(getCachedCostTotals()['1d'], 2)
  const afterUnlock = await warmAllAgentUsageTotals()
  assert.equal(afterUnlock['1d'].opencode, 90)

  message.cost = 3
  writer.prepare('UPDATE message SET data=?').run(JSON.stringify(message))
  t.mock.timers.tick(AFTER_CACHE_MS)
  await getTokenUsage('opencode', '1d')
  assert.equal(getCachedTokenTotals()['1d'], 120)
  assert.notEqual(getCachedAgentTokenTotals(), afterUnlock)
  assert.equal(getCachedCostTotals()['1d'], 3)
})
