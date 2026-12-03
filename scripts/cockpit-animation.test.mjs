/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { app, BrowserWindow } from 'electron'
import ts from 'typescript'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mainSource = await readFile(resolve(repositoryRoot, 'src/main/index.ts'), 'utf8')
const sharedSource = await readFile(resolve(repositoryRoot, 'src/shared/capsule.ts'), 'utf8')
const mainFile = ts.createSourceFile('index.ts', mainSource, ts.ScriptTarget.Latest, true)
const sharedFile = ts.createSourceFile('capsule.ts', sharedSource, ts.ScriptTarget.Latest, true)

function functionNode(file, name) {
  const node = file.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name
  )
  assert.ok(node, `missing function ${name}`)
  return node
}

function variableStatement(file, name) {
  const node = file.statements.find(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name
      )
  )
  assert.ok(node, `missing variable ${name}`)
  return node.getText(file).replace(/^export\s+/, '')
}

const setSizeRegistration = functionNode(mainFile, 'registerIpcHandlers').body.statements.find(
  (statement) =>
    ts.isExpressionStatement(statement) &&
    ts.isCallExpression(statement.expression) &&
    statement.expression.arguments[0]?.getText(mainFile) === 'CHANNELS.setCapsuleSize'
)
assert.ok(setSizeRegistration, 'missing setCapsuleSize IPC handler')

const resolverNode = functionNode(mainFile, 'resolveCapsuleWindowSize')
// 历史版本按方向使用固定尺寸，不读取当前测量值或拖动状态。
const fixedSizeFallback = resolverNode.body.statements.find(ts.isReturnStatement)
assert.ok(fixedSizeFallback, 'missing fixed-size capsule fallback')
const legacyResolver = `function resolveCapsuleWindowSize(viewMode) { ${fixedSizeFallback.getText(mainFile)} }`
const capsuleFunctions = [
  'clamp',
  'getFiniteNumber',
  'getTargetWorkArea',
  'resolveCapsuleWindowSize',
  'resolveCapsuleBounds',
  'resolveDraggedCapsuleWindow',
  'resolveSettledCapsuleWindow',
  'resolveSettledOrbWindow',
  'applyCapsuleWindowPreferences',
  'moveCapsuleWindow',
  'finishCapsuleWindowDrag',
  'syncCapsuleWindowBounds'
]
const capsuleConstants = [
  variableStatement(mainFile, 'capsuleDragSize'),
  variableStatement(mainFile, 'capsuleContentSizes'),
  variableStatement(mainFile, 'SINGLE_CAPSULE_WINDOW_WIDTH'),
  variableStatement(mainFile, 'SINGLE_ORB_WINDOW_HEIGHT'),
  ...[
    'CAPSULE_WINDOW_SIZE',
    'ORB_WINDOW_SIZE',
    'CAPSULE_EDGE_GAP',
    'CAPSULE_DOCK_EDGE_GAP',
    'CAPSULE_DOCK_THRESHOLD',
    'CAPSULE_UNDOCK_THRESHOLD'
  ].map((name) => variableStatement(sharedFile, name))
].join('\n')

