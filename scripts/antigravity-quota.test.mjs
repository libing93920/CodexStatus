import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  hasScriptChanged,
  parseLsAddress,
  pollOnce,
  readScriptFingerprint,
  requestLocalRpc,
  resolveOutputPath,
  writeQuotaFileAtomic
} from '../resources/antigravity-sidecar/sidecars/quota-bridge/bridge.mjs'
import {
  collectAntigravityUsageSnapshot,
  decodeQuotaBuffer,
  expireAntigravityQuotaSnapshot,
  getAntigravityGeminiQuota,
  getNextAntigravityQuotaExpiry,
  parseAntigravityQuotaPayload,
  resolveAntigravityQuotaFilePath
} from '../src/main/services/antigravity-quota.ts'
import {
  ensureAntigravitySidecarInstalled,
  getAntigravitySidecarStatus,
  installAntigravitySidecar,
  resolveBundledSidecarSourceDir
} from '../src/main/services/antigravity-sidecar.ts'

const SCRATCH_DIRECTORY = process.env.PI_SCRATCH_DIR
assert.ok(SCRATCH_DIRECTORY, '请通过 scripts/run-with-test-scratch.mjs 运行测试')

test('共享类型与设置归一化支持第四种 Agent: antigravity', async () => {
  const capsuleSource = await fs.readFile(path.resolve('src/shared/capsule.ts'), 'utf8')
  assert.match(capsuleSource, /export type AgentId = .*'antigravity'/)
  assert.match(capsuleSource, /export type AuthMode = .*'antigravity'/)
  assert.match(capsuleSource, /value === 'antigravity'/)
})

test('Sidecar bridge.mjs 解析地址、回退 GetUserStatus 并原子写入 quota.json', async () => {
  assert.deepEqual(parseLsAddress('127.0.0.1:5387'), {
    hostname: '127.0.0.1',
    port: 5387,
    protocols: ['http', 'https']
  })
  assert.deepEqual(parseLsAddress('https://localhost:49884'), {
    hostname: 'localhost',
    port: 49884,
    protocols: ['https']
  })

  const dir = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-bridge-'))
  const outputPath = path.join(dir, 'quota.json')
  const now = new Date('2026-11-29T10:00:00.000Z')

  const result = await pollOnce({
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-from-host'
    },
    outputPath,
    now: () => now,
    requestRpc: async ({ method, csrfToken }) => {
      assert.equal(csrfToken, 'csrf-from-host')
      if (method === 'RetrieveUserQuotaSummary') {
        return { status: 404 }
      }
      return {
        status: 200,
        body: {
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [
                {
                  label: 'Gemini 3 Pro',
                  quotaInfo: {
                    remainingFraction: 0.72,
                    resetTime: '2026-11-29T14:00:00.000Z'
                  }
                },
                {
                  label: 'Claude Sonnet',
                  quotaInfo: {
                    remainingFraction: 0.18,
                    resetTime: '2026-11-29T13:00:00.000Z'
                  }
                }
              ]
            }
          }
        }
      }
    }
  })

  assert.equal(result.ok, true)
  assert.equal(result.method, 'GetUserStatus')
  const envelope = JSON.parse(await fs.readFile(outputPath, 'utf8'))
  assert.equal(envelope.pollIntervalMs, 30_000)
  assert.deepEqual(envelope.summaryDiag, { status: 404, topKeys: [], includeMetadata: false })
  assert.deepEqual(
    envelope.payload.clientModelConfigs.map(({ label }) => label),
    ['Gemini 3 Pro', 'Claude Sonnet']
  )

  // 端到端验证：CodexStatus 直接消费 Sidecar 写出的 quota.json
  const snapshot = await collectAntigravityUsageSnapshot({
    filePath: outputPath,
    now: () => new Date('2026-11-29T10:01:00.000Z')
  })
  assert.equal(snapshot.available, true)
  assert.equal(snapshot.agentId, 'antigravity')
  assert.equal(snapshot.authMode, 'antigravity')
  assert.equal(snapshot.rateLimits.length, 1)
  assert.equal(snapshot.rateLimits[0].label, 'Gemini')
  assert.equal(snapshot.rateLimits[0].windowMinutes, undefined)
  assert.equal(snapshot.rateLimits[0].remainingPercent, 72)
  assert.equal(snapshot.rateLimits[0].resetsAt, '2026-11-29T14:00:00.000Z')
  assert.equal(
    getAntigravityGeminiQuota(snapshot, Date.parse('2026-11-29T10:01:00.000Z')),
    undefined
  )
})

