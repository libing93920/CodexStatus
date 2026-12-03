/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow } from 'electron'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const THEMES = [
  'midnight',
  'aurora',
  'cyber',
  'titan',
  'poster',
  'memphis',
  'cockpit',
  'inksong',
  'greenhouse',
  'swiss'
]
const MAX_MINIMAL_TEXT_CORNER_RADIUS = 17.2

// 保留失败结果交给底部 rejection handler，避免销毁最后一个窗口时 Electron 提前退出并返回 0。
app.on('window-all-closed', () => {})

async function inspectMinimalWindows(window) {
  return window.webContents.executeJavaScript(`(() => {
    return [...document.querySelectorAll('.minimal-preview__sample')].map((sample) => {
      const capsule = sample.querySelector('.capsule');
      const ball = sample.querySelector('.capsule__minimal');
      const ringSvg = sample.querySelector('.capsule__minimal-ring');
      const inactive = sample.querySelector('.capsule__minimal-ring-track.capsule__minimal-ring-inactive');
      const progressCircles = [...sample.querySelectorAll('.capsule__minimal-ring-progress')];
      const tracks = sample.querySelectorAll('.capsule__minimal-ring-track');
      const value = sample.querySelector('.capsule__minimal-value');
      const range = document.createRange();
      range.selectNodeContents(value);
      const textRect = range.getBoundingClientRect();
      const ballRect = ball.getBoundingClientRect();
      const capsuleStyle = getComputedStyle(capsule);
      const ballStyle = getComputedStyle(ball);
      const badgeStyle = getComputedStyle(capsule, '::after');
      return {
        theme: sample.dataset.theme,
        state: sample.dataset.state,
        isApiMode: sample.dataset.api === 'true',
        weeklyOnly: sample.dataset.periods === '10080',
        trackCount: tracks.length,
        inactive: inactive ? {
          radius: Number(inactive.getAttribute('r')),
          strokeWidth: parseFloat(getComputedStyle(inactive).strokeWidth),
          stroke: getComputedStyle(inactive).stroke,
          opacity: getComputedStyle(inactive).opacity,
          dash: getComputedStyle(inactive).strokeDasharray
        } : undefined,
        expectedProgress: sample.dataset.progress
          ? sample.dataset.progress.split(',').map(Number)
          : [],
        expectedSize: Number(sample.dataset.size),
        capsule: { width: capsule.getBoundingClientRect().width, height: capsule.getBoundingClientRect().height },
        ball: { width: ball.getBoundingClientRect().width, height: ball.getBoundingClientRect().height },
        rings: progressCircles.map((progress) => {
          const track = progress.parentElement.querySelector('.capsule__minimal-ring-track');
          return {
            pathLength: progress?.getAttribute('pathLength'),
            dashOffset: Number(progress?.getAttribute('stroke-dashoffset')),
            radius: Number(progress?.getAttribute('r')),
            strokeWidth: Number(getComputedStyle(progress).strokeWidth.replace('px', '')),
            trackRadius: Number(track?.getAttribute('r')),
            trackWidth: Number(getComputedStyle(track).strokeWidth.replace('px', '')),
            trackStroke: getComputedStyle(track).stroke,
            trackOpacity: getComputedStyle(track).opacity,
            trackDash: getComputedStyle(track).strokeDasharray,
            progressStroke: getComputedStyle(progress).stroke,
            lineCap: getComputedStyle(progress).strokeLinecap
          };
        }),
        ringSize: ringSvg ? {
          width: ringSvg.getBoundingClientRect().width,
          height: ringSvg.getBoundingClientRect().height
        } : undefined,
        text: {
          centerX: ballRect.x + ballRect.width / 2,
          centerY: ballRect.y + ballRect.height / 2,
          value: value.textContent,
          width: textRect.width,
          height: textRect.height,
          cornerRadius: Math.hypot(textRect.width / 2, textRect.height / 2),
          fontSize: Number.parseFloat(getComputedStyle(value).fontSize)
        },
        color: getComputedStyle(value).color,
        capsuleStyle: {
          backgroundColor: capsuleStyle.backgroundColor,
          clipPath: capsuleStyle.clipPath,
          overflow: capsuleStyle.overflow
        },
        ballStyle: {
          backgroundColor: ballStyle.backgroundColor,
          backgroundImage: ballStyle.backgroundImage,
          clipPath: ballStyle.clipPath
        },
        badge: {
          top: badgeStyle.top,
          right: badgeStyle.right,
          width: badgeStyle.width,
          height: badgeStyle.height
        }
      };
    });
  })()`)
}

