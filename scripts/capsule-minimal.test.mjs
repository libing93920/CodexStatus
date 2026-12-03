import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { jsx, jsxs } from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { applyCapsuleMinimalWindow } from '../src/main/windows/capsule-minimal-bounds.ts'
import {
  DEFAULT_CAPSULE_CONTENT_MODE,
  getCodexCapsuleQuota,
  getGeminiCapsuleQuota,
  normalizeCapsuleContentMode
} from '../src/shared/capsule-quota.ts'
import * as minimalQuota from '../src/renderer/src/minimal-quota.ts'
import {
  formatCompactTokens,
  formatCompactTokensDisplay
} from '../src/renderer/src/compact-tokens.ts'

const { clampProgressPercent, resolveMetricColor, resolveMinimalMetricColor } = minimalQuota

test('贴边极简球切换只调整命中区域，原生绘图窗只定位一次', () => {
  const area = { x: -800, y: 0, width: 800, height: 600 }
  const moves = []
  const shapes = []
  const win = {
    setBounds: (bounds) => moves.push(bounds),
    setShape: ([region]) => shapes.push(region)
  }
  let session = { centerX: -780, centerY: 20, anchorSize: 50 }
  for (const size of [40, 50, 50, 60, 64, 40]) {
    const applied = applyCapsuleMinimalWindow(win, { ...session, width: size, height: size }, area)
    session = applied.session
    assert.deepEqual(applied.anchor, { x: 25, y: 25, size: 64 })
  }
  assert.deepEqual(moves, [{ x: -800, y: 0, width: 64, height: 64 }])
  assert.deepEqual(
    shapes.map(({ x, y, width, height }) => [x, y, width, height]),
    [
      [5, 5, 40, 40],
      [0, 0, 50, 50],
      [0, 0, 60, 60],
      [0, 0, 64, 64],
      [5, 5, 40, 40]
    ]
  )
  const moved = applyCapsuleMinimalWindow(win, session, { ...area, x: 0 }, true)
  assert.deepEqual(moved.anchor, { x: 25, y: 25, size: 64 })
  assert.deepEqual(moves.at(-1), { x: 0, y: 0, width: 64, height: 64 })
})

test('极简额度环限制剩余百分比边界', () => {
  assert.equal(clampProgressPercent(undefined), undefined)
  assert.equal(clampProgressPercent(Number.NaN), undefined)
  assert.equal(clampProgressPercent(-1), 0)
  assert.equal(clampProgressPercent(101), 100)
  assert.equal(clampProgressPercent(72.4), 72.4)
})

test('额度状态色按浅色和深色背景分四档', () => {
  assert.deepEqual(
    [
      resolveMetricColor(100, 'remaining', 'midnight'),
      resolveMetricColor(50.01, 'remaining', 'midnight'),
      resolveMetricColor(50, 'remaining', 'midnight'),
      resolveMetricColor(25, 'remaining', 'midnight'),
      resolveMetricColor(24.99, 'remaining', 'midnight'),
      resolveMetricColor(10, 'remaining', 'midnight'),
      resolveMetricColor(9.99, 'remaining', 'midnight')
    ],
    ['#4ADE80', '#4ADE80', '#FACC15', '#FACC15', '#FB923C', '#FB923C', '#F87171']
  )
  assert.deepEqual(
    [
      resolveMetricColor(100, 'remaining', 'poster'),
      resolveMetricColor(50.01, 'remaining', 'poster'),
      resolveMetricColor(50, 'remaining', 'poster'),
      resolveMetricColor(25, 'remaining', 'poster'),
      resolveMetricColor(24.99, 'remaining', 'poster'),
      resolveMetricColor(10, 'remaining', 'poster'),
      resolveMetricColor(9.99, 'remaining', 'poster')
    ],
    ['#15803D', '#15803D', '#A16207', '#A16207', '#C2410C', '#C2410C', '#B91C1C']
  )
})