test('Sidecar 统一校验回环地址并规范化 IPv6', async (t) => {
  assert.deepEqual(parseLsAddress('[0:0:0:0:0:0:0:1]:5387'), {
    hostname: '::1',
    port: 5387,
    protocols: ['http', 'https']
  })
  assert.equal(parseLsAddress('::1').hostname, '::1')
  assert.equal(parseLsAddress('127.200.1.2:5387').hostname, '127.200.1.2')
  assert.equal(parseLsAddress('https://example.invalid:5387'), null)
  assert.equal(parseLsAddress('[::ffff:127.0.0.1]:5387'), null)
  assert.equal(parseLsAddress('https://['), null)

  const requestRpc = t.mock.fn()
  const result = await pollOnce({
    env: {
      ANTIGRAVITY_LS_ADDRESS: 'https://example.invalid:5387',
      ANTIGRAVITY_CSRF_TOKEN: 'synthetic-placeholder'
    },
    requestRpc
  })
  assert.deepEqual(result, { ok: false, reason: 'invalid-or-non-loopback-ls-address' })
  assert.equal(requestRpc.mock.callCount(), 0)

  const transport = t.mock.method(http, 'request', (_options, respond) => {
    const request = new EventEmitter()
    request.write = () => {}
    request.end = () => {
      const response = new EventEmitter()
      response.statusCode = 200
      respond(response)
      response.emit('end')
    }
    return request
  })
  const request = {
    protocol: 'http',
    port: 5387,
    method: 'GetUserStatus',
    csrfToken: 'synthetic-placeholder'
  }
  await assert.rejects(
    requestLocalRpc({ ...request, hostname: '192.0.2.1' }),
    /requires a loopback/
  )
  assert.equal(transport.mock.callCount(), 0)
  await requestLocalRpc({ ...request, hostname: '[0:0:0:0:0:0:0:1]' })
  await requestLocalRpc({ ...request, hostname: 'LOCALHOST' })
  assert.deepEqual(
    transport.mock.calls.map((call) => {
      const { hostname, agent } = call.arguments[0]
      return [hostname, agent]
    }),
    [
      ['::1', false],
      ['localhost', false]
    ]
  )
  const explicit = transport.mock.calls[0].arguments[0]
  const localhost = transport.mock.calls[1].arguments[0]
  assert.equal(explicit.lookup, undefined)
  assert.equal(localhost.autoSelectFamily, true)
  localhost.lookup('localhost', { all: true }, (error, addresses) => {
    assert.ifError(error)
    assert.deepEqual(addresses, [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 }
    ])
  })
  localhost.lookup('localhost', { family: 6 }, (error, address, family) => {
    assert.ifError(error)
    assert.deepEqual([address, family], ['::1', 6])
  })
})

test('无协议地址在 HTTP 没有额度时试 HTTPS，显式 HTTP 只使用 HTTP', async (t) => {
  const body = { buckets: [{ remainingPercent: 30 }] }
  const requestRpc = t.mock.fn(async ({ protocol, method }) => {
    if (protocol === 'http') return { status: 400 }
    if (method === 'RetrieveUserQuotaSummary') return { status: 404 }
    return { status: 200, body }
  })
  const writeQuotaFile = t.mock.fn(async () => {})
  const options = { requestRpc, writeQuotaFile, outputPath: 'synthetic' }

  const fallback = await pollOnce({
    ...options,
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' }
  })
  assert.equal(fallback.method, 'GetUserStatus')
  assert.deepEqual(
    requestRpc.mock.calls.map((call) => {
      const { protocol, method, includeMetadata } = call.arguments[0]
      return [protocol, method, includeMetadata]
    }),
    [
      ['http', 'RetrieveUserQuotaSummary', false],
      ['http', 'RetrieveUserQuotaSummary', true],
      ['http', 'GetUserStatus', true],
      ['https', 'RetrieveUserQuotaSummary', false],
      ['https', 'GetUserStatus', true]
    ]
  )
  assert.equal(writeQuotaFile.mock.callCount(), 1)

  requestRpc.mock.resetCalls()
  const explicit = await pollOnce({
    ...options,
    env: { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:5387' }
  })
  assert.deepEqual(explicit, { ok: false, reason: 'http-400' })
  assert.deepEqual(
    requestRpc.mock.calls.map((call) => call.arguments[0].protocol),
    ['http', 'http', 'http']
  )
})

test('Sidecar 单独返回落盘失败并停止请求，信封记录实际轮询间隔', async (t) => {
  const body = { buckets: [{ remainingPercent: 30 }] }
  const requestRpc = t.mock.fn(async () => ({ status: 200, body }))
  const writeQuotaFile = t.mock.fn(async () => {
    throw new Error('EACCES synthetic')
  })
  const result = await pollOnce({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' },
    outputPath: 'synthetic',
    requestRpc,
    writeQuotaFile,
    pollIntervalMs: 2_147_483_648
  })
  assert.deepEqual(result, { ok: false, reason: 'write-quota-file-failed: EACCES synthetic' })
  assert.equal(requestRpc.mock.callCount(), 1)
  assert.equal(writeQuotaFile.mock.callCount(), 1)
  assert.equal(writeQuotaFile.mock.calls[0].arguments[1].pollIntervalMs, 2_147_483_647)
})

test('Sidecar 仅落盘三种额度格式所需的字段，并保留额度解析语义', async () => {
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-quota-projection-'))
  const outputPath = path.join(directory, 'quota.json')
  const now = new Date('2026-11-29T10:00:00Z')
  const timing = { now, observedAt: now }
  const privateField = 'synthetic-private-data'
  const fixtures = [
    {
      response: {
        modelGroups: [
          {
            displayName: 'Gemini models',
            privateField,
            windows: [
              {
                id: 'short',
                window_minutes: '300',
                remaining_fraction: '0.42',
                reset_time: {
                  seconds: String(Date.parse('2026-11-29T13:00:00Z') / 1000),
                  nanos: 123_000_000,
                  privateField
                },
                privateField
              }
            ]
          }
        ]
      }
    },
    {
      user_status: {
        privateField,
        cascade_model_config_data: {
          client_model_configs: [
            {
              modelOrAlias: { model: 'Gemini 3 Pro', privateField },
              quota_info: { period: '7d', remainingPercent: 80, resets_in_seconds: 360_000 },
              privateField
            }
          ]
        }
      }
    },
    {
      quotaBuckets: [
        { modelFamily: 'Gemini', limitWindowSeconds: 86_400, used_percent: 30, privateField }
      ]
    }
  ]
  for (const fixture of fixtures) {
    const body = { ...fixture, privateField }
    const result = await pollOnce({
      env: { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:5387' },
      outputPath,
      now: () => now,
      pollIntervalMs: 45_000,
      requestRpc: async () => ({ status: 200, body })
    })
    assert.equal(result.ok, true)
    const contents = await fs.readFile(outputPath, 'utf8')
    assert.doesNotMatch(contents, /privateField|synthetic-private-data/)
    const envelope = JSON.parse(contents)
    assert.equal(envelope.source, 'antigravity-sidecar')
    assert.equal(envelope.pollIntervalMs, 45_000)
    assert.equal(envelope.fetchedAt, now.toISOString())
    const expected = parseAntigravityQuotaPayload(body, timing)
    assert.ok(expected?.rateLimits.length)
    assert.deepEqual(parseAntigravityQuotaPayload(envelope.payload, timing), expected)
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(outputPath)).mode & 0o777, 0o600)
    }
  }
})

