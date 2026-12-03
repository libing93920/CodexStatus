/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import { build } from 'esbuild'
import {
  collectAntigravityUsageSnapshot,
  expireAntigravityQuotaSnapshot
} from '../src/main/services/antigravity-quota.ts'
import { setDiagDirectory } from '../src/main/services/diag-log.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CAPSULE_NOW_MS = Date.parse('2027-01-15T08:00:00.000Z')
assert.ok(process.env.PI_SCRATCH_DIR, 'Run through run-with-test-scratch.mjs')
const directory = await mkdtemp(join(resolve(process.env.PI_SCRATCH_DIR), 'renderer-memory-'))
app.setPath('userData', join(directory, 'user-data'))
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
let window
let debuggerAttached = false
const timeout = setTimeout(() => {
  console.error('Renderer memory test timed out')
  app.exit(1)
}, 60_000)

async function createFixture(query) {
  const bundle = await build({
    entryPoints: [join(ROOT, 'scripts/fixtures/memory-renderer.jsx')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  await writeFile(join(directory, 'fixture.js'), bundle.outputFiles[0].text)
  await writeFile(
    join(directory, 'fixture.html'),
    `<!doctype html><meta charset="utf-8"><style>.panel__content{height:120px!important;overflow:auto!important}</style><div id="root"></div><script src="fixture.js"></script>`
  )
  await app.whenReady()
  window = new BrowserWindow({
    show: false,
    width: 560,
    height: 700,
    webPreferences: { offscreen: true, backgroundThrottling: false }
  })
  await window.loadURL(`${pathToFileURL(join(directory, 'fixture.html')).href}?${query}`)
  if (new URLSearchParams(query).get('role') === 'hover') {
    await waitFor('Boolean(window.memoryFixture)')
  } else {
    await waitFor("document.querySelector('.app-shell')")
  }
}

const evaluate = (expression) => window.webContents.executeJavaScript(expression, true)

async function waitFor(expression, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await evaluate(expression)) return
    await delay(20)
  }
  throw new Error(`Timed out waiting for ${expression}`)
}

async function collectQuotaFixtures() {
  const now = new Date(CAPSULE_NOW_MS)
  const filePath = join(directory, 'antigravity-quota.json')
  setDiagDirectory(directory)
  const group = (label, shortRemaining, longRemaining) => ({
    label,
    buckets: [
      { window: '5h', remainingPercent: shortRemaining, resetsInSeconds: 3600 },
      { window: '7d', remainingPercent: longRemaining, resetsInSeconds: 172800 }
    ]
  })
  const thirdParty = group('Claude/GPT', 5, 10)
  const collect = async (groups) => {
    await writeFile(filePath, JSON.stringify({ fetchedAt: now.toISOString(), payload: { groups } }))
    return collectAntigravityUsageSnapshot({ filePath, now: () => now })
  }
  return {
    mixed: await collect([thirdParty, group('Gemini', 50, 40)]),
    weekly99: await collect([thirdParty, group('Gemini', 50, 99)]),
    empty: await collect([thirdParty]),
    exhausted: await collect([thirdParty, group('Gemini', 0, 40)]),
    reversed: await collect([thirdParty, group('Gemini', 10, 40)]),
    shortOnly: await collect([
      thirdParty,
      { label: 'Gemini', buckets: [{ window: '5h', remainingPercent: 25, resetsInSeconds: 3600 }] }
    ]),
    unknownCycles: await collect([
      {
        label: 'Gemini',
        // 保持窗口数量相同，验证悬停会响应周期变化。
        buckets: [
          { id: 'unlabeled-a', remainingPercent: 35, resetsInSeconds: 3600 },
          { id: 'unlabeled-b', remainingPercent: 70, resetsInSeconds: 7200 }
        ]
      }
    ])
  }
}

async function assertQuotaRows(row, label, value) {
  await waitFor(`document.querySelector('${row}')`)
  assert.deepEqual(
    await evaluate(`Array.from(document.querySelectorAll('${row}'), (node) => [
      node.querySelector('${label}').textContent,
      node.querySelector('${value}').textContent
    ])`),
    [
      ['5h', '50%'],
      ['7d', '40%']
    ]
  )
}

async function runAntigravityQuotaDisplays() {
  const { mixed, weekly99, empty, exhausted, reversed, shortOnly, unknownCycles } =
    await collectQuotaFixtures()
  const snapshot = encodeURIComponent(JSON.stringify(mixed))

  await createFixture(`role=panel&snapshot=${snapshot}`)
  await assertQuotaRows('.quota-card', '.quota-card__label', '.quota-card__value')
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(empty)})`)
  await waitFor("document.querySelector('.panel').textContent.includes('No Gemini quota')")
  assert.equal(await evaluate("document.querySelectorAll('.quota-card').length"), 0)
  window.destroy()

  await createFixture(`role=hover&snapshot=${snapshot}`)
  await assertQuotaRows('.quota-hover__group', '.team-row__tooltip-label', '.quota-hover__value')
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(unknownCycles)})`)
  await waitFor("!document.querySelector('.quota-hover__group')")
  window.destroy()

  await createFixture(`role=capsule&snapshot=${snapshot}`)
  const fullPercent = "document.querySelector('.capsule__percent')?.textContent"
  const minimalPercent = "document.querySelector('.capsule__minimal-value')?.textContent"
  await waitFor(fullPercent)
  assert.equal(await evaluate(fullPercent), '40%')
  assert.equal(await evaluate("document.querySelector('.capsule__pick').textContent"), '7d')
  await waitFor(minimalPercent, 250)
  assert.equal(await evaluate(minimalPercent), '40')
  await assertMinimalQuota('40', 50, [50, 60])

  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(reversed)})`)
  await assertMinimalQuota('10', 50, [90, 60])
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(exhausted)})`)
  await assertMinimalQuota('0', 50, [100, 60])
  const timedSnapshot = expireAntigravityQuotaSnapshot(
    { ...weekly99, antigravityFreshUntilMs: CAPSULE_NOW_MS + 3 * 60 * 60 * 1000 },
    CAPSULE_NOW_MS + 60 * 60 * 1000
  )
  await evaluate(`memoryFixture.setNow(${CAPSULE_NOW_MS + 60 * 60 * 1000}); memoryFixture.tick(1)`)
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(timedSnapshot)})`)
  await assertMinimalQuota('99', 50, [1], 1)
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(shortOnly)})`)
  await assertMinimalQuota('25', 40, [75])
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(empty)})`)
  await assertMinimalQuota('--', 40, [100])
  assert.equal(
    await evaluate("document.querySelectorAll('.capsule__minimal-ring-track').length"),
    1
  )
  await verifyCapsuleHoverCloses(mixed, unknownCycles)
  window.destroy()
  window = undefined

  console.log('PASS Antigravity sidecar quotas reach the details, hover, full and minimal capsule')
  await runCodexMinimalQuotas(empty)
}

async function runCodexMinimalQuotas(empty) {
  const apiSnapshot = { ...empty, agentId: 'codex', authMode: 'api', rateLimits: [] }
  await createFixture(`role=capsule&snapshot=${encodeURIComponent(JSON.stringify(apiSnapshot))}`)
  await waitFor("document.querySelector('.capsule__minimal-value')?.textContent === '--'", 250)
  await waitFor('memoryFixture.capsuleMinimalPayloads.at(-1)?.size?.width === 40')
  assert.equal(await evaluate("document.querySelectorAll('.capsule__minimal-ring').length"), 0)
  assert.equal(
    await evaluate("document.querySelectorAll('.capsule__minimal-ring-inactive').length"),
    0
  )
  await verifyMinimalApiAgentSwitch(apiSnapshot)
  const subscription = {
    ...apiSnapshot,
    authMode: 'chatgpt',
    rateLimits: [
      { id: 'secondary', label: 'secondary', remainingPercent: 99, usedPercent: 1 },
      { id: 'primary', label: '5h', windowMinutes: 300, remainingPercent: 18, usedPercent: 82 }
    ]
  }
  await evaluate(`window.codexStatus.bootstrap().then((payload) => {
    payload.settings.percentageMode = 'used';
    memoryFixture.emit('preferences', payload);
    memoryFixture.emit('snapshot', ${JSON.stringify(subscription)});
  })`)
  await assertMinimalQuota('18', 50, [82, 1])
  const [weekly, short] = subscription.rateLimits
  const weeklyOnly = {
    ...subscription,
    rateLimits: [weekly, { ...short, remainingPercent: undefined, usedPercent: undefined }]
  }
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(weeklyOnly)})`)
  await assertMinimalQuota('99', 50, [1], 1)
  assert.match(
    await evaluate("document.querySelector('.capsule').getAttribute('aria-label')"),
    /99%.*7d/
  )
  window.destroy()
  window = undefined
  console.log('PASS Codex minimal mode switches from API tokens to remaining quota in period order')
}