async function measureTextInk(window, samples) {
  const web = window.webContents
  const visible = await web.capturePage()
  const hiddenStyle = await web.insertCSS(
    '.capsule__minimal-value { visibility: hidden !important }'
  )
  const nextPaint = () =>
    web.executeJavaScript(
      'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))'
    )
  let hidden
  try {
    await nextPaint()
    hidden = await web.capturePage()
  } finally {
    await web.removeInsertedCSS(hiddenStyle)
    await nextPaint()
  }

  const { width, height } = visible.getSize()
  const viewport = await web.executeJavaScript('({width: innerWidth, height: innerHeight})')
  const sx = width / viewport.width
  const sy = height / viewport.height
  const before = visible.toBitmap()
  const after = hidden.toBitmap()
  for (const { text, ball, rings, inactive, state } of samples) {
    const innerRing = inactive ?? rings[0]
    if (!innerRing || text.cornerRadius <= innerRing.radius - innerRing.strokeWidth / 2 - 0.5)
      continue
    // 文本矩形包含字形四角的空白。仅当矩形靠近环时，检查实际绘制的笔画。
    const x0 = Math.max(0, Math.floor((text.centerX - ball.width / 2) * sx))
    const x1 = Math.min(width, Math.ceil((text.centerX + ball.width / 2) * sx))
    const y0 = Math.max(0, Math.floor((text.centerY - ball.height / 2) * sy))
    const y1 = Math.min(height, Math.ceil((text.centerY + ball.height / 2) * sy))
    let radius = 0
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const offset = (y * width + x) * 4
        const painted = [0, 1, 2].some(
          (c) => Math.abs(before[offset + c] - after[offset + c]) >= 16
        )
        if (painted)
          radius = Math.max(
            radius,
            Math.hypot((x + 0.5) / sx - text.centerX, (y + 0.5) / sy - text.centerY)
          )
      }
    }
    assert.ok(radius > 0, `${state}: text must have visible pixels`)
    text.inkRadius = radius
  }
}

function assertQuotaRings(entry) {
  const name = `${entry.theme}/${entry.state}`
  if (entry.weeklyOnly) {
    assert.equal(entry.ball.width, 50, name)
    assert.ok(entry.inactive, name)
  } else {
    assert.equal(entry.inactive, undefined, name)
  }
  if (entry.isApiMode) {
    assert.equal(entry.ringSize, undefined, name)
    assert.equal(entry.rings.length, 0, name)
    return
  }

  const progress = entry.expectedProgress
  const expectedOffsets = progress.length ? progress.map((value) => 100 - value) : [100]
  assert.equal(entry.trackCount, expectedOffsets.length + Number(entry.weeklyOnly), name)
  assert.deepEqual(entry.ringSize, entry.ball, name)
  assert.deepEqual(
    entry.rings.map((ring) => ring.dashOffset),
    expectedOffsets,
    name
  )
  if (progress.length > 0) {
    const lowest = Math.min(...progress)
    assert.equal(entry.text.value, String(lowest), name)
    assert.equal(entry.color, entry.rings[progress.indexOf(lowest)].progressStroke, name)
  }

  let previousEdge = 0
  for (const ring of entry.rings) {
    assert.ok(ring.trackStroke && ring.progressStroke, name)
    assert.notEqual(ring.progressStroke, ring.trackStroke, name)
    assert.equal(ring.trackOpacity, '1', name)
    assert.equal(ring.pathLength, '100', name)
    assert.equal(ring.trackRadius, ring.radius, name)
    assert.equal(ring.trackWidth, ring.strokeWidth, name)
    assert.ok(ring.radius - ring.strokeWidth / 2 > previousEdge, `${name}: adjacent rings overlap`)
    previousEdge = ring.radius + ring.strokeWidth / 2
  }
  assert.ok(previousEdge <= entry.ringSize.width / 2, `${name}: outer ring clipped`)
}