test('Sidecar 保留无模型组额度的精确 Gemini 周期 ID', async () => {
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-period-ids-'))
  const outputPath = path.join(directory, 'quota.json')
  const now = new Date('2026-11-29T10:00:00.000Z')
  const buckets = [
    { id: 'gemini-5h', remainingFraction: 0.6 },
    { id: 'gemini-weekly', remainingFraction: 0.4 },
    { id: 'gemini-5h', modelFamily: 'Claude Sonnet', remainingFraction: 0 },
    { id: 'gemini-weekly', group: 'Gemini: Claude', remainingFraction: 0 },
    { id: 'gemini-5h', windowType: '3p-5h', remainingFraction: 0 },
    { id: 'gemini-5h-preview', remainingFraction: 0 },
    { id: '5h', remainingFraction: 0 },
    { id: '7d', remainingFraction: 0 }
  ]
  const result = await pollOnce({
    env: { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:5387' },
    outputPath,
    now: () => now,
    requestRpc: async () => ({ status: 200, body: { buckets } })
  })
  assert.equal(result.ok, true)

  const snapshot = await collectAntigravityUsageSnapshot({ filePath: outputPath, now: () => now })
  assert.equal(snapshot.available, true)
  assert.deepEqual(
    snapshot.rateLimits.map(({ label, windowMinutes, remainingPercent }) => [
      label,
      windowMinutes,
      remainingPercent
    ]),
    [
      ['5h', 300, 60],
      ['7d', 10080, 40]
    ]
  )
})

test('原子替换失败会清理本轮临时文件，并保留旧文件、其他临时文件及原始错误', async (t) => {
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-quota-rename-'))
  const outputPath = path.join(directory, 'quota.json')
  const otherTemporaryFile = path.join(directory, 'quota.json.tmp.other')
  await fs.writeFile(outputPath, 'old-quota', 'utf8')
  await fs.writeFile(otherTemporaryFile, 'other-write', 'utf8')

  const failure = new Error('synthetic rename failure')
  const rename = t.mock.method(fs, 'rename', async (temporaryFile, destination) => {
    assert.equal(destination, outputPath)
    assert.notEqual(temporaryFile, otherTemporaryFile)
    assert.match(await fs.readFile(temporaryFile, 'utf8'), /remainingPercent/)
    throw failure
  })
  await assert.rejects(
    writeQuotaFileAtomic(outputPath, { buckets: [{ remainingPercent: 25 }] }),
    (error) => error === failure
  )
  assert.equal(rename.mock.callCount(), 1)
  assert.deepEqual((await fs.readdir(directory)).sort(), ['quota.json', 'quota.json.tmp.other'])
  assert.equal(await fs.readFile(outputPath, 'utf8'), 'old-quota')
  assert.equal(await fs.readFile(otherTemporaryFile, 'utf8'), 'other-write')
})

test('Sidecar 遇到空额度响应时保留旧文件，并尝试备用接口', async () => {
  const dir = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-empty-summary-'))
  const outputPath = path.join(dir, 'quota.json')
  const previous = JSON.stringify({ buckets: [{ remainingFraction: 0.5 }] })
  await fs.writeFile(outputPath, previous, 'utf8')

  let fallbackQuota = {}
  const options = {
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' },
    outputPath,
    requestRpc: async ({ method }) =>
      method === 'RetrieveUserQuotaSummary'
        ? { status: 200, body: { response: { groups: [{ buckets: [] }] } } }
        : {
            status: 200,
            body: { clientModelConfigs: [{ label: 'Gemini', quotaInfo: fallbackQuota }] }
          }
  }
  assert.deepEqual(await pollOnce(options), { ok: false, reason: 'no-quota-content' })
  assert.equal(await fs.readFile(outputPath, 'utf8'), previous)

  fallbackQuota = { remaining_fraction: '0' }
  assert.equal((await pollOnce(options)).method, 'GetUserStatus')
  const snapshot = await collectAntigravityUsageSnapshot({ filePath: outputPath })
  assert.equal(snapshot.rateLimits[0].remainingPercent, 0)
})

test('收到不完整的 RPC 响应时结束请求', { timeout: 2_000 }, async (t) => {
  t.mock.method(http, 'request', (_options, respond) => {
    const request = new EventEmitter()
    request.write = () => {}
    request.end = () => {
      const response = new EventEmitter()
      response.complete = false
      respond(response)
      response.emit('close')
    }
    return request
  })

  await assert.rejects(
    requestLocalRpc({
      protocol: 'http',
      hostname: '127.0.0.1',
      port: 5387,
      method: 'GetUserStatus'
    }),
    /response closed before completion/
  )
})

test('Sidecar 安装器检测并复制内置插件到目标插件目录', async () => {
  const dir = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-plugin-'))
  const installDir = path.join(dir, 'codex-status-quota-bridge')
  const quotaFilePath = path.join(dir, 'quota.json')

  const before = await getAntigravitySidecarStatus({ installDir, quotaFilePath })
  assert.equal(before.installed, false)

  const installed = await installAntigravitySidecar({ installDir, quotaFilePath })
  assert.equal(installed.installed, true)
  assert.equal(installed.error, undefined)

  const after = await getAntigravitySidecarStatus({ installDir, quotaFilePath })
  assert.equal(after.installed, true)

  // 修改已安装文件后，ensureAntigravitySidecarInstalled 自动静默更新回最新版
  await fs.writeFile(
    path.join(installDir, 'sidecars', 'quota-bridge', 'bridge.mjs'),
    '// outdated\n',
    'utf8'
  )
  const synced = await ensureAntigravitySidecarInstalled({ installDir, quotaFilePath })
  assert.equal(synced.installed, true)
  const updatedBridge = await fs.readFile(
    path.join(installDir, 'sidecars', 'quota-bridge', 'bridge.mjs'),
    'utf8'
  )
  const bundledBridge = await fs.readFile(
    new URL('../resources/antigravity-sidecar/sidecars/quota-bridge/bridge.mjs', import.meta.url),
    'utf8'
  )
  assert.equal(updatedBridge, bundledBridge)
})

test('正式包缺少插件时不回退到仓库资源', async () => {
  const resourcesPath = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-packaged-resources-'))
  const installDir = path.join(resourcesPath, 'installed')
  const options = { resourcesPath, installDir }

  assert.ok(await resolveBundledSidecarSourceDir())
  const automaticStatus = await ensureAntigravitySidecarInstalled(options)
  assert.equal(automaticStatus.installed, false)
  assert.match(automaticStatus.error, /未找到内置/)
  const missing = await installAntigravitySidecar(options)
  assert.equal(missing.installed, false)
  assert.match(missing.error, /未找到内置/)
  await assert.rejects(fs.stat(installDir), { code: 'ENOENT' })

  const sourceDir = path.join(resourcesPath, 'antigravity-sidecar')
  await fs.cp(await resolveBundledSidecarSourceDir(), sourceDir, { recursive: true })
  assert.equal(await resolveBundledSidecarSourceDir(resourcesPath), sourceDir)
  assert.equal((await ensureAntigravitySidecarInstalled(options)).installed, true)
})

test('Sidecar 安装状态独立报告当前 PATH 是否有 Node.js', async (t) => {
  const previousPath = process.env.PATH
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  })
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-node-path-'))
  process.env.PATH = directory
  const options = { installDir: path.join(directory, 'uninstalled') }
  assert.equal((await getAntigravitySidecarStatus(options)).nodeOnPath, false)

  const executable = process.platform === 'win32' ? 'node.exe' : 'node'
  await fs.writeFile(path.join(directory, executable), '', { mode: 0o755 })
  const status = await getAntigravitySidecarStatus(options)
  assert.equal(status.installed, false)
  assert.equal(status.nodeOnPath, true)
})