function compileMainFixture(useLegacyResolver = false) {
  const functions = capsuleFunctions.map((name) =>
    name === 'resolveCapsuleWindowSize' && useLegacyResolver
      ? legacyResolver
      : functionNode(mainFile, name).getText(mainFile)
  )
  return ts.transpileModule(
    `${capsuleConstants}\n${functions.join('\n')}\n${setSizeRegistration.getText(mainFile)}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }
  ).outputText
}

const fixedMainFixture = compileMainFixture()
const legacyMainFixture = compileMainFixture(true)

function createMainFixture(mainWindow, source) {
  const handlers = new Map()
  const workArea = { x: 0, y: 0, width: 2000, height: 1000 }
  const context = vm.createContext({
    mainWindow,
    currentSnapshot: { authMode: 'api' },
    persistedState: {
      settings: { capsuleContentMode: 'single' },
      window: { x: 200, y: 200, viewMode: 'capsule' }
    },
    capsuleMinimalRuntime: null,
    CHANNELS: new Proxy({}, { get: (_target, key) => String(key) }),
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    screen: {
      getDisplayNearestPoint: () => ({ workArea }),
      getPrimaryDisplay: () => ({ workArea })
    },
    queuePersistState: () => {},
    broadcastPreferences: () => {}
  })
  vm.runInContext(source, context)
  return { context, setSize: handlers.get('setCapsuleSize') }
}

function trackBrowserWindow(window) {
  const calls = { bounds: [] }
  const mainWindow = new Proxy(window, {
    get(target, key) {
      if (key === 'setBounds')
        return (bounds) => {
          calls.bounds.push(bounds)
          return target.setBounds(bounds)
        }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  return { mainWindow, calls }
}

async function getProgressRect(window) {
  return window.webContents.executeJavaScript(`(() => {
    const { x, y, width, height } = document.querySelector('.capsule__progress').getBoundingClientRect()
    return { x, y, width, height }
  })()`)
}

function assertRequestedSize(windowSpy, size) {
  const bounds = windowSpy.calls.bounds.at(-1)
  assert.ok(bounds, 'expected the main process to call BrowserWindow.setBounds')
  assert.deepEqual({ width: bounds.width, height: bounds.height }, size)
}

function capsuleSizeEvent(windowSpy) {
  return { sender: { id: windowSpy.mainWindow.webContents.id } }
}

function resolveSize(fixture, viewMode) {
  return JSON.parse(
    JSON.stringify(vm.runInContext(`resolveCapsuleWindowSize('${viewMode}')`, fixture.context))
  )
}

function dragAndFinish(fixture, window, desired, size) {
  const offsetX = size.width / 2
  const offsetY = size.height / 2
  window.setBounds({ x: 200, y: 200, ...size })
  fixture.context.persistedState.window = { x: 200, y: 200, viewMode: 'capsule' }
  fixture.context.moveCapsuleWindow({
    screenX: desired.x + offsetX,
    screenY: desired.y + offsetY,
    offsetX,
    offsetY
  })
  fixture.context.finishCapsuleWindowDrag()
}

async function readRendererStyles() {
  const assetRoot = resolve(repositoryRoot, 'src/renderer/src/assets')
  const readCssTree = async (filePath, seen = new Set()) => {
    const normalizedPath = resolve(filePath)
    if (seen.has(normalizedPath)) {
      return ''
    }
    seen.add(normalizedPath)
    const source = await readFile(normalizedPath, 'utf8')
    const parts = source.split(/(@import\s+['"][^'"]+['"]\s*;)/g)
    let flattened = ''
    for (const part of parts) {
      const match = part.match(/^@import\s+['"]([^'"]+)['"]\s*;$/)
      flattened += match
        ? await readCssTree(resolve(resolve(normalizedPath, '..'), match[1]), seen)
        : part
    }
    return flattened
  }

  const [mainCss, themesCss] = await Promise.all([
    readCssTree(resolve(assetRoot, 'main.css')),
    readCssTree(resolve(assetRoot, 'themes.css'))
  ])
  return `${mainCss}\n${themesCss}`
}

function capsuleFixtureHtml(styles) {
  return `<!doctype html><html><head><style>${styles}</style></head><body>
    <div class="app-shell app-shell--capsule" data-theme="cockpit"><main class="widget">
      <section id="api-capsule" class="capsule capsule--capsule">
        <span class="capsule__deco" aria-hidden="true"></span>
        <div class="capsule__layout capsule__layout--h capsule__layout--h-api">
          <div class="capsule__stat"><span class="capsule__stat-label">TODAY</span><span class="capsule__stat-value">1.2M</span></div>
          <div class="capsule__stat capsule__stat--metric"><span class="capsule__stat-label">CACHE HIT</span><span class="capsule__stat-value">73%</span><span class="capsule__progress"><span style="width:73%"></span></span></div>
        </div>
      </section>
    </main></div><div data-theme="cockpit">
      <div id="normal" class="capsule__percent">73%</div>
      <div id="refreshed" class="capsule__percent is-just-refreshed">73%</div>
      <div id="critical" class="capsule__percent is-critical">12%</div>
    </div></body></html>`
}

async function verifyAnimationNames(window) {
  const animations = await window.webContents.executeJavaScript(`({
    normal: getComputedStyle(document.querySelector('#normal')).animationName,
    refreshed: getComputedStyle(document.querySelector('#refreshed')).animationName,
    critical: getComputedStyle(document.querySelector('#critical')).animationName
  })`)
  assert.deepEqual(animations, {
    normal: 'cockpit-nixie-flicker',
    refreshed: 'capsule-percent-pop',
    critical: 'capsule-critical-pulse'
  })
}

async function measureApiCapsule(window) {
  const measured = await window.webContents.executeJavaScript(`(() => {
    const capsule = document.querySelector('#api-capsule')
    const previous = { width: capsule.style.width, height: capsule.style.height }
    capsule.style.width = 'max-content'
    capsule.style.height = 'max-content'
    const size = { width: capsule.offsetWidth, height: capsule.offsetHeight }
    capsule.style.width = previous.width
    capsule.style.height = previous.height
    return size
  })()`)
  assert.equal(measured.height, 57, `CSS API fixture measured ${measured.width}x${measured.height}`)
  return measured
}

async function verifyLegacyDrag(windowSpy, measured, startBounds) {
  const legacy = createMainFixture(windowSpy.mainWindow, legacyMainFixture)
  await legacy.setSize(capsuleSizeEvent(windowSpy), measured)
  legacy.context.moveCapsuleWindow({
    screenX: startBounds.x + measured.width / 2 + 20,
    screenY: startBounds.y + measured.height / 2 + 15,
    offsetX: measured.width / 2,
    offsetY: measured.height / 2
  })
  const bounds = windowSpy.calls.bounds.at(-1)
  assert.deepEqual({ width: bounds.width, height: bounds.height }, { width: 160, height: 50 })
  return bounds
}

async function verifyMeasuredDragAndSync(fixed, windowSpy, measurements) {
  const { measured, startBounds, progressRect } = measurements
  await fixed.setSize(capsuleSizeEvent(windowSpy), {
    ...measured,
    viewMode: 'capsule',
    contentMode: 'single'
  })
  const offsetX = measured.width / 2
  const offsetY = measured.height / 2
  fixed.context.moveCapsuleWindow({
    screenX: startBounds.x + offsetX + 20,
    screenY: startBounds.y + offsetY + 15,
    offsetX,
    offsetY
  })
  assertRequestedSize(windowSpy, measured)
  fixed.context.finishCapsuleWindowDrag()
  assertRequestedSize(windowSpy, measured)
  fixed.context.syncCapsuleWindowBounds()
  assertRequestedSize(windowSpy, measured)
  assert.equal(windowSpy.mainWindow.getBounds().height, measured.height)
  assert.deepEqual(await getProgressRect(windowSpy.mainWindow), progressRect)
}

function verifyDockSizing(fixed, windowSpy, measured) {
  const orb = { width: 72, height: 103 }
  const leftY = 400 + Math.round((measured.height - orb.height) / 2)
  const docks = [
    [
      { x: 0, y: 400 },
      { x: 0, y: leftY, ...orb }
    ],
    [
      { x: 2000 - measured.width, y: 400 },
      { x: 2000 - orb.width, y: leftY, ...orb }
    ],
    [
      { x: 400, y: 0 },
      { x: 400, y: 0, ...measured }
    ],
    [
      { x: 400, y: 1000 - measured.height },
      { x: 400, y: 1000 - measured.height, ...measured }
    ]
  ]
  for (const [desired, expected] of docks) {
    dragAndFinish(fixed, windowSpy.mainWindow, desired, measured)
    const bounds = windowSpy.calls.bounds.at(-1)
    assert.deepEqual(
      { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      expected
    )
  }
}

function verifyResizeDuringOrbDrag(fixed, windowSpy) {
  const { context } = fixed
  const originalMode = context.persistedState.settings.capsuleContentMode
  const originalWindow = { ...context.persistedState.window }
  const originalAuthMode = context.currentSnapshot.authMode
  context.persistedState.settings.capsuleContentMode = 'multi'
  vm.runInContext(
    'capsuleContentSizes.multi.orb = { width: 72, height: 110 }; capsuleContentSizes.multi.capsule = { width: 200, height: 50 }',
    context
  )
  context.persistedState.window = { x: 0, y: 400, viewMode: 'orb', dockEdge: 'left' }
  windowSpy.mainWindow.setBounds({ x: 0, y: 400, width: 72, height: 110 })

  context.moveCapsuleWindow({ screenX: 408, screenY: 420, offsetX: 8, offsetY: 20 })
  assert.equal(windowSpy.mainWindow.getBounds().x, 400)
  const moveCount = windowSpy.calls.bounds.length
  vm.runInContext('capsuleContentSizes.multi.orb.height = 128', context)
  context.syncCapsuleWindowBounds()
  assert.equal(windowSpy.calls.bounds.length, moveCount, 'resize waits until drag settles')
  assert.deepEqual(windowSpy.mainWindow.getBounds(), { x: 400, y: 400, width: 72, height: 110 })

  context.moveCapsuleWindow({ screenX: 428, screenY: 432, offsetX: 8, offsetY: 20 })
  assert.deepEqual(windowSpy.mainWindow.getBounds(), { x: 420, y: 412, width: 72, height: 110 })
  const settled = context.finishCapsuleWindowDrag()
  assert.equal(vm.runInContext('capsuleDragSize', context), undefined)
  assert.equal(settled.viewMode, 'capsule', 'release beyond the edge threshold undocks')
  assert.deepEqual(
    {
      x: windowSpy.mainWindow.getBounds().x,
      y: windowSpy.mainWindow.getBounds().y,
      width: windowSpy.mainWindow.getBounds().width,
      height: windowSpy.mainWindow.getBounds().height
    },
    { x: 356, y: 451, width: 200, height: 50 },
    'release uses the latest pointer location and resized orb geometry'
  )

  vm.runInContext('capsuleContentSizes.multi.orb.height = 110', context)
  context.persistedState.window = { x: 0, y: 890, viewMode: 'orb', dockEdge: 'left' }
  windowSpy.mainWindow.setBounds({ x: 0, y: 890, width: 72, height: 110 })
  context.moveCapsuleWindow({ screenX: 8, screenY: 910, offsetX: 8, offsetY: 20 })
  vm.runInContext('capsuleContentSizes.multi.orb.height = 128', context)
  context.moveCapsuleWindow({ screenX: 8, screenY: 930, offsetX: 8, offsetY: 20 })
  assert.deepEqual(windowSpy.mainWindow.getBounds(), { x: 0, y: 890, width: 72, height: 110 })
  const keptDock = context.finishCapsuleWindowDrag()
  assert.equal(keptDock.viewMode, 'orb')
  assert.equal(keptDock.dockEdge, 'left')
  assert.deepEqual(windowSpy.mainWindow.getBounds(), { x: 0, y: 872, width: 72, height: 128 })

  vm.runInContext('capsuleContentSizes.multi.orb.height = 110', context)
  context.persistedState.window = { x: 0, y: 400, viewMode: 'orb', dockEdge: 'left' }
  windowSpy.mainWindow.setBounds({ x: 0, y: 400, width: 72, height: 110 })
  context.moveCapsuleWindow({ screenX: 51, screenY: 420, offsetX: 8, offsetY: 20 })
  assert.equal(windowSpy.mainWindow.getBounds().x, 43)
  vm.runInContext('capsuleContentSizes.multi.orb.height = 128', context)
  const hiddenFinish = context.finishCapsuleWindowDrag()
  assert.equal(hiddenFinish.viewMode, 'capsule', 'x=43 is just beyond the 42px undock threshold')
  const settledBounds = windowSpy.mainWindow.getBounds()
  assert.equal(settledBounds.x, 0)
  const afterLostPointerCapture = context.finishCapsuleWindowDrag()
  assert.equal(afterLostPointerCapture.viewMode, 'capsule')
  assert.deepEqual(windowSpy.mainWindow.getBounds(), settledBounds)

  context.persistedState.settings.capsuleContentMode = originalMode
  context.persistedState.window = originalWindow
  context.currentSnapshot.authMode = originalAuthMode
  vm.runInContext(
    'delete capsuleContentSizes.multi.orb; delete capsuleContentSizes.multi.capsule',
    context
  )
}

async function verifyCachesAndOAuth(fixed, windowSpy, measured) {
  fixed.context.persistedState.window.viewMode = 'orb'
  await fixed.setSize(capsuleSizeEvent(windowSpy), {
    width: 72,
    height: 103,
    viewMode: 'orb',
    contentMode: 'single'
  })
  assert.deepEqual(resolveSize(fixed, 'orb'), { width: 72, height: 103 })
  fixed.context.persistedState.window.viewMode = 'capsule'
  assert.deepEqual(resolveSize(fixed, 'capsule'), measured)
  fixed.context.currentSnapshot.authMode = 'chatgpt'
  assert.deepEqual(resolveSize(fixed, 'capsule'), { width: 160, height: 50 })
  assert.deepEqual(resolveSize(fixed, 'orb'), { width: 50, height: 96 })
  fixed.context.currentSnapshot.authMode = 'api'
}

async function verifySizeHandler(fixed, windowSpy) {
  const event = capsuleSizeEvent(windowSpy)
  const previousCount = windowSpy.calls.bounds.length
  await fixed.setSize(event, { width: 1, height: 500 })
  assertRequestedSize(windowSpy, { width: 40, height: 320 })
  assert.deepEqual(resolveSize(fixed, 'capsule'), { width: 40, height: 320 })
  const clampedSizeCount = windowSpy.calls.bounds.length
  await fixed.setSize(event, { width: Number.NaN, height: 50 })
  await fixed.setSize(event, null)
  const mainWindow = fixed.context.mainWindow
  fixed.context.mainWindow = null
  await fixed.setSize(event, { width: 90, height: 60 })
  fixed.context.mainWindow = mainWindow
  assert.equal(windowSpy.calls.bounds.length, clampedSizeCount)
  assert.deepEqual(resolveSize(fixed, 'capsule'), { width: 40, height: 320 })
  assert.ok(clampedSizeCount > previousCount)
}

async function verifyStaleMeasurementsAreRejected(fixed, windowSpy) {
  const event = capsuleSizeEvent(windowSpy)
  const settings = fixed.context.persistedState.settings
  const preferences = fixed.context.persistedState.window
  const singleCapsuleSize = resolveSize(fixed, 'capsule')

  const lateSingleMeasurement = Promise.resolve().then(() =>
    fixed.setSize(event, {
      width: 222,
      height: 77,
      viewMode: 'capsule',
      contentMode: 'single'
    })
  )
  settings.capsuleContentMode = 'multi'
  await lateSingleMeasurement
  assert.deepEqual(resolveSize(fixed, 'capsule'), { width: 160, height: 50 })

  await fixed.setSize(event, {
    width: 222,
    height: 77,
    viewMode: 'capsule',
    contentMode: 'multi'
  })
  assert.deepEqual(resolveSize(fixed, 'capsule'), { width: 222, height: 77 })

  const lateCapsuleMeasurement = Promise.resolve().then(() =>
    fixed.setSize(event, {
      width: 333,
      height: 88,
      viewMode: 'capsule',
      contentMode: 'multi'
    })
  )
  preferences.viewMode = 'orb'
  await lateCapsuleMeasurement
  assert.deepEqual(resolveSize(fixed, 'orb'), { width: 50, height: 96 })

  await fixed.setSize(event, {
    width: 72,
    height: 103,
    viewMode: 'orb',
    contentMode: 'multi'
  })
  assert.deepEqual(resolveSize(fixed, 'orb'), { width: 72, height: 103 })

  settings.capsuleContentMode = 'single'
  preferences.viewMode = 'capsule'
  assert.deepEqual(resolveSize(fixed, 'capsule'), singleCapsuleSize)
  assert.deepEqual(singleCapsuleSize, { width: 40, height: 320 })
}

async function verifyCockpitAnimations() {
  await app.whenReady()
  app.on('window-all-closed', () => {})
  const window = new BrowserWindow({
    show: false,
    width: 160,
    height: 57,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false
  })
  const windowSpy = trackBrowserWindow(window)
  window.setBounds({ x: 200, y: 200, width: 160, height: 57 })
  try {
    await window.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(capsuleFixtureHtml(await readRendererStyles()))}`
    )
    await verifyAnimationNames(window)
    const measured = await measureApiCapsule(window)
    const fixed = createMainFixture(windowSpy.mainWindow, fixedMainFixture)
    await fixed.setSize(capsuleSizeEvent(windowSpy), measured)
    const startBounds = window.getBounds()
    const progressRect = await getProgressRect(window)
    const legacyBounds = await verifyLegacyDrag(windowSpy, measured, startBounds)
    await verifyMeasuredDragAndSync(fixed, windowSpy, { measured, startBounds, progressRect })
    await verifyCachesAndOAuth(fixed, windowSpy, measured)
    verifyDockSizing(fixed, windowSpy, measured)
    verifyResizeDuringOrbDrag(fixed, windowSpy)
    await verifySizeHandler(fixed, windowSpy)
    await verifyStaleMeasurementsAreRejected(fixed, windowSpy)
    console.log(
      `API CSS=${measured.width}x${measured.height}; old drag=${legacyBounds.width}x${legacyBounds.height}; fixed height=${startBounds.height}; progress=${progressRect.width}x${progressRect.height}`
    )
  } finally {
    window.destroy()
  }
}

verifyCockpitAnimations().then(
  () => app.quit(),
  (error) => {
    console.error(error)
    app.exit(1)
  }
)
