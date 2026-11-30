/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const usageSource = await readFile(
  resolve(repositoryRoot, 'src/renderer/src/components/usage.tsx'),
  'utf8'
)
const controlsSource = await readFile(
  resolve(repositoryRoot, 'src/renderer/src/components/controls.tsx'),
  'utf8'
)
const appSource = await readFile(resolve(repositoryRoot, 'src/renderer/src/App.tsx'), 'utf8')
const appFile = ts.createSourceFile('App.tsx', appSource, ts.ScriptTarget.Latest, true)
const element = (type, props) => ({ type, props })

function findNode(root, predicate) {
  if (predicate(root)) return root
  for (const child of root.getChildren()) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return undefined
}

function loadRendererModule(source, globals) {
  const module = { exports: {} }
  const context = vm.createContext({ exports: module.exports, module, ...globals })
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX
    }
  }).outputText
  vm.runInContext(compiled, context)
  return module.exports
}

function createUsageCardHarness(codexStatus) {
  const hookState = []
  const effectDeps = []
  const effectCleanups = []
  let hookIndex = 0
  let scheduledEffects = []

  const react = {
    useState(initialValue) {
      const index = hookIndex++
      if (!(index in hookState)) {
        hookState[index] = typeof initialValue === 'function' ? initialValue() : initialValue
      }
      return [
        hookState[index],
        (nextValue) => {
          hookState[index] =
            typeof nextValue === 'function' ? nextValue(hookState[index]) : nextValue
        }
      ]
    },
    useRef(initialValue) {
      const index = hookIndex++
      if (!(index in hookState)) hookState[index] = { current: initialValue }
      return hookState[index]
    },
    useEffect(create, dependencies) {
      const index = hookIndex++
      const previous = effectDeps[index]
      const unchanged =
        dependencies !== undefined &&
        previous !== undefined &&
        dependencies.length === previous.length &&
        dependencies.every((dependency, i) => Object.is(dependency, previous[i]))
      if (!unchanged) scheduledEffects.push({ index, create, dependencies })
    }
  }

  const copy = {
    usage: 'Usage',
    usage1d: '1d',
    usage7d: '7d',
    usage30d: '30d',
    rangeCustom: 'Custom',
    refreshing: 'Refreshing',
    usageEmpty: 'Empty',
    usageTotal: 'Total',
    usageInput: 'Input',
    usageOutput: 'Output',
    usageCacheHit: 'Cache hit',
    usageCost: 'Cost',
    usageEstimated: 'Estimated',
    spendReal: 'Real spend',
    usageCached: 'Cached',
    usageReasoning: 'Reasoning',
    modelUsage: 'Models',
    modelOther: 'Other'
  }
  const components = loadRendererModule(usageSource, {
    require(name) {
      if (name === 'react') return react
      if (name === 'react/jsx-runtime') return { jsx: element, jsxs: element }
      if (name === '../copy') return { COPY: { 'en-US': copy, 'zh-CN': copy } }
      if (name === '../formatters') {
        return {
          createMetricProgressStyle: () => ({}),
          formatAbsoluteDate: () => '',
          formatCacheHit: () => '0%',
          formatCapsuleResetTime: () => '',
          formatCompactTokens: (value) => String(value),
          formatDayLabel: () => '',
          formatRelativeDuration: () => '',
          formatUsd: (value) => `$${value}`,
          shouldShowDateLabel: () => true
        }
      }
      if (name === '../ui-constants') return { PANEL_TAB_MOTION_CLEAR_MS: 300 }
      if (name === './controls') return { SegmentedControl: () => null }
      if (name === './icons') return { ChevronDownIcon: () => null, WindowKeeperIcon: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
    window: { codexStatus, clearTimeout: () => 0, setTimeout: () => 1 }
  })

  function render(props) {
    hookIndex = 0
    scheduledEffects = []
    const tree = components.UsageCard({ visible: true, ...props })
    return { tree, effects: scheduledEffects }
  }

  function commit(effects) {
    for (const effect of effects) {
      effectCleanups[effect.index]?.()
      effectDeps[effect.index] = effect.dependencies
      effectCleanups[effect.index] = effect.create()
    }
  }

  return { render, commit, exports: components }
}

function findElement(root, predicate) {
  if (!root || typeof root !== 'object') return undefined
  if (predicate(root)) return root
  const children = Array.isArray(root) ? root : Object.values(root.props ?? {})
  for (const child of children) {
    const found = findElement(child, predicate)
    if (found) return found
  }
  return undefined
}

function usageOverview(cost) {
  return {
    available: true,
    generatedAt: 'snapshot',
    days: [{ date: '2026-10-19', input: 100, cachedInput: 20, output: 50, reasoning: 0, cost }],
    totals: { input: 100, cachedInput: 20, output: 50, reasoning: 0, total: 150, cost },
    models: []
  }
}

function costValue(view, exports) {
  const item = findElement(
    view.tree,
    (node) => node.type === exports.UsageSummaryItem && node.props.label === 'Cost'
  )
  return item?.props.value
}

function realSpendHint(view) {
  return Boolean(
    findElement(
      view.tree,
      (node) =>
        node.props?.className === 'usage-card__spend-hint' && node.props.children === 'Real spend'
    )
  )
}

async function flushPromises() {
  await Promise.resolve()
  await Promise.resolve()
}

test('token usage refreshes for each snapshot and ignores results from an older snapshot', async () => {
  const tokenRequests = []
  const harness = createUsageCardHarness({
    getTokenUsage(window) {
      return new Promise((resolve) => tokenRequests.push({ window, resolve }))
    },
    getSpendUsage() {
      throw new Error('non-API mode must not request billed spend')
    }
  })
  const firstProps = { locale: 'en-US', authMode: 'chatgpt', generatedAt: 'snapshot-1' }
  const firstView = harness.render(firstProps)
  harness.commit(firstView.effects)
  const nextProps = { ...firstProps, generatedAt: 'snapshot-2' }
  const nextView = harness.render(nextProps)
  harness.commit(nextView.effects)

  assert.deepEqual(
    tokenRequests.map((request) => request.window),
    ['1d', '7d', '30d', '1d', '7d', '30d']
  )
  for (const request of tokenRequests.slice(0, 3)) request.resolve(usageOverview(111))
  for (const request of tokenRequests.slice(3)) request.resolve(usageOverview(222))
  await flushPromises()

  const currentView = harness.render(nextProps)
  assert.equal(costValue(currentView, harness.exports), '$222')
})

test('预设区间保留上次成功结果，成功返回空用量时清除旧数据', async () => {
  let response = (window) => {
    if (window === '7d') return Promise.reject(new Error('temporary read failure'))
    const overview = usageOverview(1.25)
    overview.models = [{ model: 'model', total: 150, cost: 1.25 }]
    return Promise.resolve(overview)
  }
  const harness = createUsageCardHarness({
    getTokenUsage: (window) => response(window),
    getSpendUsage: () => Promise.resolve({ available: false })
  })
  const props = { locale: 'en-US', authMode: 'api' }
  const refresh = async (generatedAt) => {
    const nextProps = { ...props, generatedAt }
    harness.commit(harness.render(nextProps).effects)
    await flushPromises()
    return harness.render(nextProps)
  }
  const emptyText = (view) =>
    findElement(view.tree, (node) => node.props?.className === 'usage-card__empty')?.props.children

  const initial = await refresh('initial')
  assert.equal(costValue(initial, harness.exports), '$1.25')
  response = () => Promise.reject(new Error('database is locked'))
  const duringLock = await refresh('locked')
  assert.equal(costValue(duringLock, harness.exports), '$1.25')
  assert.ok(findElement(duringLock.tree, (node) => node.type === harness.exports.ModelLeaderboard))

  const selector = findElement(duringLock.tree, (node) => Array.isArray(node.props?.options))
  selector.props.onChange('7d')
  assert.equal(emptyText(harness.render({ ...props, generatedAt: 'locked' })), 'Empty')
  selector.props.onChange('1d')

  response = () => Promise.resolve({ ...usageOverview(0), available: false, days: [] })
  const afterUnlock = await refresh('unlocked')
  assert.equal(emptyText(afterUnlock), 'Empty')
  assert.equal(
    findElement(afterUnlock.tree, (node) => node.type === harness.exports.ModelLeaderboard),
    undefined
  )
})

test('real spend is cleared outside API mode and unavailable API spend falls back to estimate', async () => {
  const tokenRequests = []
  const spendRequests = []
  const harness = createUsageCardHarness({
    getTokenUsage(window) {
      const batch = Math.floor(tokenRequests.length / 3)
      tokenRequests.push(window)
      return Promise.resolve(usageOverview([7, 9, 11, 13][batch]))
    },
    getSpendUsage(window) {
      return new Promise((resolve) => spendRequests.push({ window, resolve }))
    }
  })
  const apiProps = { locale: 'en-US', authMode: 'api', generatedAt: 'snapshot-1' }
  const initialView = harness.render(apiProps)
  harness.commit(initialView.effects)
  await flushPromises()
  for (const request of spendRequests) {
    request.resolve({ available: true, generatedAt: 'billing-1', days: [], total: 42 })
  }
  await flushPromises()
  const loadedApiView = harness.render(apiProps)
  assert.equal(costValue(loadedApiView, harness.exports), '$42')
  assert.equal(realSpendHint(loadedApiView), true)

  const authProps = { ...apiProps, authMode: 'chatgpt', generatedAt: 'snapshot-2' }
  const authView = harness.render(authProps)
  harness.commit(authView.effects)
  await flushPromises()
  const loadedAuthView = harness.render(authProps)
  assert.equal(costValue(loadedAuthView, harness.exports), '$9')
  assert.equal(realSpendHint(loadedAuthView), false)

  const refreshedApiProps = { ...apiProps, generatedAt: 'snapshot-3' }
  const refreshedApiView = harness.render(refreshedApiProps)
  harness.commit(refreshedApiView.effects)
  await flushPromises()
  const waitingForBillingView = harness.render(refreshedApiProps)
  assert.equal(costValue(waitingForBillingView, harness.exports), '$11')
  assert.equal(realSpendHint(waitingForBillingView), false)
  assert.equal(spendRequests.length, 6)

  const nextRefreshProps = { ...refreshedApiProps, generatedAt: 'snapshot-4' }
  const nextRefreshView = harness.render(nextRefreshProps)
  harness.commit(nextRefreshView.effects)
  await flushPromises()
  const clearedRefreshView = harness.render(nextRefreshProps)
  assert.equal(costValue(clearedRefreshView, harness.exports), '$13')
  assert.equal(realSpendHint(clearedRefreshView), false)
  assert.equal(spendRequests.length, 9)

  for (const request of spendRequests.slice(3, 6)) {
    request.resolve({ available: true, generatedAt: 'late-billing', days: [], total: 99 })
  }
  await flushPromises()
  const afterLateResultView = harness.render(nextRefreshProps)
  assert.equal(costValue(afterLateResultView, harness.exports), '$13')
  assert.equal(realSpendHint(afterLateResultView), false)

  for (const request of spendRequests.slice(6, 9)) {
    request.resolve({ available: false, generatedAt: 'billing-2', days: [], total: 0 })
  }
  await flushPromises()
  const unavailableBillingView = harness.render(nextRefreshProps)
  assert.equal(costValue(unavailableBillingView, harness.exports), '$13')
  assert.equal(realSpendHint(unavailableBillingView), false)
})

test('Antigravity 用量卡在预设和自定义区间只展示 Token', async () => {
  const overview = usageOverview(7)
  overview.models = [{ model: 'gemini', total: 150, cost: 7 }]
  const harness = createUsageCardHarness({
    getTokenUsage(window) {
      return Promise.resolve(
        window === '1d'
          ? overview
          : { ...overview, days: [...overview.days, { ...overview.days[0], date: '2026-10-20' }] }
      )
    },
    getTokenUsageRange: () => Promise.resolve(overview),
    getSpendUsage: () => assert.fail('Token-only usage must not request billed spend')
  })
  const props = { locale: 'en-US', authMode: 'api', showCost: false }
  harness.commit(harness.render(props).effects)
  await flushPromises()

  const presetView = harness.render(props)
  const summary = findElement(
    presetView.tree,
    (node) => node.props?.className === 'usage-summary usage-summary--tokens-only'
  )
  assert.ok(summary)
  assert.equal(summary.props.children.filter(Boolean).length, 4)
  assert.ok(findElement(presetView.tree, (node) => node.type === harness.exports.UsageBar))
  const leaderboard = findElement(
    presetView.tree,
    (node) => node.type === harness.exports.ModelLeaderboard
  )
  const modelTree = harness.exports.ModelLeaderboard(leaderboard.props)
  const modelMeta = findElement(modelTree, (node) => node.props?.className === 'model-board__meta')
  assert.equal(modelMeta.props.children, '100% · 150')

  const selector = findElement(presetView.tree, (node) => Array.isArray(node.props?.options))
  selector.props.onChange('7d')
  const chartView = harness.render(props)
  const column = findElement(chartView.tree, (node) => node.props?.className === 'usage-chart__col')
  column.props.onMouseEnter()
  const tooltip = findElement(
    harness.render(props).tree,
    (node) => node.type === harness.exports.UsageTooltip
  )
  const tooltipTree = harness.exports.UsageTooltip(tooltip.props)
  assert.equal(
    findElement(tooltipTree, (node) => node.props?.className?.includes('usage-tooltip__cost')),
    undefined
  )

  selector.props.onChange('custom')
  const range = findElement(
    harness.render(props).tree,
    (node) => node.type === harness.exports.RangePanel
  )
  range.props.onCustom(1, 2)
  harness.commit(harness.render(props).effects)
  await flushPromises()
  const customView = harness.render(props)
  assert.equal(costValue(customView, harness.exports), undefined)
  assert.equal(
    findElement(customView.tree, (node) => node.props?.className === 'usage-card__spend-hint'),
    undefined
  )
  assert.ok(findElement(customView.tree, (node) => node.type === harness.exports.UsageBar))
})

test('自定义区间刷新时保留结果，更换区间后忽略旧请求', async () => {
  const requests = []
  const harness = createUsageCardHarness({
    getTokenUsage: () => Promise.resolve(usageOverview(0)),
    getTokenUsageRange(startMs, endMs) {
      return new Promise((resolve, reject) => requests.push({ startMs, endMs, resolve, reject }))
    }
  })
  let props = { locale: 'en-US', authMode: 'antigravity', showCost: false, generatedAt: 'first' }
  const render = () => {
    const view = harness.render(props)
    harness.commit(view.effects)
    return view.tree
  }
  const selectRange = (startMs, endMs) => {
    findElement(render(), (node) => Array.isArray(node.props?.options)).props.onChange('custom')
    findElement(render(), (node) => node.type === harness.exports.RangePanel).props.onCustom(
      startMs,
      endMs
    )
    render()
  }
  const modelTotal = () =>
    findElement(render(), (node) => node.type === harness.exports.ModelLeaderboard)?.props.models[0]
      .total
  const complete = async (index, total) => {
    const overview = usageOverview(0)
    overview.models = [{ model: 'gemini', total, cost: 0 }]
    requests[index].resolve(overview)
    await flushPromises()
  }

  selectRange(1, 2)
  await complete(0, 150)
  props = { ...props, generatedAt: 'second' }
  assert.equal(modelTotal(), 150)
  await complete(1, 225)
  assert.equal(modelTotal(), 225)

  props = { ...props, generatedAt: 'failed' }
  render()
  requests[2].reject(new Error('temporary read failure'))
  await flushPromises()
  assert.equal(modelTotal(), 225)

  props = { ...props, generatedAt: 'third' }
  render()
  selectRange(2, 3)
  assert.equal(modelTotal(), undefined)
  assert.deepEqual(
    requests.map(({ startMs, endMs }) => [startMs, endMs]),
    [
      [1, 2],
      [1, 2],
      [1, 2],
      [1, 2],
      [2, 3]
    ]
  )
  await complete(4, 400)
  await complete(3, 999)
  assert.equal(modelTotal(), 400)
})

test('隐藏详情时暂停用量与账单请求，重开重查自定义区间并忽略旧结果', async () => {
  const preset = []
  const billing = []
  const ranges = []
  const defer = (queue, ...args) => new Promise((resolve) => queue.push({ args, resolve }))
  const harness = createUsageCardHarness({
    getTokenUsage: (window) => defer(preset, window),
    getSpendUsage: (window) => defer(billing, window),
    getTokenUsageRange: (start, end) => defer(ranges, start, end)
  })
  const props = { locale: 'en-US', authMode: 'api' }
  const render = (visible, generatedAt) => {
    const view = harness.render({ ...props, visible, generatedAt })
    harness.commit(view.effects)
    return view
  }
  const requestCounts = () => [preset.length, billing.length, ranges.length]
  render(false, 'initial')
  render(false, 'updated while hidden')
  assert.deepEqual(requestCounts(), [0, 0, 0])

  let view = render(true, 'updated while hidden')
  assert.deepEqual(requestCounts(), [3, 3, 0])
  findElement(view.tree, (node) => Array.isArray(node.props?.options)).props.onChange('custom')
  view = render(true, 'updated while hidden')
  findElement(view.tree, (node) => node.type === harness.exports.RangePanel).props.onCustom(10, 20)
  render(true, 'updated while hidden')
  ranges[0].resolve(usageOverview(4))
  await flushPromises()

  render(true, 'refresh before hide')
  render(false, 'refresh before hide')
  render(false, 'latest')
  assert.deepEqual(requestCounts(), [6, 6, 2])

  view = render(true, 'latest')
  assert.equal(costValue(view, harness.exports), '$4')
  assert.deepEqual(requestCounts(), [9, 9, 3])
  assert.deepEqual(
    ranges.map((request) => request.args),
    [
      [10, 20],
      [10, 20],
      [10, 20]
    ]
  )
  ranges[2].resolve(usageOverview(8))
  ranges[1].resolve(usageOverview(99))
  await flushPromises()
  assert.equal(costValue(render(true, 'latest'), harness.exports), '$8')
  assert.deepEqual(requestCounts(), [9, 9, 3])
})

test('同一快照重开时重新查询，但在成功前保留真实账单', async () => {
  const bills = []
  const harness = createUsageCardHarness({
    getTokenUsage: () => Promise.resolve(usageOverview(5)),
    getSpendUsage: () => new Promise((resolve) => bills.push(resolve))
  })
  const render = (visible) => {
    const view = harness.render({ locale: 'en-US', authMode: 'api', generatedAt: 'same', visible })
    harness.commit(view.effects)
    return view
  }
  render(true)
  for (const resolve of bills) resolve({ available: true, days: [], total: 42 })
  await flushPromises()
  render(false)
  render(true)
  assert.equal(bills.length, 6)
  assert.equal(costValue(render(true), harness.exports), '$42')
})

test('隐藏时换 API 快照，揭幕首帧只使用估算直至新账单到达', async () => {
  const bills = []
  const harness = createUsageCardHarness({
    getTokenUsage: () => Promise.resolve(usageOverview(5)),
    getSpendUsage: () => new Promise((resolve) => bills.push(resolve))
  })
  const render = (visible, generatedAt) => {
    const view = harness.render({ locale: 'en-US', authMode: 'api', visible, generatedAt })
    harness.commit(view.effects)
    return view
  }
  render(true, 'account-a')
  for (const resolve of bills) resolve({ available: true, days: [], total: 42 })
  await flushPromises()
  assert.equal(costValue(render(true, 'account-a'), harness.exports), '$42')

  render(false, 'account-a')
  const hidden = render(false, 'account-b')
  assert.equal(costValue(hidden, harness.exports), '$5')
  assert.equal(realSpendHint(hidden), false)
  assert.equal(bills.length, 3)

  const firstVisible = render(true, 'account-b')
  assert.equal(costValue(firstVisible, harness.exports), '$5')
  assert.equal(realSpendHint(firstVisible), false)
  assert.equal(bills.length, 6)
  for (const resolve of bills.slice(3)) resolve({ available: true, days: [], total: 88 })
  await flushPromises()
  assert.equal(costValue(render(true, 'account-b'), harness.exports), '$88')
})

test('团队用量提示区分 Antigravity 未上报和显式零用量', () => {
  const { TeamUsageRow } = loadRendererModule(controlsSource, {
    require(name) {
      if (name === 'react/jsx-runtime') return { jsx: element, jsxs: element }
      if (name === '../formatters') return { formatCompactTokensDisplay: String }
      return {}
    }
  })
  for (const [tokensByAgent, expected] of [
    [{ codex: 5 }, '--'],
    [{ codex: 5, antigravity: 0 }, '0'],
    [{ codex: 5, antigravity: 20 }, '20']
  ]) {
    const tree = TeamUsageRow({ rank: 1, tokensByAgent, maxValue: 25, locale: 'en-US' })
    const tooltip = findElement(tree, (node) => node.props?.role === 'tooltip')
    const row = findElement(
      tooltip,
      (node) =>
        node.props?.className === 'team-row__tooltip-row' &&
        node.props.children[1].props.children === 'Antigravity'
    )
    assert.equal(row.props.children[2].props.children, expected)
  }
})

test('App 按 Agent 重置用量卡，Antigravity 使用独立用量时间戳', () => {
  const usageCard = findNode(
    appFile,
    (node) => ts.isJsxSelfClosingElement(node) && node.tagName.getText(appFile) === 'UsageCard'
  )
  assert.ok(usageCard, 'missing UsageCard render')
  const prop = (name) => {
    const attribute = usageCard.attributes.properties.find(
      (item) => ts.isJsxAttribute(item) && item.name.getText(appFile) === name
    )
    assert.ok(attribute && ts.isJsxExpression(attribute.initializer), `missing ${name} prop`)
    return attribute.initializer.expression.getText(appFile)
  }
  assert.equal(prop('key'), 'settings.agentId')
  assert.equal(prop('visible'), 'panelVisible')
  const snapshot = { tokenUsageUpdatedAt: 'tokens-time', generatedAt: 'quota-time' }
  for (const [isAntigravity, expectedTime] of [
    [true, 'tokens-time'],
    [false, 'quota-time']
  ]) {
    assert.equal(vm.runInNewContext(prop('generatedAt'), { isAntigravity, snapshot }), expectedTime)
    assert.equal(vm.runInNewContext(prop('showCost'), { isAntigravity }), !isAntigravity)
  }
})

test('Antigravity 详情区分安装失败、等待同步和过期，Node 提示只在无可用额度时显示', () => {
  const declaration = findNode(
    appFile,
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'resolveAntigravitySidecarNotice'
  )
  assert.ok(declaration)
  const { outputText } = ts.transpileModule(declaration.getText(appFile), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  })
  const resolveNotice = vm.runInNewContext(`${outputText}\nresolveAntigravitySidecarNotice`)
  const status = { installed: true, nodeOnPath: false }
  const snapshot = { available: false, rateLimits: [], issues: [], antigravitySidecar: status }
  const waiting = resolveNotice(snapshot, 'zh-CN', { pending: false })
  assert.equal(waiting.value, '等待同步')
  assert.match(waiting.hint, /Antigravity .*需要 Node\.js/)
  assert.equal(
    resolveNotice({ ...snapshot, available: true }, 'zh-CN', { pending: false }),
    undefined
  )
  const expired = resolveNotice(
    { ...snapshot, rateLimits: [{}], officialIssue: '额度快照已过期' },
    'zh-CN',
    { pending: false }
  )
  assert.match(expired.hint, /额度快照已过期/)
  const installFailed = resolveNotice(
    { ...snapshot, antigravitySidecar: { installed: false, error: 'Permission denied' } },
    'en-US',
    { pending: false }
  )
  assert.equal(installFailed.value, 'Installation failed')
  assert.equal(installFailed.hint, 'Permission denied')
  assert.equal(installFailed.showRetry, true)
  assert.match(
    resolveNotice(snapshot, 'en-US', { pending: false, error: 'IPC disconnected' }).hint,
    /IPC disconnected/
  )
  const installing = resolveNotice(snapshot, 'en-US', { pending: true })
  assert.equal(installing.value, 'Installing')
  assert.equal(installing.showRetry, true)
})

test('CodexRunway 额度重置入口只向 Codex 订阅显示', () => {
  const guard = findNode(
    appFile,
    (node) =>
      ts.isVariableDeclaration(node) && node.name.getText(appFile) === 'showCodexResetMonitor'
  )
  const resetLink = findNode(
    appFile,
    (node) =>
      ts.isConditionalExpression(node) &&
      node.whenTrue.getText(appFile).includes('www.codexrunway.com')
  )
  assert.ok(guard?.initializer)
  assert.equal(resetLink?.condition.getText(appFile), 'showCodexResetMonitor')
  for (const [isCodex, authMode, expected] of [
    [true, 'chatgpt', true],
    [true, 'api', false],
    [false, 'antigravity', false]
  ]) {
    assert.equal(
      vm.runInNewContext(guard.initializer.getText(appFile), { isCodex, snapshot: { authMode } }),
      expected
    )
  }
})