async function verifyMinimalApiAgentSwitch(snapshot) {
  const value = "document.querySelector('.capsule__minimal-value')?.textContent"
  const refresh = { ...snapshot, generatedAt: '2027-01-15T10:00:00Z' }
  await evaluate(`window.pendingUsage = [];
    window.codexStatus.getTokenUsage = () => new Promise((resolve) => pendingUsage.push(resolve));
    window.finishUsage = (index, total) => pendingUsage[index]({
      available: true, totals: { total, input: 0, cachedInput: 0 }
    });
    memoryFixture.emit('snapshot', ${JSON.stringify(refresh)})`)
  await waitFor('pendingUsage.length === 1')
  await evaluate('finishUsage(0, 42)')
  await waitFor(`${value} === '42'`)

  const next = { ...refresh, generatedAt: '2027-01-15T11:00:00Z' }
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(next)})`)
  await waitFor('pendingUsage.length === 2')
  assert.equal(await evaluate(value), '42', 'same-agent refresh keeps the last reading')
  await evaluate(
    `memoryFixture.emit('snapshot', ${JSON.stringify({ ...next, agentId: 'claude' })})`
  )
  await waitFor(`pendingUsage.length === 3 && ${value} === '--'`)
  await evaluate('finishUsage(1, 99)')
  assert.equal(await evaluate(value), '--', 'late result belongs to the previous agent')
  await evaluate('finishUsage(2, 0)')
  await waitFor(`${value} === '0'`)
}

async function assertMinimalQuota(value, size, offsets, inactiveCount = 0) {
  await waitFor(
    `document.querySelector('.capsule__minimal-value')?.textContent === ${JSON.stringify(value)}`
  )
  await waitFor(
    `memoryFixture.capsuleMinimalPayloads.at(-1)?.enabled === true &&
      memoryFixture.capsuleMinimalPayloads.at(-1)?.size?.width === ${size} &&
      memoryFixture.capsuleMinimalPayloads.at(-1)?.size?.height === ${size}`
  )
  assert.deepEqual(
    await evaluate(`Array.from(document.querySelectorAll('.capsule__minimal-ring-progress'), (ring) => ({
      pathLength: ring.getAttribute('pathLength'),
      offset: Number(ring.getAttribute('stroke-dashoffset'))
    }))`),
    offsets.map((offset) => ({ pathLength: '100', offset }))
  )
  assert.equal(
    await evaluate("document.querySelectorAll('.capsule__minimal-ring-inactive').length"),
    inactiveCount
  )
}

async function verifyCapsuleHoverCloses(mixed, unknownCycles) {
  const hoverVisible = 'memoryFixture.capsuleHoverRequests.at(-1)'
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(mixed)})`)
  await evaluate(`document.querySelector('.capsule').dispatchEvent(
    new PointerEvent('pointerover', { bubbles: true })
  )`)
  await waitFor(`${hoverVisible} === true`)
  await evaluate(`memoryFixture.emit('snapshot', ${JSON.stringify(unknownCycles)})`)
  await waitFor(`${hoverVisible} === false`)
  assert.equal(await evaluate("document.querySelector('.capsule__percent').textContent"), '35%')
  assert.equal(await evaluate("Boolean(document.querySelector('.capsule__pick'))"), false)
  // 等待超过悬停延迟，确保无周期可展示时不会再次打开。
  await delay(400)
  assert.equal(await evaluate(hoverVisible), false)
}