async function verifyMinimalWindows() {
  await app.whenReady()
  const server = await createServer({
    root: repositoryRoot,
    plugins: [react()],
    server: { host: '127.0.0.1', port: 0 }
  })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === 'string')
    throw new Error('Vite preview server did not expose a port')

  const window = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: 530,
    height: 710,
    webPreferences: { offscreen: true, backgroundThrottling: false }
  })
  try {
    await window.loadURL(`http://127.0.0.1:${address.port}/scripts/capsule-minimal-preview.html`)
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 350))
    // 隐藏窗口的动画时钟可能暂停，先结束入场动画再检查最终可见尺寸。
    await window.webContents.executeJavaScript(`(async () => {
      await document.fonts.ready;
      document.querySelectorAll('.capsule__minimal').forEach((ball) => {
        ball.getAnimations().forEach((animation) => animation.finish())
      });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    })()`)

    const inspected = await inspectMinimalWindows(window)
    await measureTextInk(window, inspected)
    const screenshotPath = process.argv
      .find((argument) => argument.startsWith('--screenshot='))
      ?.slice('--screenshot='.length)
    if (screenshotPath) {
      const image = await window.webContents.capturePage()
      const { writeFile } = await import('node:fs/promises')
      await writeFile(screenshotPath, image.toPNG())
    }

    const colors = new Set()
    for (const entry of inspected) {
      assert.deepEqual(
        entry.capsule,
        { width: entry.expectedSize, height: entry.expectedSize },
        entry.theme
      )
      assert.deepEqual(
        entry.ball,
        { width: entry.expectedSize, height: entry.expectedSize },
        entry.theme
      )
      assertQuotaRings(entry)
      assert.equal(entry.capsuleStyle.backgroundColor, 'rgba(0, 0, 0, 0)', entry.theme)
      assert.equal(entry.capsuleStyle.clipPath, 'none', entry.theme)
      assert.equal(entry.capsuleStyle.overflow, 'visible', entry.theme)
      assert.ok(
        entry.ballStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
          entry.ballStyle.backgroundImage !== 'none',
        entry.theme
      )
      assert.match(entry.ballStyle.clipPath, /circle\(50%/, entry.theme)
      if (entry.expectedProgress.length <= 1 && !entry.weeklyOnly) {
        assert.deepEqual(
          entry.badge,
          { top: '1px', right: '1px', width: '6px', height: '6px' },
          entry.theme
        )
      }
      assert.ok(entry.text.width > 0 && entry.text.height > 0, entry.theme)
      const innerRing = entry.inactive ?? entry.rings[0]
      assert.ok(
        entry.text.cornerRadius <= (entry.isApiMode ? 18.5 : MAX_MINIMAL_TEXT_CORNER_RADIUS) &&
          (entry.isApiMode ||
            (entry.text.inkRadius ?? entry.text.cornerRadius) + 0.25 <=
              innerRing.radius - innerRing.strokeWidth / 2),
        `${entry.theme}/${entry.state}: text overlaps inner ring`
      )
      colors.add(entry.color)
    }
    assert.ok(colors.size >= 3, 'theme palette does not reach production preview')

    const quotaSamples = inspected.filter((entry) => !entry.isApiMode)
    const trackColors = new Map()
    for (const theme of THEMES) {
      const themeSamples = quotaSamples.filter((entry) => entry.theme === theme)
      const themeTrackColors = new Set(
        themeSamples.flatMap((entry) => entry.rings.map((ring) => ring.trackStroke))
      )
      assert.equal(themeTrackColors.size, 1, `${theme}: track color changed with quota state`)
      trackColors.set(theme, themeSamples[0].rings[0].trackStroke)
    }
    assert.equal(trackColors.size, THEMES.length)
    assert.equal(
      new Set(trackColors.values()).size,
      THEMES.length,
      'themes must have distinct track colors'
    )

    const apiSamples = inspected.filter((entry) => entry.isApiMode)
    assert.deepEqual(
      apiSamples.map((entry) => entry.text.value),
      ['12万', '1.2亿'],
      'API token formatting must match the production zh-CN formatter'
    )
    const singleQuota = inspected.find((entry) => entry.state === 'single-25')
    const doubleQuota = inspected.find((entry) => entry.state === 'double-72-25')
    assert.ok(singleQuota && doubleQuota)
    assert.equal(singleQuota.expectedSize, 40)
    assert.equal(doubleQuota.expectedSize, 50)
    assert.equal(singleQuota.text.value, '25')
    assert.equal(doubleQuota.text.value, '25')
    assert.equal(
      singleQuota.text.fontSize,
      doubleQuota.text.fontSize,
      'same center value must keep its font size when a second ring is added'
    )
    const [innerRing, outerRing] = doubleQuota.rings
    const clearGap =
      outerRing.radius - innerRing.radius - (outerRing.strokeWidth + innerRing.strokeWidth) / 2
    assert.deepEqual([innerRing.strokeWidth, clearGap, outerRing.strokeWidth], [3.75, 2.75, 4.75])
    assert.equal(singleQuota.rings[0].strokeWidth, innerRing.strokeWidth)
    for (const sample of inspected.filter((entry) => entry.weeklyOnly)) {
      const reference = inspected.find(
        (entry) => entry.theme === sample.theme && entry.expectedProgress.length === 2
      ).rings[0]
      assert.deepEqual(sample.inactive, {
        radius: reference.trackRadius,
        strokeWidth: reference.trackWidth,
        stroke: reference.trackStroke,
        opacity: reference.trackOpacity,
        dash: reference.trackDash
      })
      assert.equal(sample.rings[0].radius, outerRing.radius)
      assert.equal(sample.rings[0].strokeWidth, outerRing.strokeWidth)
    }
    const fullQuota = inspected.find((entry) => entry.state === 'double-full')
    const fullSingleQuota = inspected.find(
      (entry) => entry.theme === 'midnight' && entry.state === '100'
    )
    assert.equal(
      fullQuota.text.fontSize,
      fullSingleQuota.text.fontSize,
      '100 keeps its single-ring font size'
    )
    const edgeQuota = inspected.find((entry) => entry.state === 'double-edge')
    assert.ok(edgeQuota)
    assert.equal(edgeQuota.text.value, '0')
    assert.notEqual(
      edgeQuota.rings[0].progressStroke,
      edgeQuota.rings[1].progressStroke,
      '100% and 0% rings must use distinct quota colors'
    )
    assert.equal(edgeQuota.rings[0].dashOffset, 0, '100% must draw the complete ring')
    assert.equal(edgeQuota.rings[1].dashOffset, 100, '0% must draw no segment')
    assert.equal(edgeQuota.rings[1].lineCap, 'butt', '0% must not render a round-end dot')
    assert.equal(inspected.find((entry) => entry.state === 'triple')?.text.value, '10')
    assert.equal(inspected.find((entry) => entry.state === 'triple')?.expectedSize, 60)
    assert.equal(inspected.find((entry) => entry.state === 'four-windows')?.expectedSize, 64)
    assert.ok(
      apiSamples.every((entry) => entry.text.fontSize <= 14),
      'API minimal font must use the production compact size'
    )
    assert.equal(inspected.length, THEMES.length * 2 + 17)
    assert.deepEqual(new Set(inspected.map((entry) => entry.theme)), new Set(THEMES))
    const capsule = window.webContents
    const badgeColors = await capsule.executeJavaScript(`(() => {
      const element = document.querySelector('#sample-midnight-100 .capsule');
      const colors = [];
      for (const className of ['has-update', 'has-announcement', 'is-outdated']) {
        element.className = 'capsule capsule--capsule capsule--minimal ' + className;
        colors.push(getComputedStyle(element, '::after').backgroundColor);
      }
      return colors;
    })()`)
    assert.equal(new Set(badgeColors).size, 3)
  } finally {
    window.destroy()
    await server.close()
  }
}

verifyMinimalWindows().then(
  () => app.quit(),
  (error) => {
    console.error(error)
    app.exit(1)
  }
)
