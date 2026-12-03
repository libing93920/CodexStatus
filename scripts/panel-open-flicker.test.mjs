import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function normalizeLineEndings(source) {
  return source.replace(/\r\n?/g, '\n')
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
async function readCssTree(fileUrl, seen = new Set(), readSource = readFile) {
  if (seen.has(fileUrl.href)) {
    return ''
  }
  seen.add(fileUrl.href)
  const source = normalizeLineEndings(await readSource(fileUrl, 'utf8'))
  const parts = source.split(/(@import\s+['"][^'"]+['"]\s*;)/g)
  let flattened = ''
  for (const part of parts) {
    const match = part.match(/^@import\s+['"]([^'"]+)['"]\s*;$/)
    flattened += match ? await readCssTree(new URL(match[1], fileUrl), seen, readSource) : part
  }
  return flattened
}

const assetRoot = new URL('../src/renderer/src/assets/', import.meta.url)
const [
  mainSource,
  appFileSource,
  usageSource,
  controlsSource,
  uiConstantsSource,
  copySource,
  cssSource
] = await Promise.all([
  readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8').then(normalizeLineEndings),
  readFile(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/renderer/src/components/usage.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/renderer/src/components/controls.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/renderer/src/ui-constants.ts', import.meta.url), 'utf8'),
  readFile(new URL('../src/renderer/src/copy.ts', import.meta.url), 'utf8'),
  Promise.all([
    readCssTree(new URL('./main.css', assetRoot)),
    readCssTree(new URL('./themes.css', assetRoot))
  ]).then((sources) => sources.join('\n'))
])

const appSource = [appFileSource, usageSource, controlsSource, uiConstantsSource, copySource]
  .map(normalizeLineEndings)
  .join('\n')

test('Panel 源码读取兼容 LF 与 CRLF', async () => {
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  const crlfReader = async (fileUrl, encoding) => {
    const source = await readFile(fileUrl, encoding)
    return source.replace(/\r?\n/g, '\r\n')
  }
  const crlfCss = await readCssTree(new URL('./main.css', assetRoot), new Set(), crlfReader)

  assert.doesNotMatch(crlfCss, /\r/)
  assert.match(crlfCss, /\.panel__body\.is-tab-switching\n\s{2}:is\(/)
})

test('隐藏 Panel 等待 renderer ready 后再显示', () => {
  const start = mainSource.indexOf('function openPanelWindow(')
  assert.notEqual(start, -1, 'missing function openPanelWindow')
  const nextFunction = mainSource.indexOf('\nfunction ', start + 1)
  const openPanelWindow = mainSource.slice(
    start,
    nextFunction === -1 ? mainSource.length : nextFunction
  )

  assert.doesNotMatch(openPanelWindow, /panelWindow\.show\(\)/)
  assert.match(openPanelWindow, /panelWindow\.webContents\.send\(CHANNELS\.command/)
})

test('每次页面命令都触发新的 ready 提交', () => {
  assert.match(appSource, /setPanelRevealRequest\(\(value\) => value \+ 1\)/)
  assert.match(appSource, /\[ready, windowRole, panelRevealRequest\]/)
})

test('隐藏 Panel 更新前开启绘制，显示期间保持绘制', () => {
  const openStart = mainSource.indexOf('function openPanelWindow(')
  const openEnd = mainSource.indexOf('\nfunction ', openStart + 1)
  const openPanelWindow = mainSource.slice(openStart, openEnd)
  const enablePainting = openPanelWindow.indexOf('setBackgroundThrottling(false)')
  const sendCommand = openPanelWindow.indexOf('webContents.send(CHANNELS.command')

  assert.notEqual(enablePainting, -1)
  assert.ok(enablePainting < sendCommand)

  const readyStart = mainSource.indexOf('ipcMain.handle(CHANNELS.panelReady')
  const readyEnd = mainSource.indexOf('ipcMain.handle(CHANNELS.showPanel', readyStart)
  const panelReadyHandler = mainSource.slice(readyStart, readyEnd)
  assert.match(panelReadyHandler, /setBackgroundThrottling\(false\)/)
})

test('隐藏 Panel 透明显示预热后再发送页面命令', () => {
  const openStart = mainSource.indexOf('function openPanelWindow(')
  const openEnd = mainSource.indexOf('\nfunction ', openStart + 1)
  const openPanelWindow = mainSource.slice(openStart, openEnd)
  const makeTransparent = openPanelWindow.indexOf('setOpacity(0)')
  const startPainting = openPanelWindow.indexOf('showInactive()')
  const sendCommand = openPanelWindow.indexOf('webContents.send(CHANNELS.command')

  assert.notEqual(makeTransparent, -1)
  assert.ok(makeTransparent < startPainting)
  assert.ok(startPainting < sendCommand)
})

test('Panel ready 只完成当前 reveal 并恢复不透明', () => {
  const readyStart = mainSource.indexOf('ipcMain.handle(CHANNELS.panelReady')
  const readyEnd = mainSource.indexOf('ipcMain.handle(CHANNELS.showPanel', readyStart)
  const panelReadyHandler = mainSource.slice(readyStart, readyEnd)

  assert.match(panelReadyHandler, /panelRevealPending/)
  assert.match(panelReadyHandler, /setOpacity\(1\)/)
  assert.ok(panelReadyHandler.indexOf('setOpacity(1)') < panelReadyHandler.indexOf('focus()'))
})

test('关闭预热中的 Panel 会取消迟到的 ready', () => {
  const showStart = mainSource.indexOf('ipcMain.handle(CHANNELS.showPanel')
  const showEnd = mainSource.indexOf('ipcMain.handle(CHANNELS.checkUpdate', showStart)
  const showPanelHandler = mainSource.slice(showStart, showEnd)

  assert.match(showPanelHandler, /panelRevealPending = false/)
  assert.match(showPanelHandler, /setOpacity\(1\)/)
})

test('快捷方式重新启动时隐藏面板仅揭幕，已显示面板仅聚焦', () => {
  const listener = mainSource.match(/app\.on\('second-instance', \(\) => \{[\s\S]*?\n  \}\)/)?.[0]
  assert.ok(listener, 'missing second-instance listener')
  const start = mainSource.indexOf('function openPanelWindow(')
  assert.notEqual(start, -1, 'missing function openPanelWindow')
  const end = mainSource.indexOf('\nfunction ', start + 1)
  const { outputText: openPanel } = ts.transpileModule(mainSource.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  })

  for (const visible of [false, true]) {
    const calls = []
    const runtime = {
      app: { on: (event, callback) => callback() },
      CHANNELS: { command: 'command' },
      panelWindow: {
        isDestroyed: () => false,
        isVisible: () => visible,
        focus: () => calls.push('focus'),
        show: () => calls.push('direct show'),
        setBounds: () => calls.push('bounds'),
        setOpacity: (opacity) => calls.push(['opacity', opacity]),
        showInactive: () => calls.push('prepaint'),
        webContents: {
          setBackgroundThrottling: (enabled) => calls.push(['throttling', enabled]),
          send: (channel, payload) => calls.push([channel, { ...payload }])
        }
      },
      currentPanelView: 'details',
      panelRevealPending: false,
      persistedState: { panel: {} },
      resolvePanelBounds: () => ({})
    }
    runInNewContext(`${openPanel}\n${listener}`, runtime)
    assert.deepEqual(
      calls,
      visible
        ? ['focus']
        : [
            'bounds',
            ['opacity', 0],
            ['throttling', false],
            'prepaint',
            ['command', { type: 'reveal-panel' }]
          ]
    )
    assert.equal(runtime.panelRevealPending, !visible)
  }
})

test('隐藏 Panel 完成一帧绘制后再发送 ready', () => {
  const start = appSource.indexOf('// panel 窗口显示时机:')
  assert.notEqual(start, -1, 'missing panel ready effect')
  const capsuleEffect = appSource.indexOf('// 胶囊显示时机:', start)
  const panelReadyEffect = appSource.slice(start, capsuleEffect)

  assert.equal(panelReadyEffect.match(/requestAnimationFrame/g)?.length, 2)
  assert.match(panelReadyEffect, /void window\.codexStatus\s*\.notifyPanelReady\(\)/)
})

test('Panel 内容不再执行 rise-in 动画', () => {
  assert.doesNotMatch(cssSource, /animation:\s*rise-in/)
  assert.match(cssSource, /animation:\s*panel-in/)
})

test('tab 动效只由用户切换到不同页面触发', () => {
  const handlerStart = appSource.indexOf('function handlePanelViewChange(')
  const handlerEnd = appSource.indexOf('\n  function ', handlerStart + 1)
  const handler = appSource.slice(handlerStart, handlerEnd)

  assert.notEqual(handlerStart, -1, 'missing handlePanelViewChange')
  assert.match(handler, /if \(view === panelView\)/)
  assert.match(handler, /setTabMotionView\(view\)/)

  const commandStart = appSource.indexOf('const disposeCommand = window.codexStatus.onCommand')
  const commandEnd = appSource.indexOf('const disposeUpdateProgress', commandStart)
  const commandHandler = appSource.slice(commandStart, commandEnd)
  const clearMotion = commandHandler.indexOf('setTabMotionView(null)')
  const changeView = commandHandler.indexOf('setPanelView(payload.panelView)')

  assert.notEqual(clearMotion, -1, 'external command must clear tab motion')
  assert.ok(clearMotion < changeView)
})

test('tab 卡片和内部信息使用两层错峰的 Quick Snap', () => {
  const selectorStart = cssSource.indexOf('.panel__body.is-tab-switching\n  :is(')
  const selectorEnd = cssSource.indexOf('{', selectorStart)
  const contentSelectors = cssSource.slice(selectorStart, selectorEnd)

  assert.notEqual(selectorStart, -1, 'missing tab content motion selector')
  assert.match(contentSelectors, /\.quota-card/)
  assert.match(contentSelectors, /\.usage-card/)
  assert.match(contentSelectors, /\.detail-row/)
  assert.match(contentSelectors, /\.settings-section/)
  assert.match(contentSelectors, /> \*/)
  assert.doesNotMatch(contentSelectors, /\.quota-grid/)
  assert.doesNotMatch(contentSelectors, /\.panel__rows/)
  assert.match(cssSource, /@keyframes panel-tab-content-snap/)
  assert.match(
    cssSource,
    /animation:\s*panel-tab-content-snap 380ms cubic-bezier\(0\.34, 1\.56, 0\.64, 1\) backwards/
  )
  assert.match(
    cssSource,
    /animation-delay:\s*calc\(var\(--panel-tab-card-delay, 0ms\) \+ var\(--panel-tab-content-delay, 0ms\)\)/
  )
  assert.match(cssSource, /\.quota-card:nth-child\(1\)[^{]*{[^}]*--panel-tab-card-delay:\s*40ms/s)
  assert.match(cssSource, /\.usage-card[^{]*{[^}]*--panel-tab-card-delay:\s*120ms/s)
  assert.match(
    cssSource,
    /\.detail-row:nth-child\(n \+ 3\)[^{]*{[^}]*--panel-tab-card-delay:\s*240ms/s
  )
  assert.match(cssSource, /--panel-tab-content-delay:\s*40ms/)
  assert.match(cssSource, /--panel-tab-content-delay:\s*80ms/)
  assert.match(cssSource, /--panel-tab-content-delay:\s*120ms/)
  assert.match(cssSource, /transform:\s*translateY\(10px\) scale\(0\.98\)/)
  assert.match(
    cssSource,
    /\.panel__body\.is-tab-switching \.team-announcement__acknowledge\s*{\s*animation:\s*none/s
  )
  assert.match(appSource, /const PANEL_TAB_MOTION_CLEAR_MS = 800/)
})

test('公告已知按钮交互态保留垂直居中定位', () => {
  const buttonRule = cssSource.match(/^\.team-announcement__acknowledge\s*\{([^}]*)\}/m)?.[1]
  assert.ok(buttonRule, 'missing announcement acknowledge button rule')
  assert.match(buttonRule, /top:\s*50%;/)
  assert.match(buttonRule, /transform:\s*translateY\(-50%\);/)

  const interactionRules = [
    ["[data-theme='greenhouse'] .team-announcement__acknowledge:hover", /scale:\s*1\.04;/],
    ["[data-theme='greenhouse'] .team-announcement__acknowledge:active", /scale:\s*0\.94;/],
    ["[data-theme='swiss'] .team-announcement__acknowledge:active", /translate:\s*2px 2px;/],
    ["[data-theme='memphis'] .team-announcement__acknowledge:active", /translate:\s*2px 2px;/],
    ["[data-theme='cockpit'] .team-announcement__acknowledge:active", /translate:\s*0 2px;/]
  ]

  for (const [selector, interaction] of interactionRules) {
    const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const rule = cssSource.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`))?.[1]
    assert.ok(rule, `missing ${selector} rule`)
    assert.match(rule, interaction, `missing expected interaction for ${selector}`)
    assert.doesNotMatch(rule, /transform\s*:/, `${selector} overrides the button centering transform`)
  }

  const titanHoverRule = cssSource.match(/\[data-theme='titan'\] \.team-announcement__acknowledge:hover\s*\{([^}]*)\}/)?.[1]
  assert.ok(titanHoverRule, 'missing Titan announcement hover rule')
  assert.match(titanHoverRule, /box-shadow:/)
  assert.doesNotMatch(titanHoverRule, /(?:transform|translate)\s*:/, 'Titan hover should not move the button')
})

test('tab 栏和页面标题不参与窗口拖拽，避免重叠时拦截点击', () => {
  assert.match(cssSource, /\.panel__tabs\s*{[^}]*-webkit-app-region:\s*no-drag/s)
  assert.match(cssSource, /\.panel__header\s*{[^}]*-webkit-app-region:\s*no-drag/s)
})

test('排行榜模式和时间窗口切换会逐行上浮并消散模糊', () => {
  assert.match(appSource, /function handleTeamBoardModeChange\(/)
  assert.match(appSource, /function handleTeamUsageWindowChange\(/)
  assert.match(appSource, /is-team-switching/)
  assert.match(cssSource, /@keyframes team-row-rise-in/)
  assert.match(
    cssSource,
    /\.panel__body--team\.is-team-switching \.team-row\s*{[^}]*animation:\s*team-row-rise-in 576ms cubic-bezier\(0\.16, 1, 0\.3, 1\) backwards/s
  )
  assert.match(cssSource, /filter:\s*blur\(10px\)/)
  assert.match(cssSource, /transform:\s*translateY\(40px\) scale\(0\.94\)/)
  assert.doesNotMatch(cssSource, /@keyframes team-row-flip-in/)
  assert.doesNotMatch(cssSource, /rotateX\(-72deg\)/)
  assert.match(appSource, /'--team-row-delay'/)
  assert.match(appSource, /const TEAM_ROW_STAGGER_MS = 72/)
  assert.match(appSource, /const TEAM_BOARD_MOTION_CLEAR_MS = 1360/)
  assert.match(cssSource, /animation-delay:\s*var\(--team-row-delay, 0ms\)/)
})

test('Codex 订阅与 Antigravity 可查看额度榜，Token 和花费榜共用时间窗口', () => {
  assert.match(
    appSource,
    /const isQuotaTeamBoardAvailable =\s*isAntigravity \|\| \(isCodex && snapshot\.authMode === 'chatgpt'\)/
  )
  assert.match(appSource, /teamModeCost/)
  assert.match(appSource, /peer\.costUsage\?\.\[teamUsageWindow\]/)
})

test('团队刷新图标保持可见尺寸并保留旋转状态', () => {
  assert.match(cssSource, /\.team__refresh svg\s*{[^}]*flex:\s*0 0 16px/s)
  assert.match(cssSource, /\.team__refresh svg\s*{[^}]*color:\s*currentColor/s)
  assert.match(cssSource, /\.team__refresh\.is-refreshing svg\s*{[^}]*team-refresh-spin/s)
})

test('排行榜冠军在上浮结束后扫光', () => {
  assert.match(cssSource, /@keyframes team-champion-shine/)
  assert.match(cssSource, /\.panel__body--team\.is-team-switching \.team-row\.is-top-1::after\s*{/s)
  assert.match(cssSource, /animation:\s*team-champion-shine 640ms ease-out both/)
  assert.match(cssSource, /animation-delay:\s*672ms/)
})

test('排行榜上浮动画终态和静态态一致，避免文字在结束时抖动', () => {
  assert.match(cssSource, /\.team-row\s*{[^}]*filter:\s*blur\(0\)/s)
  assert.match(cssSource, /\.team-row\s*{[^}]*transform:\s*translateY\(0\) scale\(1\)/s)
  assert.match(
    cssSource,
    /@keyframes team-row-rise-in[\s\S]*to\s*{[^}]*filter:\s*blur\(0\)[^}]*transform:\s*translateY\(0\) scale\(1\)/
  )
})

test('排行榜动画期间禁止内容区产生横向滚动条', () => {
  assert.match(cssSource, /\.panel__content\s*{[^}]*overflow-x:\s*hidden/s)
})

test('减少动态效果时禁用 tab 动画', () => {
  const reducedMotionStart = cssSource.indexOf('@media (prefers-reduced-motion: reduce)')
  const reducedMotion = cssSource.slice(reducedMotionStart)

  assert.notEqual(reducedMotionStart, -1)
  assert.match(reducedMotion, /\.panel__body\.is-tab-switching \*/)
  assert.match(reducedMotion, /animation:\s*none/)
})

test('用量统计时间 tab 切换复用 Quick Snap 动效', () => {
  assert.match(appSource, /is-window-switching/)
  assert.match(appSource, /startWindowMotion\(\)/)
  assert.match(
    cssSource,
    /\.usage-card\.is-window-switching\s*:is\([^)]*\)\s*{[^}]*animation:\s*panel-tab-content-snap 380ms cubic-bezier\(0\.34, 1\.56, 0\.64, 1\) backwards/s
  )
  assert.match(
    cssSource,
    /\.usage-card\.is-window-switching\s*:is\(\.usage-summary, \.usage-range-panel\)/
  )
  assert.match(
    cssSource,
    /\.usage-card\.is-window-switching :is\(\.usage-summary, \.usage-range-panel\)\s*{[^}]*animation-delay:\s*0ms/s
  )
  assert.match(
    cssSource,
    /\.usage-card\.is-window-switching :is\(\.usage-chart, \.usage-bar\)\s*{[^}]*animation-delay:\s*40ms/s
  )
  assert.match(
    cssSource,
    /\.usage-card\.is-window-switching :is\(\.model-board, \.usage-card__spend-hint\)\s*{[^}]*animation-delay:\s*80ms/s
  )
  assert.match(cssSource, /@keyframes usage-bar-rise/)
  assert.match(
    cssSource,
    /\.usage-card\.is-window-switching \.usage-chart__bar--stack\s*{[^}]*animation:\s*usage-bar-rise 380ms cubic-bezier\(0\.22, 0\.9, 0\.3, 1\) backwards/s
  )
  assert.match(
    cssSource,
    /\.usage-card\.is-window-switching \.usage-chart__bar--stack\s*{[^}]*animation-delay:\s*420ms/s
  )
})

test('减少动态效果时禁用用量统计窗口切换动画', () => {
  const reducedMotionStart = cssSource.indexOf('@media (prefers-reduced-motion: reduce)')
  const reducedMotion = cssSource.slice(reducedMotionStart)

  assert.notEqual(reducedMotionStart, -1)
  assert.match(reducedMotion, /\.usage-card\.is-window-switching \*/)
})

test('横向和竖向胶囊共用不改变布局的双层描边', () => {
  const capsuleStart = cssSource.indexOf('.capsule {')
  const capsuleEnd = cssSource.indexOf('\n}', capsuleStart)
  const capsuleRule = cssSource.slice(capsuleStart, capsuleEnd)

  assert.notEqual(capsuleStart, -1)
  assert.match(capsuleRule, /border:\s*0/)
  assert.match(capsuleRule, /box-shadow:/)
  assert.match(capsuleRule, /--capsule-edge,\s*rgba\(109, 180, 255, 0\.34\)/)
  assert.match(capsuleRule, /--capsule-edge-soft,\s*rgba\(255, 255, 255, 0\.035\)/)
})

test('Window Keeper 状态卡复用详情行样式并支持展开明细', () => {
  const componentStart = appSource.indexOf('function WindowKeeperStatusCard(')
  const componentEnd = appSource.indexOf('\nfunction resolveWindowKeeperStateLabel', componentStart)
  const component = appSource.slice(componentStart, componentEnd)

  assert.notEqual(componentStart, -1, 'missing WindowKeeperStatusCard')
  assert.match(component, /useState\(false\)/)
  assert.match(component, /WindowKeeperIcon/)
  assert.match(component, /ChevronDownIcon/)
  assert.match(component, /className=\{`detail-row window-keeper-row/)
  assert.match(component, /aria-controls="window-keeper-details"/)
  assert.match(component, /aria-expanded=\{expanded\}/)
  assert.match(component, /role="region"/)
  assert.match(component, /copy\.windowKeeperState/)
  assert.match(component, /copy\.windowKeeperRecentError/)
  assert.match(appSource, /windowKeeperWaitingWeeklyReset/)
  assert.match(appSource, /windowKeeperVerifying:\s*'正在验证额度'/)
})

test('Window Keeper 展开样式不再使用独立的旧信息卡布局', () => {
  assert.match(cssSource, /\.window-keeper-expandable\s*{/)
  assert.match(cssSource, /\.window-keeper-row\s*{/)
  assert.match(cssSource, /\.window-keeper-row__chevron\s*{/)
  assert.match(cssSource, /\.window-keeper-details\s*{/)
  assert.match(cssSource, /\.window-keeper-row\.is-expanded\s*{/)
  assert.doesNotMatch(cssSource, /\.window-keeper-card__header\s*{/)
})

test('Window Keeper 与详情行保持间距、图标和文字层级一致', () => {
  const componentStart = appSource.indexOf('function WindowKeeperStatusCard(')
  const componentEnd = appSource.indexOf('\nfunction resolveWindowKeeperStateLabel', componentStart)
  const component = appSource.slice(componentStart, componentEnd)
  const expandableRuleStart = cssSource.indexOf('.window-keeper-expandable {')
  const expandableRuleEnd = cssSource.indexOf('\n}', expandableRuleStart)
  const expandableRule = cssSource.slice(expandableRuleStart, expandableRuleEnd)
  const waitingResetRuleStart = cssSource.indexOf('.window-keeper-row__state--waiting-reset {')
  const waitingResetRuleEnd = cssSource.indexOf('\n}', waitingResetRuleStart)
  const waitingResetRule = cssSource.slice(waitingResetRuleStart, waitingResetRuleEnd)

  assert.match(expandableRule, /margin-top:\s*8px/)
  assert.match(component, /'--icon-tone': 'var\(--panel-accent\)'/)
  assert.match(component, /className=\{`detail-row__value window-keeper-row__state/)
  assert.match(component, /className="detail-row__hint"/)
  assert.match(waitingResetRule, /color:\s*var\(--panel-text\)/)
})

test('通用设置只保留开机自启动和极简模式', () => {
  const sectionStart = appSource.indexOf(
    '<div className="settings-section settings-section--general">'
  )
  const sectionEnd = appSource.indexOf('copy.groupRegion', sectionStart)
  const section = appSource.slice(sectionStart, sectionEnd)

  assert.ok(section.indexOf('copy.launchAtLogin') < section.indexOf('copy.minimalMode'))
  assert.doesNotMatch(section, /copy\.autoKeep5hWindow|IslandSettingsCard/)
})

test('工具设置包含监控工具、5h 窗口和灵动岛', () => {
  const sectionStart = appSource.indexOf('{copy.groupAgent}')
  const sectionEnd = appSource.indexOf('{copy.groupRefresh}', sectionStart)
  const section = appSource.slice(sectionStart, sectionEnd)

  assert.ok(section.indexOf('copy.agentId') < section.indexOf('copy.autoKeep5hWindow'))
  assert.ok(section.indexOf('copy.autoKeep5hWindow') < section.indexOf('IslandSettingsCard'))
  assert.match(section, /className="setting-row tool-setting-row"/)
})

test('灵动岛设置不受额度监控工具切换影响', () => {
  const sectionStart = appSource.indexOf('{copy.groupAgent}')
  const sectionEnd = appSource.indexOf('{copy.groupRefresh}', sectionStart)
  const section = appSource.slice(sectionStart, sectionEnd)

  assert.match(section, /\n\s*<IslandSettingsCard/)
  assert.doesNotMatch(section, /\{isCodex \? \(\s*<IslandSettingsCard/)
})

test('Window Keeper 只在 Codex ChatGPT 且存在 5h 窗口时显示', async () => {
  const quotaSource = await readFile(
    new URL('../src/renderer/src/minimal-quota.ts', import.meta.url),
    'utf8'
  )
  assert.match(
    normalizeLineEndings(quotaSource),
    /^export const FIVE_HOUR_QUOTA_MINUTES = 5 \* 60$/m
  )
  assert.match(
    appSource,
    /const hasFiveHourWindow = snapshot\.rateLimits\.some\(\s*\(windowState\) => windowState\.windowMinutes === FIVE_HOUR_QUOTA_MINUTES\s*\)/
  )
  assert.match(
    appSource,
    /const isWindowKeeperAvailable =\s*isCodex && snapshot\.authMode === 'chatgpt' && hasFiveHourWindow/
  )
  assert.match(appSource, /\{isWindowKeeperAvailable \? \(\s*<WindowKeeperStatusCard/s)
  assert.match(
    appSource,
    /\{isWindowKeeperAvailable \? \(\s*<div className="setting-row tool-setting-row">/s
  )
})

test('5h 保活开始时间位于原开关卡内并保留草稿提交契约', () => {
  const sectionStart = appSource.indexOf('{copy.groupAgent}')
  const sectionEnd = appSource.indexOf('{copy.groupRefresh}', sectionStart)
  const section = appSource.slice(sectionStart, sectionEnd)
  const keeperStart = section.indexOf('className="setting-row tool-setting-row">')
  const keeperEnd = section.indexOf('</div>\n                    ) : null}', keeperStart)
  const keeper = section.slice(keeperStart, keeperEnd)

  assert.notEqual(keeperStart, -1, 'missing Window Keeper setting row')
  assert.ok(keeperEnd > keeperStart, 'missing Window Keeper setting row end')
  assert.ok(keeper.indexOf('copy.autoKeep5hWindow') < keeper.indexOf('copy.windowKeeperStartTime'))
  assert.match(keeper, /className=\{`inline-input window-keeper-start-time/)
  assert.match(keeper, /type="time"/)
  assert.match(keeper, /step=\{60\}/)
  assert.match(keeper, /disabled=\{!settings\.autoKeep5hWindow\}/)
  assert.match(keeper, /onBlur=\{commitWindowKeeperStartTime\}/)
  assert.match(keeper, /setWindowKeeperStartTimeInput\(event\.target\.value\)/)
  assert.match(keeper, /event\.key === 'Enter'/)
  assert.match(appSource, /isWindowKeeperStartTime\(windowKeeperStartTimeInput\)/)
  assert.match(
    appSource,
    /setWindowKeeperStartTimeInput\(settings\.autoKeep5hWindowStartTime\)\s*\}, \[settings\.autoKeep5hWindowStartTime\]\)/
  )
  assert.match(cssSource, /\.window-keeper-start-time\s*\{[^}]*grid-template-columns/s)
  assert.match(
    cssSource,
    /\.window-keeper-start-time input\[type='time'\][^}]*color-scheme:\s*dark/s
  )
  assert.match(
    cssSource,
    /\[data-theme='memphis'\] \.window-keeper-start-time input\[type='time'\][^}]*color-scheme:\s*light/s
  )
})

test('下载中在原按钮行保留禁用按钮和实时百分比', () => {
  const rowStart = appSource.indexOf('<div ref={aboutRowRef} className="setting-row about-row">')
  assert.notEqual(rowStart, -1, 'missing update button row')
  const rowEnd = appSource.indexOf('\n                  </div>', rowStart)
  assert.ok(rowEnd > rowStart, 'missing update button row end')
  const row = appSource.slice(rowStart, rowEnd)
  const downloadingStart = row.indexOf("{updateState === 'downloading' && (")
  const downloadedStart = row.indexOf("{updateState === 'downloaded' && (")

  assert.notEqual(downloadingStart, -1, 'download feedback must stay in the original button row')
  assert.ok(downloadedStart > downloadingStart)
  const downloading = row.slice(downloadingStart, downloadedStart)
  assert.match(
    downloading,
    /<button\s+className="ghost-button about-row__btn"\s+disabled\s+type="button">/
  )
  assert.match(downloading, /\{copy\.downloading\} \{updateProgress\}%/)
  assert.doesNotMatch(downloading, /onClick=/)
})

test('点击下载先显示零进度反馈再等待下载响应', () => {
  const start = appSource.indexOf('async function handleDownloadUpdate(')
  assert.notEqual(start, -1, 'missing download handler')
  const end = appSource.indexOf('\n  function handleInstallUpdate(', start)
  assert.ok(end > start)
  const handler = appSource.slice(start, end)

  assert.match(
    handler,
    /setUpdateState\('downloading'\)\s+setUpdateProgress\(0\)\s+try \{\s+await window\.codexStatus\.downloadUpdate\(\)/
  )
})