async function runCapsuleTicks() {
  await createFixture('role=capsule')
  await waitFor(
    "document.querySelector('.app-shell--capsule') && memoryFixture.activeIntervals() === 1"
  )
  assert.equal(await evaluate('memoryFixture.dateTimeFormatCount()'), 0)
  await evaluate('memoryFixture.tick(1000)')
  await delay(20)
  assert.equal(await evaluate('memoryFixture.dateTimeFormatCount()'), 0)
  window.destroy()
  window = undefined
  console.log('PASS capsule 1000 ticks create no date Intl instances')
}

async function runCapsuleMinimalInteraction() {
  await createFixture('role=capsule&contentMode=multi')
  await waitFor("document.querySelectorAll('.capsule__quota-group').length === 2")
  await evaluate(`window.codexStatus.bootstrap().then(({ snapshot }) =>
    memoryFixture.emit('snapshot', {
      ...snapshot, capsuleQuotas: { codex: { fiveHour: 90 }, antigravity: { weekly: 12 } }
    }))`)
  await waitFor(
    "document.querySelector('.capsule--minimal') && memoryFixture.capsuleMinimalPayloads.at(-1)?.enabled === true",
    220
  )

  assert.equal(
    await evaluate("document.querySelector('.capsule__minimal-value')?.textContent"),
    '90',
    'three-second collapse keeps the current quota value'
  )
  await evaluate(`document.querySelector('.capsule').dispatchEvent(
    new PointerEvent('pointerover', { bubbles: true, pointerId: 7, pointerType: 'mouse' })
  )`)
  await waitFor(
    "memoryFixture.capsuleMinimalPayloads.at(-1)?.enabled === false && document.querySelectorAll('.capsule__quota-group').length === 2",
    100
  )
  assert.deepEqual(
    await evaluate(
      "Array.from(document.querySelectorAll('.capsule__quota-group'), (group) => group.textContent.trim())"
    ),
    ['5h 90%', '12%']
  )

  window.destroy()
  window = undefined
  console.log(
    'PASS multi-agent capsule collapses to the current agent and restores both groups on pointer entry'
  )
}