test('Sidecar 的分组额度保留三方数据，应用只显示 Gemini 5h、7d 并合并同周期额度', async () => {
  const dir = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-summary-'))
  const outputPath = path.join(dir, 'quota.json')
  const now = new Date('2026-11-29T10:00:00.000Z')

  const result = await pollOnce({
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-token'
    },
    outputPath,
    now: () => now,
    requestRpc: async ({ method }) => {
      assert.equal(method, 'RetrieveUserQuotaSummary')
      return {
        status: 200,
        body: {
          response: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  {
                    window: '5h',
                    remainingFraction: 0.6,
                    resetTime: '2026-11-29T12:12:00.000Z'
                  },
                  {
                    window: 'weekly',
                    remainingFraction: 0.45,
                    resetTime: '2026-12-05T00:00:00.000Z'
                  }
                ]
              },
              {
                displayName: 'Claude and GPT models',
                buckets: [
                  {
                    window: '3p-5h',
                    remainingFraction: 0,
                    resetTime: '2026-11-29T15:00:00.000Z'
                  },
                  {
                    window: '3p-weekly',
                    remainingFraction: 0.85,
                    resetTime: '2026-11-29T09:59:00.000Z'
                  }
                ]
              }
            ]
          }
        }
      }
    }
  })

  assert.equal(result.ok, true)
  assert.equal(result.method, 'RetrieveUserQuotaSummary')
  const envelope = JSON.parse(await fs.readFile(outputPath, 'utf8'))
  assert.deepEqual(envelope.summaryDiag, {
    status: 200,
    topKeys: ['response'],
    includeMetadata: false
  })
  assert.equal(envelope.payload.groups[1].buckets[0].remainingFraction, 0)

  const snapshot = await collectAntigravityUsageSnapshot({
    filePath: outputPath,
    now: () => new Date('2026-11-29T10:01:00.000Z')
  })
  assert.equal(snapshot.available, true)
  assert.equal(snapshot.officialIssue, undefined)
  assert.deepEqual(
    snapshot.rateLimits.map((w) => [w.label, w.windowMinutes, w.remainingPercent]),
    [
      ['5h', 300, 60],
      ['7d', 10080, 45]
    ]
  )

  const deduped = parseAntigravityQuotaPayload(
    {
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: 'Unknown Alias',
              quotaInfo: { period: '5h', remainingFraction: 0.1 }
            },
            {
              label: 'Gemini 3 Pro',
              quotaInfo: { period: '5h', remainingFraction: 0.8 }
            },
            {
              label: 'Gemini 4 Neon',
              quotaInfo: { period: '5h', remainingFraction: 0.6 }
            }
          ]
        }
      }
    },
    { now, observedAt: now }
  )
  assert.ok(deduped)
  assert.equal(deduped.rateLimits.length, 1)
  assert.equal(deduped.rateLimits[0].remainingPercent, 60)
})

