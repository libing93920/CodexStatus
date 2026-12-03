/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

export async function waitForMeasuredCapsule(window, vertical, antigravityMode = 'weekly-only') {
  return waitUntil(async () => {
    const layout = await window.webContents.executeJavaScript(`(() => {
      const box = (element) => {
        if (!element) return null
        const rect = element.getBoundingClientRect()
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          centerX: rect.x + rect.width / 2, centerY: rect.y + rect.height / 2 }
      }
      const text = (element) => {
        if (!element) return null
        const range = document.createRange()
        range.selectNodeContents(element)
        return { text: element.textContent.trim(), box: box(element), range: box(range),
          whiteSpace: getComputedStyle(element).whiteSpace,
          fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
          lines: range.getClientRects().length,
          clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }
      }
      const capsule = document.querySelector('.capsule')
      const groupsRoot = document.querySelector('.capsule__quota-groups')
      const groups = Array.from(document.querySelectorAll('.capsule__quota-group')).map((group) => {
        const icon = group.querySelector('.capsule__quota-icon')
        const gemini = icon?.querySelector('[data-agent-icon="gemini"]')
        const weeklyElement = group.querySelector('.capsule__quota-weekly')
        const fiveHourElement = group.querySelector('.capsule__quota-five-hour')
        const weekly = text(weeklyElement)
        const fiveHour = text(fiveHourElement)
        return {
          label: group.getAttribute('aria-label'), box: box(group),
          left: getComputedStyle(group).borderLeftWidth,
          top: getComputedStyle(group).borderTopWidth,
          icon: box(icon), weekly, fiveHour,
          metricGap: weeklyElement && fiveHourElement
            ? box(fiveHourElement).x - box(weeklyElement).x - box(weeklyElement).width
            : undefined,
          geminiPaint: gemini ? {
            gradientFill: Array.from(gemini.querySelectorAll('rect')).some((rect) =>
              getComputedStyle(rect).fill.startsWith('url(')),
            colors: Array.from(gemini.querySelectorAll('stop'), (stop) =>
              getComputedStyle(stop).stopColor)
          } : undefined
        }
      })
      return { section: box(capsule), sectionSize: { width: capsule?.offsetWidth, height: capsule?.offsetHeight },
        viewport: { width: innerWidth, height: innerHeight },
        vertical: groupsRoot?.classList.contains('is-vertical') === true,
        groupsBox: box(groupsRoot), groups }
    })()`)
    const bounds = window.getBounds()
    assert.equal(layout.vertical, vertical)
    assert.equal(layout.groups.length, 2)
    assert.equal(bounds.width, layout.sectionSize.width)
    assert.equal(bounds.height, layout.sectionSize.height)
    assert.deepEqual(layout.viewport, { width: bounds.width, height: bounds.height })
    assert.equal(layout.groups[0].weekly?.text, '0%')
    assert.equal(layout.groups[0].fiveHour?.text, '100%')
    if (antigravityMode === 'weekly-only') {
      assert.equal(layout.groups[1].weekly?.text, '100%')
      assert.equal(layout.groups[1].fiveHour, null)
    } else {
      assert.equal(layout.groups[1].weekly, null)
      assert.equal(layout.groups[1].fiveHour?.text, '5h 100%')
    }
    assertSectionFit(layout)
    assertGroupLayout(layout, vertical)
    assertGeminiPaint(layout.groups[1])
    if (!vertical) {
      assert.ok(bounds.width > bounds.height, 'Capsule should fit measured landscape content')
      assert.ok(
        layout.sectionSize.height >= 37 && layout.sectionSize.height <= 42,
        `Horizontal capsule should be about 38px tall, got ${layout.sectionSize.height}px`
      )
    } else {
      assert.equal(bounds.width, 50, 'Docked capsule keeps its original width')
      if (antigravityMode === 'weekly-only')
        assert.equal(
          bounds.height,
          110,
          'Two weekly values and one 5h value fit the original height'
        )
    }
    return { ...layout, bounds }
  })
}

