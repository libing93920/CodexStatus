/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

export async function waitForMeasuredCapsule(window, vertical) {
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
          lines: range.getClientRects().length,
          clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }
      }
      const capsule = document.querySelector('.capsule')
      const groupsRoot = document.querySelector('.capsule__quota-groups')
      const groups = Array.from(document.querySelectorAll('.capsule__quota-group')).map((group) => ({
        label: group.getAttribute('aria-label'), box: box(group),
        left: getComputedStyle(group).borderLeftWidth,
        top: getComputedStyle(group).borderTopWidth,
        icon: box(group.querySelector('.capsule__quota-icon')),
        weekly: text(group.querySelector('.capsule__quota-weekly')),
        fiveHour: text(group.querySelector('.capsule__quota-five-hour'))
      }))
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
    assert.equal(layout.groups[1].weekly?.text, '100%')
    assertSectionFit(layout)
    assertGroupLayout(layout, vertical)
    if (!vertical)
      assert.ok(bounds.width > bounds.height, 'Capsule should fit measured landscape content')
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
  assert.equal(antigravity.fiveHour, null, 'Antigravity fixture intentionally has no 5h value')
  assert.ok(antigravity.weekly, 'Group without 5h must keep its weekly value')
  if (vertical) {
    assert.notEqual(antigravity.top, '0px', 'Vertical separator must use its horizontal edge')
    assert.ok(codex.box.centerY < antigravity.box.centerY, 'Vertical groups must stack in order')
    for (const group of layout.groups) {
      assertCentered(group, group.icon, 'x', 'icon')
      assertCentered(group, group.weekly.box, 'x', 'weekly value')
      if (group.fiveHour) assertCentered(group, group.fiveHour.box, 'x', '5h value')
    }
  } else {
    assert.notEqual(antigravity.left, '0px', 'Horizontal separator must use its vertical edge')
    for (const group of layout.groups) {
      assertCentered(group, group.icon, 'y', 'icon')
      assertCentered(group, group.weekly.box, 'y', 'weekly value')
      if (group.fiveHour) assertCentered(group, group.fiveHour.box, 'y', '5h value')
    }
  }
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