test('resolveAntigravityQuotaFilePath 与 decodeQuotaBuffer 边界兼容', (t) => {
  const prev = process.env.ANTIGRAVITY_QUOTA_FILE
  t.after(() => {
    if (prev === undefined) delete process.env.ANTIGRAVITY_QUOTA_FILE
    else process.env.ANTIGRAVITY_QUOTA_FILE = prev
  })
  const custom = path.join(SCRATCH_DIRECTORY, 'custom-ag-quota.json')
  process.env.ANTIGRAVITY_QUOTA_FILE = custom
  assert.equal(resolveAntigravityQuotaFilePath(), path.resolve(custom))
  assert.equal(resolveOutputPath(), path.resolve(custom))

  const relative = path.join('fixture-antigravity', 'quota.json')
  process.env.ANTIGRAVITY_QUOTA_FILE = relative
  const expected = path.join(os.homedir(), relative)
  assert.equal(resolveAntigravityQuotaFilePath(), expected)
  assert.equal(resolveOutputPath(), expected)

  const sample = '{"ok":true}'
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sample, 'utf8')])
  const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample, 'utf16le')])
  assert.equal(decodeQuotaBuffer(utf8Bom), sample)
  assert.equal(decodeQuotaBuffer(utf16Le), sample)
})

test('parseAntigravityQuotaPayload 支持 groups[].buckets[] 与跨重置时间过期隐藏', () => {
  const exportedAt = new Date('2026-11-29T10:00:00.000Z')
  const now = new Date('2026-11-29T11:30:00.000Z')
  const parsed = parseAntigravityQuotaPayload(
    {
      groups: [
        {
          id: 'gemini',
          label: 'Gemini',
          buckets: [
            {
              id: 'gemini-5h',
              window: '5h',
              remaining_fraction: 0.25,
              reset_time: '2026-11-29T11:00:00.000Z'
            },
            {
              id: 'gemini-weekly',
              window: 'weekly',
              remaining_fraction: 0.6,
              reset_time: '2026-12-05T10:00:00.000Z'
            }
          ]
        }
      ]
    },
    { now, observedAt: exportedAt }
  )

  assert.ok(parsed)
  assert.equal(parsed.hasExpired, true)
  assert.equal(parsed.allExpired, false)
  assert.equal(parsed.rateLimits[0].remainingPercent, undefined)
  assert.equal(parsed.rateLimits[1].remainingPercent, 60)
})

test('无重置时间的额度会因同步超时失效，较长轮询间隔受尊重', async () => {
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-freshness-'))
  const filePath = path.join(directory, 'quota.json')
  const fetchedAt = '2026-11-29T10:00:00.000Z'
  const payload = { buckets: [{ modelFamily: 'Gemini', remainingFraction: 0.42 }] }
  await fs.writeFile(filePath, JSON.stringify({ fetchedAt, payload }), 'utf8')
  const stale = await collectAntigravityUsageSnapshot({
    filePath,
    now: () => new Date('2026-11-29T10:02:00.000Z')
  })
  assert.equal(stale.available, false)
  assert.equal(stale.rateLimits[0].remainingPercent, undefined)
  assert.match(stale.officialIssue, /同步超时/)

  await fs.writeFile(
    filePath,
    JSON.stringify({ fetchedAt, payload, pollIntervalMs: 180_000 }),
    'utf8'
  )
  const fresh = await collectAntigravityUsageSnapshot({
    filePath,
    now: () => new Date('2026-11-29T10:05:00.000Z')
  })
  assert.equal(fresh.available, true)
  assert.equal(fresh.rateLimits[0].remainingPercent, 42)
})

