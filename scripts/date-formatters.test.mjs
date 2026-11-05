/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const formatterSource = await readFile(
  resolve(repositoryRoot, 'src/renderer/src/formatters.ts'),
  'utf8'
)
const formatterCode = ts.transpileModule(formatterSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS
  }
}).outputText

const HostDate = Date
const HostDateTimeFormat = Intl.DateTimeFormat

function createFormatterHarness(initialNow = HostDate.parse('2024-03-01T12:00:00.000Z')) {
  let now = initialNow
  let systemOffset = new HostDate(initialNow).getTimezoneOffset()
  let targetOffset = systemOffset
  let formatterConstructorCount = 0

  class ControlledDate extends HostDate {
    constructor(...args) {
      super(...(args.length === 0 ? [now] : args))
    }

    static now() {
      return now
    }

    getTimezoneOffset() {
      return this.getTime() === now ? systemOffset : targetOffset
    }
  }

  class CountedDateTimeFormat extends HostDateTimeFormat {
    constructor(...args) {
      formatterConstructorCount += 1
      super(...args)
    }
  }

  const module = { exports: {} }
  const context = vm.createContext({
    Date: ControlledDate,
    Intl: { DateTimeFormat: CountedDateTimeFormat },
    exports: module.exports,
    module,
    require(name) {
      if (name === '../../shared/capsule') {
        return {
          MAX_REFRESH_INTERVAL_SECONDS: 3600,
          MIN_REFRESH_INTERVAL_SECONDS: 10,
          REFRESH_INTERVAL_OPTIONS: []
        }
      }
      if (name === './copy') {
        return { COPY: { 'zh-CN': { today: '今天' }, 'en-US': { today: 'Today' } } }
      }
      if (name === './minimal-quota') return { resolveMetricColor: () => '' }
      if (name === './compact-tokens') {
        return { formatCompactTokens: () => '', formatCompactTokensDisplay: () => '' }
      }
      throw new Error(`Unexpected formatter dependency: ${name}`)
    }
  })
  vm.runInContext(formatterCode, context)

  return {
    exports: module.exports,
    formatterCount: () => formatterConstructorCount,
    setNow(value) {
      now = value
      systemOffset = new HostDate(value).getTimezoneOffset()
    },
    setTargetOffset(value) {
      targetOffset = value
    }
  }
}

function expectedAbsoluteDate(value, locale, nowMs) {
  if (!value) return '--'
  const date = new HostDate(value)
  if (Number.isNaN(date.getTime())) return '--'

  const now = new HostDate(nowMs)
  const sameYear = date.getFullYear() === now.getFullYear()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()

  if (locale === 'zh-CN') {
    const time = new HostDateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit'
    }).format(date)
    if (sameDay) return `今天 ${time}`
    return sameYear
      ? `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
      : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${time}`
  }

  const time = new HostDateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit'
  }).format(date)
  if (sameDay) return `Today, ${time}`
  const dateText = sameYear
    ? new HostDateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(date)
    : new HostDateTimeFormat('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      }).format(date)
  return `${dateText}, ${time}`
}

function expectedCapsuleResetTime(value, locale, nowMs) {
  if (!value) return '--'
  const date = new HostDate(value)
  if (Number.isNaN(date.getTime())) return '--'

  const now = new HostDate(nowMs)
  const time = new HostDateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit'
  }).format(date)
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return time

  const monthDay = new HostDateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric'
  }).format(date)
  return `${monthDay} ${time}`
}

function makeDate(dayOffset, hour = 12) {
  const date = new HostDate('2024-01-01T00:00:00.000Z')
  date.setUTCDate(date.getUTCDate() + dayOffset)
  date.setUTCHours(hour)
  return date.toISOString()
}

test('date formatter results match Intl across locales and calendar boundaries', () => {
  const harness = createFormatterHarness(HostDate.parse('2024-12-31T23:30:00.000Z'))
  const cases = [
    ['2024-12-31T20:15:00.000Z', 'zh-CN'],
    ['2025-01-01T01:15:00.000Z', 'zh-CN'],
    ['2023-03-01T08:15:00.000Z', 'zh-CN'],
    ['2024-12-31T20:15:00.000Z', 'en-US'],
    ['2025-01-01T01:15:00.000Z', 'en-US'],
    ['2023-03-01T08:15:00.000Z', 'en-US']
  ]

  for (const [value, locale] of cases) {
    assert.equal(
      harness.exports.formatAbsoluteDate(value, locale),
      expectedAbsoluteDate(value, locale, HostDate.parse('2024-12-31T23:30:00.000Z'))
    )
    assert.equal(
      harness.exports.formatCapsuleResetTime(value, locale),
      expectedCapsuleResetTime(value, locale, HostDate.parse('2024-12-31T23:30:00.000Z'))
    )
  }
})

test('missing and invalid values do not construct Intl formatters', () => {
  const harness = createFormatterHarness()
  for (const value of [undefined, '', 'not-a-date']) {
    assert.equal(harness.exports.formatAbsoluteDate(value, 'zh-CN'), '--')
    assert.equal(harness.exports.formatCapsuleResetTime(value, 'en-US'), '--')
  }
  assert.equal(harness.formatterCount(), 0)
})

test('repeated calls reuse formatted text and refresh after local date or target offset changes', () => {
  const harness = createFormatterHarness(HostDate.parse('2024-03-01T12:00:00.000Z'))
  const target = '2024-03-02T12:00:00.000Z'

  const firstText = harness.exports.formatAbsoluteDate(target, 'en-US')
  const firstCount = harness.formatterCount()
  assert.equal(harness.exports.formatAbsoluteDate(target, 'en-US'), firstText)
  assert.equal(harness.formatterCount(), firstCount)

  const targetMs = HostDate.parse(target)
  harness.setNow(targetMs)
  assert.equal(
    harness.exports.formatAbsoluteDate(target, 'en-US'),
    expectedAbsoluteDate(target, 'en-US', targetMs)
  )
  assert.ok(harness.formatterCount() > firstCount)

  harness.setNow(targetMs + 1000)
  const beforeOffsetChange = harness.formatterCount()
  harness.setTargetOffset(new HostDate(targetMs).getTimezoneOffset() + 60)
  harness.exports.formatAbsoluteDate(target, 'en-US')
  assert.ok(harness.formatterCount() > beforeOffsetChange)
})

test('each formatter cache evicts its oldest text after 16 distinct entries', () => {
  for (const format of ['formatAbsoluteDate', 'formatCapsuleResetTime']) {
    const harness = createFormatterHarness()
    const values = Array.from({ length: 17 }, (_, index) => makeDate(index, 12))

    harness.exports[format](values[0], 'zh-CN')
    for (const value of values.slice(1, 16)) harness.exports[format](value, 'zh-CN')
    const countAfterSixteenEntries = harness.formatterCount()
    harness.exports[format](values[0], 'zh-CN')
    assert.equal(harness.formatterCount(), countAfterSixteenEntries)

    harness.exports[format](values[16], 'zh-CN')
    const countAfterSeventeenthEntry = harness.formatterCount()
    harness.exports[format](values[0], 'zh-CN')
    assert.ok(harness.formatterCount() > countAfterSeventeenthEntry)
  }
})
