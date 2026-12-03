/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const fixtureEntry = fileURLToPath(new URL('./capsule-motion-renderer.jsx', import.meta.url))
export const states = {
  empty: { size: 40, text: '--', tracks: 1 },
  api: { size: 40, text: '--', tracks: 0 },
  weekly: { size: 50, text: '97', tracks: 2 },
  zero: { size: 50, text: '0', tracks: 2 }
}

export function snapshot(kind, agentId = 'codex') {
  const remaining = Number(states[kind].text)
  return {
    agentId,
    available: true,
    isRefreshing: false,
    canRefresh: false,
    authMode: kind === 'api' ? 'api' : 'chatgpt',
    rateLimitSource: 'official',
    generatedAt: new Date().toISOString(),
    sourceHost: 'fixture',
    issues: [],
    filesScanned: 0,
    rateLimits: Number.isFinite(remaining)
      ? [
          {
            id: 'weekly',
            label: '7d',
            windowMinutes: 7 * 24 * 60,
            remainingPercent: remaining,
            usedPercent: 100 - remaining
          }
        ]
      : []
  }
}

export async function buildFixture(directory, mode = 'production') {
  await build({
    entryPoints: { fixture: fixtureEntry },
    outdir: directory,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) }
  })
  const html = join(directory, 'index.html')
  await writeFile(
    html,
    '<meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>'
  )
  const preload = join(directory, 'motion.cjs')
  await writeFile(
    preload,
    [
      "const { contextBridge, ipcRenderer } = require('electron')",
      "contextBridge.exposeInMainWorld('motionWindow', {",
      "  resize: (payload) => ipcRenderer.invoke('motion:resize', payload),",
      "  bounds: () => ipcRenderer.sendSync('motion:bounds')",
      '})'
    ].join('\n')
  )
  return { preload, html }
}

export async function waitFor(web, expression) {
  for (let attempt = 0; attempt < 380; attempt++) {
    if (await web.executeJavaScript('Boolean(' + expression + ')')) return
    await delay(20)
  }
  const last = await web.executeJavaScript(`({
    stage: document.querySelector('.capsule')?.className, viewport: [innerWidth, innerHeight],
    payloads: window.memoryFixture?.capsuleMinimalPayloads, bounds: window.motionWindow.bounds()
  })`)
  throw new Error('Timed out waiting for ' + expression + ' ' + JSON.stringify(last))
}

export const sample = (web, changes, duration = 320) =>
  web.executeJavaScript(
    'window.sampleCapsuleMotion(' + JSON.stringify(changes) + ',' + duration + ')'
  )