test('越界全量时间和相对时间不影响其余额度解析', () => {
  const now = new Date('2026-11-29T10:00:00.000Z')
  const parsed = parseAntigravityQuotaPayload(
    {
      buckets: [
        { modelFamily: 'Gemini', window: '5h', remainingFraction: 0.4, resetTime: 9e15 },
        { modelFamily: 'Gemini', window: 'weekly', remainingFraction: 0.5, resetsInSeconds: 9e20 }
      ]
    },
    { now, observedAt: now }
  )
  assert.deepEqual(
    parsed?.rateLimits.map((window) => [window.remainingPercent, window.resetsAt]),
    [
      [40, undefined],
      [50, undefined]
    ]
  )
  const withRelativeReset = parseAntigravityQuotaPayload(
    {
      buckets: [
        { modelFamily: 'Gemini', remainingFraction: 0.4, resetTime: 9e15, resetsInSeconds: 60 }
      ]
    },
    { now, observedAt: now }
  )
  assert.equal(withRelativeReset?.rateLimits[0].resetsAt, '2026-11-29T10:01:00.000Z')
})

test('只有三方额度时成功同步空列表，无可解析窗口仍报告错误', async () => {
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-missing-gemini-'))
  const filePath = path.join(directory, 'quota.json')
  const now = new Date('2026-11-29T10:00:00.000Z')
  const thirdParty = { modelFamily: 'Claude Sonnet', window: '5h', remainingFraction: 0 }
  for (const [buckets, source, issue] of [
    [[thirdParty], 'local', undefined],
    [[{ window: '5h' }], 'none', /未找到可解析的额度窗口/]
  ]) {
    await fs.writeFile(filePath, JSON.stringify({ fetchedAt: now, payload: { buckets } }), 'utf8')
    const snapshot = await collectAntigravityUsageSnapshot({ filePath, now: () => now })
    assert.equal(snapshot.available, false)
    assert.equal(snapshot.rateLimitSource, source)
    assert.deepEqual(snapshot.rateLimits, [])
    if (issue) {
      assert.match(snapshot.officialIssue, issue)
    } else {
      assert.equal(snapshot.officialIssue, undefined)
      assert.deepEqual(snapshot.issues, [])
      const deadline = snapshot.antigravityFreshUntilMs
      assert.equal(deadline, now.getTime() + 120_000)
      assert.equal(getNextAntigravityQuotaExpiry(snapshot), deadline)
      assert.equal(expireAntigravityQuotaSnapshot(snapshot, deadline - 1), snapshot)

      const expired = expireAntigravityQuotaSnapshot(snapshot, deadline)
      assert.equal(expired.available, false)
      assert.deepEqual(expired.rateLimits, [])
      assert.match(expired.officialIssue, /同步超时/)
      assert.equal(getNextAntigravityQuotaExpiry(expired), undefined)
    }
  }
  assert.equal(parseAntigravityQuotaPayload({ buckets: [{ window: '5h' }] }, { now }), undefined)
})

test('Gemini 耗尽显示 0%，所有窗口重置后仍能检测到 Sidecar 同步超时', async () => {
  const directory = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-expired-gemini-'))
  const filePath = path.join(directory, 'quota.json')
  const now = new Date('2026-11-29T10:00:00.000Z')
  const gemini = { modelFamily: 'Gemini', window: '5h', remainingFraction: 0 }
  const thirdParty = { modelFamily: 'Claude Sonnet', window: '5h', remainingFraction: 0.9 }
  for (const [resetTime, available] of [
    ['2026-11-29T10:01:00.000Z', true],
    ['2026-11-29T09:59:00.000Z', false]
  ]) {
    const payload = { buckets: [{ ...gemini, resetTime }, thirdParty] }
    const parsed = parseAntigravityQuotaPayload(payload, { now })
    assert.equal(parsed.allExpired, !available)
    assert.equal(parsed.expiredCount, Number(!available))

    await fs.writeFile(filePath, JSON.stringify({ fetchedAt: now, payload }), 'utf8')
    const snapshot = await collectAntigravityUsageSnapshot({ filePath, now: () => now })
    assert.equal(snapshot.available, available)
    assert.deepEqual(
      snapshot.rateLimits.map(({ label, remainingPercent }) => [label, remainingPercent]),
      [['5h', available ? 0 : undefined]]
    )
    if (available) assert.equal(snapshot.officialIssue, undefined)

    const afterReset = expireAntigravityQuotaSnapshot(snapshot, now.getTime() + 60_000)
    assert.equal(afterReset.available, false)
    assert.match(afterReset.officialIssue, /额度快照已过重置时间/)
    const deadline = now.getTime() + 120_000
    assert.equal(getNextAntigravityQuotaExpiry(afterReset), deadline)
    const afterTimeout = expireAntigravityQuotaSnapshot(afterReset, deadline)
    assert.match(afterTimeout.officialIssue, /同步超时/)
    assert.equal(getNextAntigravityQuotaExpiry(afterTimeout), undefined)

    const reread = await collectAntigravityUsageSnapshot({
      filePath,
      now: () => new Date(deadline)
    })
    assert.equal(reread.officialIssue, afterTimeout.officialIssue)
  }
})

