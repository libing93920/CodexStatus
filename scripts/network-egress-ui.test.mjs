/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, ipcMain } from 'electron'
import { build } from 'esbuild'

app.disableHardwareAcceleration()
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'network-egress-ui-'))
app.setPath('userData', directory)
const errors = []
const queries = []
const measurements = []
const LONG_COUNTRY = 'United States of the Remote Pacific Territories and Northern Islands'
let window
let now = Date.parse('2026-11-05T01:00:00Z')
let fail = true
let country = 'United States'
let release
let hold = false
let networkCalls = 0
const watchdog = setTimeout(() => finish(new Error('Network egress UI watchdog timeout')), 90_000)
const evaluate = (code) => window.webContents.executeJavaScript(code, true)

async function cssTree(file) {
  const source = await readFile(file, 'utf8')
  const parts = source.split(/(@import\s+['"][^'"]+['"]\s*;)/g)
  return (
    await Promise.all(
      parts.map((part) => {
        const match = part.match(/^@import\s+['"]([^'"]+)['"]\s*;$/)
        return match ? cssTree(resolve(dirname(file), match[1])) : part
      })
    )
  ).join('')
}

async function waitFor(expression) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await evaluate(expression)) return
    await delay(40)
  }
  throw new Error('UI timed out: ' + expression + '; console: ' + errors.join('; '))
}

async function clickRefresh() {
  await evaluate("document.querySelector('.network-egress__refresh').click()")
}

async function pressKey(keyCode, modifiers = []) {
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  await delay(30)
}

async function moveToPoint(point) {
  window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
}

async function moveTo(selector) {
  const point = await evaluate(`(() => {
    const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) }
  })()`)
  window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
}

async function clickTab(text) {
  await evaluate(
    `Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === ${JSON.stringify(text)}).click()`
  )
  await delay(100)
}

async function capture(name) {
  const frame = await new Promise((resolve) => {
    window.webContents.once('paint', (_event, _dirty, image) => resolve(image))
    window.webContents.invalidate()
  })
  await writeFile(join(directory, name + '.png'), frame.toPNG())
}

async function verifyRequests() {
  assert.equal(networkCalls, 0, 'hidden initial details do not query')
  window.setOpacity(0)
  window.showInactive()
  await waitFor("document.querySelector('.network-egress__failed')")
  assert.equal(await evaluate("!!document.querySelector('.network-egress__previous')"), false)
  const beforeIconClick = networkCalls
  await evaluate("document.querySelector('.detail-row__icon').click()")
  assert.equal(networkCalls, beforeIconClick, 'globe icon is not the refresh control')
  fail = false
  await clickRefresh()
  await waitFor(
    "document.querySelector('.network-egress[aria-busy=false] .network-egress__country')"
  )
  assert.equal(queries.at(-1).force, true)
  const originalLocation = await evaluate(
    "document.querySelector('.network-egress__country').textContent"
  )
  hold = true
  await clickRefresh()
  await waitFor("document.querySelector('.network-egress[aria-busy=true]')")
  const inFlightCalls = networkCalls
  await clickRefresh()
  assert.equal(networkCalls, inFlightCalls, 'disabled refresh cannot submit twice')
  assert.equal(await evaluate("document.querySelector('.network-egress__refresh').disabled"), true)
  assert.match(
    await evaluate("document.querySelector('.network-egress__previous').textContent"),
    /上次查询/
  )
  fail = true
  hold = false
  release()
  await waitFor(
    "document.querySelector('.network-egress[aria-busy=false] .network-egress__previous')"
  )
  assert.equal(
    await evaluate("document.querySelector('.network-egress__country').textContent"),
    originalLocation
  )
  await moveTo('.network-egress__country')
  await waitFor("document.querySelector('.network-egress__tooltip:popover-open')")
  assert.equal(
    await evaluate("document.querySelector('.network-egress__tooltip .network-egress__error')"),
    null
  )
  await capture('failed-with-previous-location-tooltip')
  window.webContents.sendInputEvent({ type: 'mouseMove', x: 4, y: 4 })
  fail = false
  await clickRefresh()
  await waitFor(
    "document.querySelector('.network-egress[aria-busy=false]') && !document.querySelector('.network-egress__previous')"
  )
  console.log('PASS first failure, retry, busy guard, stale result and recovery')
}