test('使用率模式按等价剩余额度取色', () => {
  assert.deepEqual(
    [
      resolveMetricColor(0, 'used', 'midnight'),
      resolveMetricColor(50, 'used', 'midnight'),
      resolveMetricColor(90, 'used', 'midnight'),
      resolveMetricColor(91, 'used', 'midnight')
    ],
    ['#4ADE80', '#FACC15', '#FB923C', '#F87171']
  )
})

test('浅色主题极简额度色复用统一分段色', () => {
  assert.equal(resolveMinimalMetricColor(0, 'poster'), '#B91C1C')
  assert.equal(resolveMinimalMetricColor(100, 'poster'), '#15803D')
  assert.equal(resolveMinimalMetricColor(undefined, 'swiss'), '#1f2937')
})

test('深色主题极简额度色使用深色调色板', () => {
  assert.equal(resolveMinimalMetricColor(0, 'titan'), '#F87171')
  assert.equal(resolveMinimalMetricColor(100, 'titan'), '#4ADE80')
})

test('胶囊内容模式默认 single，旧配置与非法值回退 single', () => {
  assert.equal(DEFAULT_CAPSULE_CONTENT_MODE, 'single')
  assert.equal(normalizeCapsuleContentMode(undefined), 'single')
  assert.equal(normalizeCapsuleContentMode('invalid'), 'single')
  assert.equal(normalizeCapsuleContentMode('multi'), 'multi')
})

test('Codex 胶囊额度仅接受真实订阅来源和精确周期', () => {
  const windows = [
    { id: 'primary', remainingPercent: undefined },
    { id: 'primary', remainingPercent: 0 },
    { id: 'secondary', remainingPercent: 100 },
    { id: 'daily', windowMinutes: 1440, remainingPercent: 25 },
    { id: 'mystery', windowMinutes: 999, remainingPercent: 15 },
    { id: 'primary', windowMinutes: 999, remainingPercent: 10 },
    { id: 'secondary', remainingPercent: Number.NaN }
  ]
  assert.deepEqual(
    getCodexCapsuleQuota({ authMode: 'none', rateLimitSource: 'local', rateLimits: windows }),
    { fiveHour: 0, weekly: 100 }
  )
  assert.deepEqual(
    getCodexCapsuleQuota({
      agentId: 'codex',
      authMode: 'chatgpt',
      rateLimitSource: 'official',
      rateLimits: windows
    }),
    { fiveHour: 0, weekly: 100 }
  )
  assert.equal(
    getCodexCapsuleQuota({
      authMode: 'api',
      rateLimitSource: 'local',
      rateLimits: [{ id: 'primary', remainingPercent: 50 }]
    }),
    undefined
  )
  assert.equal(
    getCodexCapsuleQuota({
      authMode: 'chatgpt',
      rateLimitSource: 'none',
      rateLimits: [{ id: 'primary', remainingPercent: 50 }]
    }),
    undefined
  )
  assert.equal(
    getCodexCapsuleQuota({
      authMode: 'none',
      rateLimitSource: 'official',
      rateLimits: [{ id: 'primary', remainingPercent: 50 }]
    }),
    undefined
  )
  assert.equal(
    getCodexCapsuleQuota({
      agentId: 'claude',
      authMode: 'api',
      rateLimitSource: 'local',
      rateLimits: windows
    }),
    undefined
  )
})

test('Gemini 胶囊额度只投影已验证窗口并保留 0% 与 100%', () => {
  assert.deepEqual(
    getGeminiCapsuleQuota({
      '5h': { remainingPercent: 0, validUntilMs: 10 },
      '7d': { remainingPercent: 100, validUntilMs: 10 },
      daily: { remainingPercent: 45, validUntilMs: 10 }
    }),
    { fiveHour: 0, weekly: 100 }
  )
  assert.equal(
    getGeminiCapsuleQuota({ '5h': { remainingPercent: 101, validUntilMs: 10 } }),
    undefined
  )
  assert.equal(getGeminiCapsuleQuota(undefined), undefined)
})