async function runMultiQuotaCapsule() {
  const { mixed } = await collectQuotaFixtures()
  const snapshot = {
    ...mixed,
    agentId: 'codex',
    authMode: 'chatgpt',
    rateLimitSource: 'official',
    canRefresh: false,
    capsuleQuotas: {
      codex: { weekly: 76 },
      antigravity: { weekly: 91, fiveHour: 42 }
    }
  }
  await createFixture(
    `role=capsule&contentMode=multi&snapshot=${encodeURIComponent(JSON.stringify(snapshot))}`
  )
  await waitFor("document.querySelectorAll('.capsule__quota-group').length === 2")
  await waitFor("memoryFixture.capsuleSizeRequests.at(-1)?.contentMode === 'multi'")
  const groupText = `Array.from(document.querySelectorAll('.capsule__quota-group'), (group) =>
    group.textContent.replace(/\\s+/g, ''))`
  const groupLabels = `Array.from(document.querySelectorAll('.capsule__quota-group'), (group) =>
    group.getAttribute('aria-label'))`
  assert.deepEqual(await evaluate(groupText), ['76%', '91%42%'])
  assert.deepEqual(await evaluate(groupLabels), [
    'Codex, weekly 76%, 5h —',
    'Antigravity, weekly 91%, 5h 42%'
  ])
  assert.equal(
    await evaluate("document.querySelectorAll('.capsule__quota-groups.is-vertical').length"),
    0,
    'quota groups use horizontal layout in capsule mode'
  )

  await evaluate(
    `memoryFixture.emit('snapshot', ${JSON.stringify({
      ...snapshot,
      capsuleQuotas: { codex: { fiveHour: 42 }, antigravity: { weekly: 0 } }
    })})`
  )
  await waitFor(
    "Array.from(document.querySelectorAll('.capsule__quota-group'))[0]?.textContent.replace(/\\s+/g, '') === '5h42%'"
  )
  assert.deepEqual(await evaluate(groupText), ['5h42%', '0%'])
  assert.deepEqual(await evaluate(groupLabels), [
    'Codex, weekly —, 5h 42%',
    'Antigravity, weekly 0%, 5h —'
  ])

  await evaluate(`window.codexStatus.updateSettings({
    percentageMode: 'used', agentId: 'antigravity'
  }).then((payload) => memoryFixture.emit('preferences', payload))`)
  await waitFor(
    "Array.from(document.querySelectorAll('.capsule__quota-group'))[0]?.textContent.replace(/\\s+/g, '') === '5h58%'"
  )
  assert.deepEqual(await evaluate(groupText), ['5h58%', '100%'])
  assert.deepEqual(await evaluate(groupLabels), [
    'Codex, weekly —, 5h 58%',
    'Antigravity, weekly 100%, 5h —'
  ])

  await evaluate(
    `memoryFixture.emit('snapshot', ${JSON.stringify({
      ...snapshot,
      agentId: 'antigravity',
      capsuleQuotas: { codex: { weekly: 40 }, antigravity: { fiveHour: 33 } }
    })})`
  )
  await waitFor(
    "Array.from(document.querySelectorAll('.capsule__quota-group'))[1]?.textContent.replace(/\\s+/g, '') === '5h67%'"
  )
  assert.deepEqual(await evaluate(groupText), ['60%', '5h67%'])
  assert.deepEqual(await evaluate(groupLabels), [
    'Codex, weekly 60%, 5h —',
    'Antigravity, weekly —, 5h 67%'
  ])
  assert.equal(await evaluate("Boolean(document.querySelector('.capsule--minimal'))"), false)

  await evaluate(
    `memoryFixture.emit('snapshot', ${JSON.stringify({ ...snapshot, capsuleQuotas: {} })})`
  )
  await waitFor(
    "Array.from(document.querySelectorAll('.capsule__quota-group'))[0]?.textContent.trim() === '—'"
  )
  assert.deepEqual(await evaluate(groupText), ['—', '—'])
  assert.deepEqual(await evaluate(groupLabels), [
    'Codex, weekly —, 5h —',
    'Antigravity, weekly —, 5h —'
  ])

  window.destroy()
  window = undefined
  console.log('PASS multi quota keeps both sources, missing values and used percentages visible')
}