test('团队额度仅提取有明确周期的 Gemini，按原始重置与同步截止时间失效', () => {
  const now = new Date('2026-11-29T10:00:00.000Z')
  const resetAtMs = now.getTime() + 60_000
  const freshUntilMs = now.getTime() + 120_000
  const gemini = {
    displayName: 'Gemini Models',
    buckets: [
      { window: '5h', remainingFraction: 0, resetTime: new Date(resetAtMs).toISOString() },
      { window: 'weekly', remainingFraction: 0.2 },
      { window: '1d', remainingFraction: 0.5, windowMinutes: 1440 },
      { remainingFraction: 0.4, resetTime: new Date(resetAtMs).toISOString() }
    ]
  }
  const thirdParty = {
    displayName: 'Claude and GPT models',
    buckets: [{ window: 'weekly', remainingFraction: 0.95 }]
  }
  const [geminiOnly, both, thirdPartyOnly] = [[gemini], [gemini, thirdParty], [thirdParty]].map(
    (groups) => ({
      agentId: 'antigravity',
      authMode: 'antigravity',
      antigravityFreshUntilMs: freshUntilMs,
      rateLimits: parseAntigravityQuotaPayload({ groups }, { now }).rateLimits
    })
  )
  const expected = {
    '5h': { remainingPercent: 0, validUntilMs: resetAtMs },
    '7d': { remainingPercent: 20, validUntilMs: freshUntilMs }
  }
  assert.equal(geminiOnly.rateLimits[0].label, '5h')
  assert.deepEqual(getAntigravityGeminiQuota(geminiOnly, now.getTime()), expected)
  assert.deepEqual(getAntigravityGeminiQuota(both, now.getTime()), expected)
  assert.deepEqual(getAntigravityGeminiQuota(both, resetAtMs), { '7d': expected['7d'] })
  assert.equal(getAntigravityGeminiQuota(both, freshUntilMs), undefined)
  assert.equal(getAntigravityGeminiQuota(thirdPartyOnly, now.getTime()), undefined)
  const modelStatus = parseAntigravityQuotaPayload(
    { clientModelConfigs: [{ label: 'Gemini', quotaInfo: { remainingFraction: 0.9 } }] },
    { now }
  )
  assert.equal(
    getAntigravityGeminiQuota({ ...both, rateLimits: modelStatus.rateLimits }, now.getTime()),
    undefined
  )
  for (const source of [
    {
      clientModelConfigs: [
        { label: 'Gemini 3 Pro', quotaInfo: { period: '7d', remainingFraction: 0.2 } }
      ]
    },
    { quotaBuckets: [{ modelFamily: 'Gemini', period: '7d', remainingFraction: 0.2 }] }
  ]) {
    const { rateLimits } = parseAntigravityQuotaPayload(source, { now })
    assert.deepEqual(getAntigravityGeminiQuota({ ...both, rateLimits }, now.getTime()), {
      '7d': expected['7d']
    })
  }
})

test('只展示已确认的 Gemini 组，排除名称相似的混合组和三方组', () => {
  const now = new Date('2026-11-29T10:00:00.000Z')
  const gemini = {
    displayName: 'Gemini Models',
    buckets: [{ window: 'weekly', remainingFraction: 0.4 }]
  }

  for (const displayName of [
    'Claude and GPT models',
    'Non-Gemini models (Claude/GPT)',
    'Gemini: Claude',
    'Gemini / Claude / GPT models',
    'Gemini 3 Pro and other models'
  ]) {
    const mixed = { displayName, buckets: [{ id: 'gemini-weekly', remainingFraction: 0 }] }
    const isolated = parseAntigravityQuotaPayload({ groups: [mixed] }, { now })
    assert.deepEqual(
      isolated,
      { rateLimits: [], expiredCount: 0, hasExpired: false, allExpired: false },
      displayName
    )
    const combined = parseAntigravityQuotaPayload({ groups: [mixed, gemini] }, { now })
    assert.deepEqual(
      combined.rateLimits.map(({ label, remainingPercent }) => [label, remainingPercent]),
      [['7d', 40]],
      displayName
    )
  }
})

test('三方周期标识优先于 Gemini 父组，并与数值和文本周期字段并存', () => {
  const now = new Date('2026-11-29T10:00:00.000Z')
  const gemini = [
    { window: '5h', remainingFraction: 0.5 },
    { window: 'weekly', remainingFraction: 0.4 }
  ]
  const thirdParty = [
    { id: 'gemini-5h', window: '3p-5h', remainingFraction: 0 },
    { window: '3p-weekly', remainingFraction: 0.1 },
    { window: '3p-7d', remainingFraction: 0.05 },
    { window: '5h', windowType: '3p-5h', remainingFraction: 0.2 },
    { window: 'weekly', id: '3p-weekly', remainingFraction: 0.1 },
    { windowMinutes: 300, displayName: '3p-5h', remainingFraction: 0.2 },
    { windowMinutes: 10080, display_name: '3p-weekly', remainingFraction: 0.1 },
    { windowSeconds: 604800, period: '3p-weekly', remainingFraction: 0.1 }
  ]
  const [thirdPartyOnly, mixed] = [thirdParty, [...thirdParty, ...gemini]].map((buckets) =>
    parseAntigravityQuotaPayload({ groups: [{ label: 'Gemini Models', buckets }] }, { now })
  )
  assert.deepEqual(thirdPartyOnly.rateLimits, [])
  assert.deepEqual(
    mixed.rateLimits.map(({ label, remainingPercent }) => [label, remainingPercent]),
    [
      ['5h', 50],
      ['7d', 40]
    ]
  )
})