async function verifyVisibility(cacheMs) {
  const before = networkCalls
  window.hide()
  now += cacheMs - 1
  await delay(160)
  assert.equal(networkCalls, before, 'hidden window does not query')
  window.showInactive()
  await delay(180)
  assert.equal(networkCalls, before, 'reopen uses unexpired cache')
  window.hide()
  now += 1
  await delay(100)
  window.showInactive()
  await waitFor(
    `document.querySelector('.network-egress[aria-busy=false]') && ${before} < window.testNetworkCalls`
  )
  assert.equal(networkCalls, before + 1, 'cache expiry rechecks on reopen')
  await clickTab('设置')
  assert.equal(await evaluate("!!document.querySelector('.network-egress')"), false)
  const subscriptionsBefore = queries.length
  window.hide()
  await delay(80)
  window.showInactive()
  await delay(100)
  assert.equal(queries.length, subscriptionsBefore, 'other tabs do not query')
  await clickTab('详情')
  await waitFor(
    "document.querySelector('.network-egress[aria-busy=false] .network-egress__country')"
  )
  assert.equal(networkCalls, before + 1, 'return to details uses cache')
  console.log('PASS native visibility, 5-minute cache expiry and details-only queries')
}

async function verifyThemes(settings, themes, preferences) {
  country = LONG_COUNTRY
  await clickRefresh()
  await waitFor(
    `document.querySelector('.network-egress[aria-busy=false] .network-egress__country')?.textContent.includes(${JSON.stringify(LONG_COUNTRY)})`
  )
  await evaluate(`(() => {
    const probe = document.createElement('span')
    probe.className = 'model-board__tooltip network-egress-style-probe'
    probe.style.visibility = 'hidden'
    probe.textContent = 'Style probe'
    document.querySelector('.panel').append(probe)
  })()`)
  for (const theme of themes) {
    for (const locale of ['zh-CN', 'en-US']) {
      settings.theme = theme
      settings.locale = locale
      window.webContents.send('codex-status:preferences-updated', {
        settings,
        window: preferences,
        teamAdminAllowed: false
      })
      await waitFor(
        `document.querySelector('[data-theme=${theme}]') && document.querySelector('.network-egress[aria-busy=false]') && document.querySelector('.network-egress__country') && document.querySelector('.network-egress__refresh')?.textContent === ${JSON.stringify(locale === 'zh-CN' ? '网络出口' : 'Network egress')}`
      )
      for (const width of [480, 360]) {
        window.setContentSize(width, 820)
        await delay(width === 480 ? 500 : 80)
        await evaluate("document.querySelector('.network-egress').scrollIntoView({block:'center'})")
        const metrics = await evaluate(`(() => {
          const row = document.querySelector('.network-egress')
          const country = row.querySelector('.network-egress__country')
          const label = row.querySelector('.network-egress__refresh')
          const value = row.querySelector('.detail-row__value-group')
          const peer = document.querySelector('.panel__rows > .detail-row:not(.network-egress)')
          const box = element => element.getBoundingClientRect()
          return {
            rowHeight: row.offsetHeight,
            peerHeight: peer.offsetHeight,
            labelRight: box(label).right,
            valueLeft: box(value).left,
            countryWidth: country.clientWidth,
            countryScrollWidth: country.scrollWidth,
            countryHeight: country.clientHeight,
            countryScrollHeight: country.scrollHeight,
            whiteSpace: getComputedStyle(country).whiteSpace,
            textOverflow: getComputedStyle(country).textOverflow,
            countryText: country.textContent
          }
        })()`)
        assert.ok(
          Math.abs(metrics.rowHeight - metrics.peerHeight) <= 1,
          `${theme}/${locale}/${width}: row height differs`
        )
        assert.ok(
          metrics.labelRight <= metrics.valueLeft + 1,
          `${theme}/${locale}/${width}: label overlaps location`
        )
        assert.ok(
          metrics.countryWidth > 0 && metrics.countryScrollWidth > metrics.countryWidth,
          `${theme}/${locale}/${width}: long location must truncate`
        )
        assert.ok(
          metrics.countryScrollHeight <= metrics.countryHeight + 1,
          `${theme}/${locale}/${width}: location wraps`
        )
        assert.equal(metrics.whiteSpace, 'nowrap')
        assert.equal(metrics.textOverflow, 'ellipsis')
        measurements.push({ theme, locale, width, ...metrics })
        if (locale === 'zh-CN' && width === 480) await capture(theme + '-row')
        await moveTo('.network-egress__country')
        await waitFor("document.querySelector('.network-egress__tooltip:popover-open')")
        const tooltip = await evaluate(`(() => {
          const popup = document.querySelector('.network-egress__tooltip')
          const probe = document.querySelector('.network-egress-style-probe')
          const box = popup.getBoundingClientRect()
          const style = element => {
            const computed = getComputedStyle(element)
            return ['backgroundColor', 'backgroundImage', 'borderTopColor', 'borderTopStyle', 'borderTopWidth', 'borderRadius', 'color', 'fontFamily', 'fontSize', 'fontWeight', 'fontVariantNumeric', 'boxShadow']
              .map(key => [key, computed[key]])
          }
          return {
            left: box.left, top: box.top, right: box.right, bottom: box.bottom,
            labels: Array.from(popup.querySelectorAll('dt')).map(item => item.textContent),
            rows: Array.from(popup.querySelectorAll('dd')).map(item => item.textContent),
            extra: popup.querySelector('time, .network-egress__isp, .network-egress__hint, .network-egress__error') !== null,
            targetStyle: style(popup), probeStyle: style(probe)
          }
        })()`)
        assert.ok(
          tooltip.left >= 0 && tooltip.top >= 0,
          `${theme}/${locale}/${width}: tooltip exceeds top/left viewport`
        )
        assert.ok(
          tooltip.right <= width && tooltip.bottom <= 820,
          `${theme}/${locale}/${width}: tooltip exceeds viewport`
        )
        assert.equal(tooltip.labels.length, 2)
        assert.equal(tooltip.rows.length, 2)
        assert.ok(tooltip.rows[0].includes(LONG_COUNTRY), `${theme}: tooltip omits full location`)
        assert.match(tooltip.rows[1], /^2001:db8:/)
        assert.equal(tooltip.extra, false)
        assert.deepEqual(
          tooltip.targetStyle,
          tooltip.probeStyle,
          `${theme}: tooltip style differs from model tooltip`
        )
        if (locale === 'zh-CN' && width === 480) await capture(theme + '-tooltip')
        window.webContents.sendInputEvent({ type: 'mouseMove', x: 4, y: 4 })
        await waitFor("!document.querySelector('.network-egress__tooltip:popover-open')")
        if (locale === 'zh-CN' && width === 480) {
          for (const selector of [
            '.network-egress .detail-row__icon',
            '.network-egress__refresh'
          ]) {
            await moveTo(selector)
            await delay(50)
            assert.equal(
              await evaluate("!!document.querySelector('.network-egress__tooltip:popover-open')"),
              false
            )
          }
          const blank = await evaluate(`(() => {
            const row = document.querySelector('.network-egress')
            const label = row.querySelector('.network-egress__refresh').getBoundingClientRect()
            const value = row.querySelector('.detail-row__value-group').getBoundingClientRect()
            return { x: Math.round((label.right + value.left) / 2), y: Math.round(row.getBoundingClientRect().y + 2) }
          })()`)
          await moveToPoint(blank)
          await delay(50)
          assert.equal(
            await evaluate("!!document.querySelector('.network-egress__tooltip:popover-open')"),
            false
          )
        }
      }
    }
  }
  assert.equal(themes.length, 10)
  window.focus()
  await waitFor('document.hasFocus()')
  await evaluate("document.querySelector('.network-egress__refresh').focus()")
  await delay(80)
  assert.equal(
    await evaluate("!!document.querySelector('.network-egress__tooltip:popover-open')"),
    false
  )
  await pressKey('TAB')
  await waitFor("document.activeElement.matches('.network-egress__country')")
  await waitFor("document.querySelector('.network-egress__tooltip:popover-open')")
  await pressKey('ESC')
  await waitFor("!document.querySelector('.network-egress__tooltip:popover-open')")
  assert.equal(await evaluate("document.activeElement.matches('.network-egress__country')"), true)
  await pressKey('TAB')
  await waitFor("!document.activeElement.matches('.network-egress__country')")
  await pressKey('TAB', ['shift'])
  await waitFor("document.activeElement.matches('.network-egress__country')")
  await waitFor("document.querySelector('.network-egress__tooltip:popover-open')")
  await pressKey('ESC')
  await waitFor("!document.querySelector('.network-egress__tooltip:popover-open')")
  await writeFile(join(directory, 'measurements.json'), JSON.stringify(measurements, null, 2))
  console.log(
    'PASS 10 themes × 2 languages × 2 widths, truncated location, tooltip data and row layout'
  )
}