async function runCapsuleContentSetting() {
  await createFixture('role=panel&locale=zh-CN&reset=false')
  await evaluate(
    "memoryFixture.emit('command', { type: 'show-panel-view', panelView: 'settings' })"
  )
  await waitFor(
    "document.querySelector('.panel--settings') && [...document.querySelectorAll('button')].some((button) => button.textContent.trim() === '多 Agent 额度')"
  )
  assert.equal(await evaluate('memoryFixture.settings().capsuleContentMode'), 'single')
  await evaluate(`Array.from(document.querySelectorAll('button'))
    .find((button) => button.textContent.trim() === '多 Agent 额度').click()`)
  await waitFor("memoryFixture.settings().capsuleContentMode === 'multi'")
  assert.equal(await evaluate('memoryFixture.counts.settingsWrites'), 1)
  assert.equal(
    await evaluate(
      'window.codexStatus.bootstrap().then((payload) => payload.settings.capsuleContentMode)'
    ),
    'multi'
  )
  await evaluate(`Array.from(document.querySelectorAll('button'))
    .find((button) => button.textContent.trim() === '当前 Agent').click()`)
  await waitFor("memoryFixture.settings().capsuleContentMode === 'single'")
  assert.equal(await evaluate('memoryFixture.counts.settingsWrites'), 2)
  assert.equal(
    await evaluate(
      'window.codexStatus.bootstrap().then((payload) => payload.settings.capsuleContentMode)'
    ),
    'single'
  )
  window.destroy()
  window = undefined
  console.log('PASS capsule content setting writes and persists through bootstrap')
}

async function runPanelTicksAndVisibility() {
  await createFixture('role=panel')
  await waitFor("document.querySelector('.panel') && memoryFixture.counts.panelReady > 0")
  await waitFor('memoryFixture.pendingQueries() >= 1')
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    0,
    'hidden first load has no clock interval'
  )
  await evaluate('memoryFixture.resolveQueries(false)')
  await evaluate('memoryFixture.setVisible(true)')
  await waitFor('memoryFixture.activeIntervals() === 1')
  await evaluate('memoryFixture.tick(1000)')
  await delay(20)
  assert.ok((await evaluate('memoryFixture.dateTimeFormatCount()')) < 8)
  await evaluate('memoryFixture.setVisible(false)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 0)
  await evaluate('memoryFixture.setVisible(true)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 1)
  await evaluate('memoryFixture.setVisible(true)')
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    1,
    'duplicate show keeps one interval'
  )
  window.destroy()
  window = undefined
  console.log('PASS panel clock pauses while hidden and stays bounded across 1000 ticks')
}