test('其他周期的文本不会因包含 5h 或周额度别名而入榜', () => {
  const now = new Date('2026-11-29T10:00:00.000Z')
  const freshUntilMs = now.getTime() + 120_000
  const gemini = [
    { id: 'gemini-5h', remainingFraction: 0.5 },
    { id: 'gemini-weekly', remainingFraction: 0.4 }
  ]

  for (const window of ['15h', '17d', 'biweekly']) {
    const otherWindow = { window, remainingFraction: 0.1 }
    const [unknown, combined] = [[otherWindow], [otherWindow, ...gemini]].map((buckets) => ({
      agentId: 'antigravity',
      authMode: 'antigravity',
      antigravityFreshUntilMs: freshUntilMs,
      rateLimits: parseAntigravityQuotaPayload(
        { groups: [{ label: 'Gemini Models', buckets }] },
        { now }
      ).rateLimits
    }))
    assert.equal(unknown.rateLimits[0].windowMinutes, undefined, window)
    assert.equal(getAntigravityGeminiQuota(unknown, now.getTime()), undefined, window)
    assert.deepEqual(getAntigravityGeminiQuota(combined, now.getTime()), {
      '5h': { remainingPercent: 50, validUntilMs: freshUntilMs },
      '7d': { remainingPercent: 40, validUntilMs: freshUntilMs }
    })
  }
})

test('数值周期须完整可解析且与团队榜周期精确相同', () => {
  const now = new Date('2026-11-29T10:00:00.000Z')
  const freshUntilMs = now.getTime() + 120_000
  const fixtures = [
    [{ windowSeconds: 17999, window: '5h' }, 17999 / 60, undefined],
    [{ windowMinutes: 10080.45, period: '7d' }, 10080.45, undefined],
    [{ windowMinutes: '300junk', windowSeconds: 18000, window: '5h' }, undefined, undefined],
    [{ windowSeconds: '18000s', period: '5h' }, undefined, undefined],
    [{ windowMinutes: 300 }, 300, '5h'],
    [{ window_minutes: ' 300.0 ' }, 300, '5h'],
    [{ windowSeconds: 18000 }, 300, '5h'],
    [{ limitWindowSeconds: '604800' }, 10080, '7d'],
    [{ windowMinutes: null, window_seconds: '+1.8e4' }, 300, '5h'],
    [{ windowMinutes: null, window: 'weekly' }, 10080, '7d']
  ]
  for (const [period, expectedMinutes, rankedPeriod] of fixtures) {
    const parsed = parseAntigravityQuotaPayload(
      { buckets: [{ modelFamily: 'Gemini', remainingFraction: 0.5, ...period }] },
      { now }
    )
    const quota = getAntigravityGeminiQuota(
      {
        agentId: 'antigravity',
        authMode: 'antigravity',
        antigravityFreshUntilMs: freshUntilMs,
        rateLimits: parsed.rateLimits
      },
      now.getTime()
    )
    assert.equal(parsed.rateLimits[0].windowMinutes, expectedMinutes, JSON.stringify(period))
    assert.deepEqual(
      quota,
      rankedPeriod
        ? { [rankedPeriod]: { remainingPercent: 50, validUntilMs: freshUntilMs } }
        : undefined,
      JSON.stringify(period)
    )
  }
})

test('额度没有周期字段时保留其重置时间，同组独立窗口不被合并', () => {
  const payload = {
    groups: [
      {
        label: 'Gemini',
        buckets: [
          { window: '5h', remainingFraction: 0.1, resetTime: '2026-12-05T11:00:00Z' },
          { remainingFraction: 0.4, resetTime: '2026-12-05T10:00:00Z' },
          { remainingFraction: 0.7, resetTime: '2026-12-05T12:00:00Z' }
        ]
      }
    ]
  }
  const expected = [
    ['5h', 300, 10],
    ['Gemini', undefined, 40],
    ['Gemini', undefined, 70]
  ]
  for (const timestamp of ['2026-12-04T10:00:00Z', '2026-12-05T08:00:00Z']) {
    const now = new Date(timestamp)
    const parsed = parseAntigravityQuotaPayload(payload, { now, observedAt: now })
    assert.deepEqual(
      parsed?.rateLimits.map((window) => [
        window.label,
        window.windowMinutes,
        window.remainingPercent
      ]),
      expected
    )
    assert.equal(new Set(parsed.rateLimits.map((window) => window.id)).size, expected.length)
    assert.equal(parsed.rateLimits[1].resetsAt, '2026-12-05T10:00:00.000Z')
  }
})

test('bridge.mjs 检测自身脚本变更以触发自动热重启', async () => {
  const dir = await fs.mkdtemp(path.join(SCRATCH_DIRECTORY, 'ag-hot-restart-'))
  const scriptPath = path.join(dir, 'bridge.mjs')
  await fs.writeFile(scriptPath, 'console.log("v1")\n', 'utf8')
  const initial = await readScriptFingerprint(scriptPath)
  assert.ok(initial)
  assert.equal(await hasScriptChanged(scriptPath, initial), false)

  await fs.writeFile(scriptPath, 'console.log("v2-updated")\n', 'utf8')
  assert.equal(await hasScriptChanged(scriptPath, initial), true)
})