export async function waitForBounds(window, expected) {
  return waitUntil(async () => {
    const bounds = window.getBounds()
    assert.equal(bounds.width, expected.width)
    assert.equal(bounds.height, expected.height)
    assert.deepEqual(await readViewport(window), { width: expected.width, height: expected.height })
    return bounds
  })
}

export async function assertPainted(window) {
  await waitUntil(() => window.isVisible())
  const image = await window.webContents.capturePage()
  assert.equal(image.isEmpty(), false, 'Capsule renderer capture is empty')
  const bitmap = image.toBitmap()
  const alphaCount = bitmap.reduce(
    (count, value, index) => count + (index % 4 === 3 && value > 0 ? 1 : 0),
    0
  )
  assert.ok(alphaCount > 100, `Capsule capture has too few painted pixels: ${alphaCount}`)
}

async function readViewport(window) {
  return window.webContents.executeJavaScript('({ width: innerWidth, height: innerHeight })')
}

function assertSectionFit(layout) {
  assertInside(layout.groupsBox, layout.section, 'quota groups', 'container')
  for (const group of layout.groups) {
    assertInside(group.box, layout.section, group.label, 'group')
    assertInside(group.icon, layout.section, group.label, 'icon')
    for (const value of [group.weekly, group.fiveHour].filter(Boolean)) {
      assertInside(value.range, layout.section, group.label, value.text)
      assert.equal(value.whiteSpace, 'nowrap')
      assert.equal(value.lines, 1, `${group.label} ${value.text} must stay on one line`)
      assert.ok(
        value.scrollWidth <= value.clientWidth,
        `${group.label} ${value.text} overflows horizontally`
      )
    }
  }
}

function assertGroupLayout(layout, vertical) {
  const [codex, antigravity] = layout.groups
  assert.ok(codex.fiveHour, 'Codex group should include a 5h value')
  if (vertical) {
    assert.notEqual(antigravity.top, '0px', 'Vertical separator must use its horizontal edge')
    assert.ok(codex.box.centerY < antigravity.box.centerY, 'Vertical groups must stack in order')
  } else {
    assert.notEqual(antigravity.left, '0px', 'Horizontal separator must use its vertical edge')
  }
  const axis = vertical ? 'x' : 'y'
  const iconSize = vertical ? 12 : 16
  for (const group of layout.groups) {
    assertCentered(group, group.icon, axis, 'icon')
    assert.equal(group.icon.width, iconSize)
    assert.equal(group.icon.height, iconSize)
    if (group.weekly) {
      assert.equal(group.weekly.fontSize, 15)
      assertCentered(group, group.weekly.box, axis, 'weekly value')
    }
    if (group.fiveHour) {
      assert.equal(group.fiveHour.fontSize, 12)
      assertCentered(group, group.fiveHour.box, axis, '5h value')
    }
    if (!vertical && group.weekly && group.fiveHour)
      assert.ok(Math.abs(group.metricGap - 6) <= 1, `${group.label} values should be 6px apart`)
  }
}

function assertGeminiPaint(group) {
  assert.equal(
    group.geminiPaint?.gradientFill,
    true,
    'Gemini star should use rendered gradient paint'
  )
  assert.ok(
    new Set(group.geminiPaint.colors).size >= 4,
    'Gemini star should render several distinct colors'
  )
}

function assertCentered(group, element, axis, label) {
  const delta = Math.abs(
    group.box[`center${axis.toUpperCase()}`] - element[`center${axis.toUpperCase()}`]
  )
  const tolerance = axis === 'y' ? 2 : 1
  assert.ok(
    delta <= tolerance,
    `${group.label} ${label} ${axis}-center delta=${delta}; group=${JSON.stringify(group.box)} element=${JSON.stringify(element)}`
  )
}

function assertInside(element, section, group, label) {
  assert.ok(
    element.x >= section.x - 1 &&
      element.y >= section.y - 1 &&
      element.x + element.width <= section.x + section.width + 1 &&
      element.y + element.height <= section.y + section.height + 1,
    `${group} ${label} exceeds capsule section: ${JSON.stringify(element)} / ${JSON.stringify(section)}`
  )
}

async function waitUntil(read, attempts = 120) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const value = await read()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(50)
  }
  throw lastError ?? new Error('Timed out waiting for capsule layout')
}