async function runDeferredVisibilityRace() {
  await createFixture('role=panel&probe=true&reset=false')
  await waitFor("document.querySelector('.panel') && memoryFixture.counts.panelReady > 0")
  await waitFor('memoryFixture.pendingQueries() >= 2')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 0)
  const base = await evaluate('memoryFixture.now()')
  await evaluate(`memoryFixture.setNow(${base + 60_000}); memoryFixture.setVisible(true)`)
  await waitFor('memoryFixture.activeIntervals() === 1')
  await waitFor(`Number(document.querySelector('#clock-probe').textContent) === ${base + 60_000}`)
  await evaluate('memoryFixture.resolveQueries(false)')
  await delay(20)
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    1,
    'late false query cannot override show'
  )
  await evaluate('memoryFixture.setVisible(false)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 0)
  await evaluate(`memoryFixture.setNow(${base + 120_000}); memoryFixture.setVisible(true)`)
  await waitFor(`Number(document.querySelector('#clock-probe').textContent) === ${base + 120_000}`)
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    1,
    'show immediately synchronizes the clock'
  )
  await evaluate('memoryFixture.setVisible(true)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 1)
  window.destroy()
  window = undefined
  console.log('PASS visibility query race, hide/show clock sync and duplicate show')
}

async function runHiddenPanelRetention() {
  await createFixture('role=panel&reset=false')
  await waitFor("document.querySelector('.panel') && memoryFixture.counts.panelReady > 0")
  await waitFor('memoryFixture.pendingQueries() >= 1')
  await evaluate('memoryFixture.resolveQueries(false)')
  await evaluate(
    "memoryFixture.emit('command', { type: 'show-panel-view', panelView: 'settings' })"
  )
  await waitFor("document.querySelector('.team-auth__field input')")
  await evaluate(`(() => {
    const input = document.querySelector('.team-auth__field input')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, 'unsaved draft')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.focus()
    const content = document.querySelector('.panel__content')
    content.scrollTop = 80
    window.__panelBefore = document.querySelector('.panel')
    window.__inputBefore = input
  })()`)
  await evaluate('memoryFixture.setVisible(false)')
  await evaluate(`memoryFixture.emit('snapshot', memoryFixture.makeSnapshot())`)
  await evaluate(
    `memoryFixture.emit('broadcast', { id: 'hidden-message', senderPeerId: 'peer', text: 'hidden' })`
  )
  await evaluate('memoryFixture.setVisible(true)')
  const state = await evaluate(`(() => ({
    samePanel: window.__panelBefore === document.querySelector('.panel'),
    sameInput: window.__inputBefore === document.querySelector('.team-auth__field input'),
    value: document.querySelector('.team-auth__field input').value,
    scrollTop: document.querySelector('.panel__content').scrollTop,
    writes: memoryFixture.counts.settingsWrites,
    snapshots: memoryFixture.listenerCount('snapshot'),
    broadcasts: memoryFixture.listenerCount('broadcast'),
    snapshotDeliveries: memoryFixture.deliveryCount('snapshot'),
    broadcastDeliveries: memoryFixture.deliveryCount('broadcast')
  }))()`)
  assert.equal(state.samePanel, true)
  assert.equal(state.sameInput, true)
  assert.equal(state.value, 'unsaved draft')
  assert.equal(state.scrollTop, 80)
  assert.equal(state.writes, 0, 'draft was not committed')
  assert.equal(state.snapshots, 1)
  assert.equal(state.broadcasts, 1)
  assert.ok(state.snapshotDeliveries > 0)
  assert.ok(state.broadcastDeliveries > 0)
  window.destroy()
  window = undefined
  console.log('PASS hidden panel retains subscriptions, DOM, scroll and unsaved draft')
}