test('中文紧凑 token 格式:万级取整,亿级保留当前格式', () => {
  assert.equal(formatCompactTokens(9999, 'zh-CN'), '9999')
  assert.equal(formatCompactTokens(12600, 'zh-CN'), '1.3万')
  assert.equal(formatCompactTokensDisplay(10000, 'zh-CN'), '1万')
  assert.equal(formatCompactTokensDisplay(12600, 'zh-CN'), '1万')
  assert.equal(formatCompactTokensDisplay(126000, 'zh-CN'), '13万')
  assert.equal(formatCompactTokensDisplay(15600, 'zh-CN'), '2万')
  assert.equal(formatCompactTokensDisplay(12600000, 'zh-CN'), '1260万')
  assert.equal(formatCompactTokensDisplay(99999999, 'zh-CN'), '10000万')
  assert.equal(formatCompactTokens(100000000, 'zh-CN'), '1亿')
  assert.equal(formatCompactTokens(120000000, 'zh-CN'), '1.2亿')
  assert.equal(formatCompactTokens(300000000, 'zh-CN'), '3亿')
  assert.equal(formatCompactTokensDisplay(100000000, 'zh-CN'), '1亿')
})

test('英文紧凑 token 格式保持 K/M/B 规则', () => {
  assert.equal(formatCompactTokens(12600, 'en-US'), '12.6K')
  assert.equal(formatCompactTokens(1200000, 'en-US'), '1.2M')
  assert.equal(formatCompactTokens(3000000000, 'en-US'), '3B')
})

test('胶囊悬浮提示保留 Codex 原周期，并按已知周期汇总 Antigravity', async () => {
  const source = await readFile(
    new URL('../src/renderer/src/CapsuleHover.tsx', import.meta.url),
    'utf8'
  )
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX
    }
  })

  const daily = { id: 'daily', windowMinutes: 1440, remainingPercent: 10 }
  const short = { id: 'primary', windowMinutes: 300, remainingPercent: 65 }
  const weekly = { id: 'secondary', windowMinutes: 10080, remainingPercent: 80 }
  const codexExpected = [
    ['5h', '65%'],
    ['7d', '80%']
  ]
  const unknownPeriod = { id: 'primary', remainingPercent: 5 }
  const cases = [
    { agentId: 'codex', rateLimits: [daily, short, weekly], expected: codexExpected },
    {
      rateLimits: [
        daily,
        { ...short, windowMinutes: undefined },
        { ...weekly, windowMinutes: undefined }
      ],
      expected: codexExpected
    },
    {
      agentId: 'antigravity',
      rateLimits: [
        unknownPeriod,
        daily,
        { ...short, remainingPercent: undefined },
        short,
        { ...short, remainingPercent: 0 },
        weekly
      ],
      expected: [
        ['5h', '0%'],
        ['7d', '80%']
      ]
    },
    { agentId: 'antigravity', rateLimits: [unknownPeriod], expected: [] }
  ]
  for (const { expected, ...snapshot } of cases) {
    const exports = {}
    const modules = {
      react: {
        useEffect: () => undefined,
        useState: (initial) => [typeof initial === 'function' ? initial() : initial]
      },
      'react/jsx-runtime': { jsx, jsxs },
      '../../shared/capsule': {
        createEmptySnapshot: () => snapshot,
        DEFAULT_SETTINGS: { theme: 'midnight' }
      },
      './minimal-quota': minimalQuota,
      './capsule-hover.css': {}
    }
    runInNewContext(outputText, { exports, require: (name) => modules[name] })
    const values = Array.from(
      renderToStaticMarkup(exports.default()).matchAll(
        /class="team-row__tooltip-label">([^<]+)<\/span><strong[^>]*>([^<]+)<\/strong>/g
      ),
      ([, label, remaining]) => [label, remaining]
    )
    assert.deepEqual(values, expected)
  }
})