async function loadMainApi() {
  const main = await build({
    stdin: {
      contents: `export {createNetworkEgressService,NETWORK_EGRESS_CACHE_MS} from './src/main/services/network-egress.ts';
        export {DEFAULT_SETTINGS,DEFAULT_WINDOW_PREFERENCES,createEmptySnapshot,THEME_IDS} from './src/shared/capsule.ts';
        export {createEmptyIslandSnapshot} from './src/shared/island.ts';
        export {getPanelVisibility,subscribePanelVisibility} from './src/main/services/panel-visibility.ts';`,
      resolveDir: root
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm'
  })
  return import(
    `data:text/javascript;base64,${Buffer.from(main.outputFiles[0].text).toString('base64')}`
  )
}

function registerFixtureIpc(api, settings) {
  const service = api.createNetworkEgressService({
    now: () => now,
    fetch: async () => {
      networkCalls++
      window.webContents.executeJavaScript(`window.testNetworkCalls = ${networkCalls}`)
      if (hold)
        await new Promise((resolve) => {
          release = resolve
        })
      return {
        status: fail ? 429 : 200,
        json: async () => ({
          success: true,
          ip: '2001:db8:1234:5678:abcd:ef12:3456:7890',
          country,
          region: 'California',
          city: 'Rancho Santa Margarita',
          connection: { isp: 'Example International Telecommunications Network Provider' }
        })
      }
    }
  })
  ipcMain.handle('codex-status:bootstrap', () => ({
    settings,
    window: api.DEFAULT_WINDOW_PREFERENCES,
    teamAdminAllowed: false,
    snapshot: api.createEmptySnapshot(),
    role: 'panel',
    panelView: 'details',
    island: api.createEmptyIslandSnapshot(),
    announcement: null,
    version: 'fixture'
  }))
  ipcMain.handle('codex-status:network-egress', (_event, locale, force) => {
    queries.push({ locale, force })
    return service.get(locale, force)
  })
  ipcMain.handle('codex-status:panel-visibility', (event) =>
    api.getPanelVisibility(window, event.sender.id)
  )
  ipcMain.handle('codex-status:panel-ready', () => {})
  ipcMain.handle('codex-status:token-usage', () => ({
    available: false,
    days: [],
    models: [],
    totals: {}
  }))
}

async function createFixturePage() {
  const preload = join(directory, 'preload.cjs')
  await build({
    entryPoints: [join(root, 'src/preload/index.ts')],
    bundle: true,
    platform: 'node',
    external: ['electron'],
    format: 'cjs',
    outfile: preload
  })
  const renderer = await build({
    entryPoints: [join(root, 'scripts/fixtures/network-egress-renderer.jsx')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  await writeFile(join(directory, 'renderer.js'), renderer.outputFiles[0].text)
  const styles =
    (await cssTree(join(root, 'src/renderer/src/assets/main.css'))) +
    (await cssTree(join(root, 'src/renderer/src/assets/themes.css')))
  const html = join(directory, 'fixture.html')
  await writeFile(
    html,
    `<!doctype html><html><head><meta charset="utf-8"><style>${styles}</style></head><body><div id="root"></div><script src="./renderer.js"></script></body></html>`
  )
  return { html, preload }
}

async function run() {
  const api = await loadMainApi()
  const settings = { ...api.DEFAULT_SETTINGS }
  registerFixtureIpc(api, settings)
  const { html, preload } = await createFixturePage()
  await app.whenReady()
  window = new BrowserWindow({
    show: false,
    width: 480,
    height: 820,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: true
    }
  })
  api.subscribePanelVisibility(window)
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error') errors.push(event.message)
  })
  await window.loadFile(html)
  await waitFor("document.querySelector('.network-egress')")
  await verifyRequests()
  await verifyVisibility(api.NETWORK_EGRESS_CACHE_MS)
  await verifyThemes(settings, api.THEME_IDS, api.DEFAULT_WINDOW_PREFERENCES)
  assert.deepEqual(errors, [])
  console.log('Network egress UI passed. Screenshots and measurements: ' + directory)
}

function finish(error) {
  clearTimeout(watchdog)
  window?.destroy()
  if (error) {
    console.error(error)
    app.exit(1)
  } else app.quit()
}

run().then(() => finish(), finish)