async function runPanelUsageVisibility() {
  await createFixture('role=panel&reset=false')
  await waitFor('memoryFixture.counts.panelReady > 0 && memoryFixture.pendingQueries() > 0')
  await evaluate('memoryFixture.resolveQueries(false)')
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 0)

  await evaluate('memoryFixture.setVisible(true)')
  await delay(20)
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 0, 'transparent prepaint')
  await requestPanelReveal({ type: 'show-panel-view', panelView: 'details' })
  await evaluate('memoryFixture.resolveQueries(true)')
  await waitFor('memoryFixture.counts.tokenUsageReads === 3')

  await evaluate(`(() => {
    memoryFixture.setVisible(false)
    memoryFixture.setNow(memoryFixture.now() + 30_000)
    memoryFixture.emit('snapshot', memoryFixture.makeSnapshot())
  })()`)
  await delay(20)
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 3)
  await evaluate('memoryFixture.setVisible(true)')
  await requestPanelReveal({ type: 'show-panel-view', panelView: 'details' })
  await evaluate('memoryFixture.setVisible(false); memoryFixture.resolveQueries(true)')
  await delay(20)
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 3, 'stale reveal response')
  await evaluate('memoryFixture.setVisible(true)')
  await requestPanelReveal({ type: 'reveal-panel' })
  await evaluate('memoryFixture.resolveQueries(true)')
  await waitFor('memoryFixture.counts.tokenUsageReads === 6')
  await verifyShortcutReopenKeepsTab()
  window.destroy()
  window = undefined
  console.log('PASS usage reads only after panel reveal and refreshes after reopen')
}

async function requestPanelReveal(command) {
  const ready = await evaluate('memoryFixture.counts.panelReady')
  await evaluate(`memoryFixture.emit('command', ${JSON.stringify(command)})`)
  await waitFor(`memoryFixture.counts.panelReady > ${ready} && memoryFixture.pendingQueries() > 0`)
}

async function verifyShortcutReopenKeepsTab() {
  const usageReads = await evaluate('memoryFixture.counts.tokenUsageReads')
  for (const [label, view] of [
    ['Team', 'team'],
    ['Settings', 'settings']
  ]) {
    await evaluate(`Array.from(document.querySelectorAll('[role=tab]'))
      .find((tab) => tab.textContent.trim() === ${JSON.stringify(label)}).click()`)
    await waitFor(`document.querySelector('.panel--${view}')`)
    await evaluate('memoryFixture.setVisible(false)')
    await evaluate('memoryFixture.setVisible(true)')
    await requestPanelReveal({ type: 'reveal-panel' })
    await evaluate('memoryFixture.resolveQueries(true)')
    assert.equal(
      await evaluate(
        `document.querySelector('[role=tab][aria-selected="true"]').textContent.trim()`
      ),
      label
    )
    assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), usageReads)
  }
  console.log('PASS shortcut reveal keeps tabs selected inside the panel')
}

async function runTimezoneFormats() {
  await createFixture('role=panel&reset=false')
  await waitFor("document.querySelector('.panel')")
  window.webContents.debugger.attach('1.3')
  debuggerAttached = true
  const timestamp = '2020-01-10T01:30:00.000Z'
  const outputs = []
  for (const timezoneId of ['Asia/Shanghai', 'America/New_York', 'Pacific/Honolulu']) {
    await window.webContents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId })
    const formatted = await evaluate(
      `memoryFixture.formatAbsoluteDate(${JSON.stringify(timestamp)}, 'en-US')`
    )
    const expected = await evaluate(
      `memoryFixture.expectedAbsoluteDate(${JSON.stringify(timestamp)})`
    )
    assert.equal(formatted, expected, `${timezoneId} absolute date reflects the active zone`)
    outputs.push(formatted)
  }
  assert.equal(new Set(outputs).size, outputs.length)
  await window.webContents.debugger.detach()
  debuggerAttached = false
  window.destroy()
  window = undefined
  console.log('PASS date labels follow emulated timezone changes')
}

async function run() {
  await runAntigravityQuotaDisplays()
  await runMultiQuotaCapsule()
  await runCapsuleContentSetting()
  await runCapsuleMinimalInteraction()
  await runCapsuleTicks()
  await runPanelTicksAndVisibility()
  await runDeferredVisibilityRace()
  await runHiddenPanelRetention()
  await runPanelUsageVisibility()
  await runTimezoneFormats()
}

run()
  .then(() => {
    clearTimeout(timeout)
    app.exit(0)
  })
  .catch((error) => {
    console.error(error)
    clearTimeout(timeout)
    if (debuggerAttached) window?.webContents.debugger.detach()
    window?.destroy()
    app.exit(1)
  })
