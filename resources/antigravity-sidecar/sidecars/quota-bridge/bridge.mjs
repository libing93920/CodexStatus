/* eslint-disable @typescript-eslint/explicit-function-return-type -- Sidecar 由 Node.js 直接执行。 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { isIPv4, isIPv6 } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const RPC_SERVICE_PATH = '/exa.language_server_pb.LanguageServerService/'
const RPC_METHODS = ['RetrieveUserQuotaSummary', 'GetUserStatus']
const DEFAULT_INTERVAL_MS = 30_000
const MIN_INTERVAL_MS = 5_000
const MAX_INTERVAL_MS = 2_147_483_647
const RPC_TIMEOUT_MS = 5_000
const LOCALHOST = 'localhost'
const IPV4_LOOPBACK = '127.0.0.1'
const IPV6_LOOPBACK = '::1'
const LOCALHOST_ADDRESSES = [
  { address: IPV4_LOOPBACK, family: 4 },
  { address: IPV6_LOOPBACK, family: 6 }
]
const MAX_GROUP_SEARCH_DEPTH = 5
const GROUP_FIELDS = ['groups', 'quotaGroups', 'modelGroups']
const QUOTA_RESPONSE_FIELDS = [
  ...GROUP_FIELDS,
  'response',
  'buckets',
  'quotaBuckets',
  'clientModelConfigs',
  'userStatus',
  'user_status'
]
const QUOTA_METRIC_FIELDS = [
  ['remainingFraction', 'remaining_fraction'],
  ['remainingPercent', 'remaining_percent'],
  ['usedFraction', 'used_fraction'],
  ['usedPercent', 'used_percent']
]
const BUCKET_FIELDS = [
  ...QUOTA_METRIC_FIELDS.flat(),
  'id',
  'windowMinutes',
  'window_minutes',
  'windowSeconds',
  'window_seconds',
  'limitWindowSeconds',
  'window',
  'windowType',
  'period',
  'displayName',
  'display_name',
  'resetsInSeconds',
  'resets_in_seconds',
  'resetInSeconds'
]

export function resolveOutputPath(env = process.env) {
  const configured = env.ANTIGRAVITY_QUOTA_FILE?.trim()
  if (configured) {
    if (configured === '~') return os.homedir()
    if (configured.startsWith('~/') || configured.startsWith(`~${path.sep}`)) {
      return path.resolve(path.join(os.homedir(), configured.slice(2)))
    }
    // 宿主和桌面应用的启动目录可能不同，两端统一从用户目录解析相对路径。
    return path.resolve(os.homedir(), configured)
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'quota.json')
}

function normalizeLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return undefined
  if (hostname.toLowerCase() === LOCALHOST) return LOCALHOST
  if (isIPv4(hostname) && hostname.startsWith('127.')) return hostname

  const ipv6 = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  if (!isIPv6(ipv6) || ipv6.includes('%')) return undefined
  return new URL(`http://[${ipv6}]`).hostname === `[${IPV6_LOOPBACK}]` ? IPV6_LOOPBACK : undefined
}

export function parseLsAddress(rawAddress) {
  const trimmed = (rawAddress ?? '').trim()
  if (!trimmed) return null

  const hasScheme = /^https?:\/\//i.test(trimmed)
  const address = isIPv6(trimmed) ? `[${trimmed}]` : trimmed
  let url
  try {
    url = new URL(hasScheme ? address : `http://${address}`)
  } catch {
    return null
  }
  const hostname = normalizeLoopbackHostname(url.hostname)
  const port = url.port ? Number.parseInt(url.port, 10) : url.protocol === 'https:' ? 443 : 80
  if (!hostname || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return null
  }
  return {
    hostname,
    port,
    protocols: hasScheme ? [url.protocol === 'https:' ? 'https' : 'http'] : ['http', 'https']
  }
}

function lookupLocalhost(_hostname, { all, family }, callback) {
  if (all) {
    callback(null, LOCALHOST_ADDRESSES)
    return
  }
  const target =
    LOCALHOST_ADDRESSES.find((entry) => entry.family === family) ?? LOCALHOST_ADDRESSES[0]
  callback(null, target.address, target.family)
}

export function requestLocalRpc({ protocol, hostname, port, method, csrfToken, includeMetadata }) {
  const loopbackHostname = normalizeLoopbackHostname(hostname)
  if (!loopbackHostname)
    return Promise.reject(new Error('Antigravity RPC requires a loopback address'))

  const useMetadata = includeMetadata ?? method === 'GetUserStatus'
  const payload = useMetadata
    ? JSON.stringify({
        metadata: {
          ideName: 'antigravity',
          extensionName: 'antigravity',
          locale: 'en'
        }
      })
    : '{}'

  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'Content-Length': String(Buffer.byteLength(payload, 'utf8'))
  }
  if (csrfToken) {
    headers['x-codeium-csrf-token'] = csrfToken
  }

  return new Promise((resolve, reject) => {
    const transport = protocol === 'https' ? https : http
    const options = {
      hostname: loopbackHostname,
      port,
      path: `${RPC_SERVICE_PATH}${method}`,
      method: 'POST',
      headers,
      // 直接连接回环地址，避免全局 HTTP 代理收到本机凭据。
      agent: false,
      timeout: RPC_TIMEOUT_MS,
      // localhost 只尝试两种固定回环地址，不读取 DNS 或 hosts 文件。
      ...(loopbackHostname === LOCALHOST
        ? { lookup: lookupLocalhost, autoSelectFamily: true }
        : {}),
      ...(protocol === 'https' ? { rejectUnauthorized: false } : {})
    }
    const req = transport.request(options, (res) => {
      const chunks = []
      res.once('error', reject)
      res.once('close', () => {
        if (!res.complete) reject(new Error('Antigravity RPC response closed before completion'))
      })
      res.on('data', (chunk) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        let body
        if (text) {
          try {
            body = JSON.parse(text)
          } catch {
            body = undefined
          }
        }
        resolve({ status: res.statusCode ?? 0, body })
      })
    })
    req.on('timeout', () => {
      req.destroy(new Error(`RPC timeout (${protocol}://${loopbackHostname}:${port}/${method})`))
    })
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function findGroups(node, depth = 0) {
  if (!isRecord(node) || depth > MAX_GROUP_SEARCH_DEPTH) return undefined
  const groups = GROUP_FIELDS.map((key) => node[key]).find(
    (value) => Array.isArray(value) && value.length > 0
  )
  if (groups) return groups
  for (const value of Object.values(node)) {
    const nested = findGroups(value, depth + 1)
    if (nested) return nested
  }
  return undefined
}

function hasQuotaMetric(bucket) {
  if (!isRecord(bucket)) return false
  return QUOTA_METRIC_FIELDS.some(([camelCase, snakeCase]) => {
    const value = bucket[camelCase] ?? bucket[snakeCase]
    const number = typeof value === 'string' ? Number.parseFloat(value) : value
    return typeof number === 'number' && Number.isFinite(number) && number >= 0
  })
}

function pickScalarFields(record, fields) {
  const selected = {}
  for (const key of fields) {
    const value = record[key]
    if (typeof value === 'string' || typeof value === 'number') selected[key] = value
  }
  return selected
}

function firstText(values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim()
}

function projectBucket(bucket) {
  if (!hasQuotaMetric(bucket)) return undefined
  const selected = pickScalarFields(bucket, BUCKET_FIELDS)
  const resetTime = bucket.resetTime ?? bucket.reset_time ?? bucket.resetsAt ?? bucket.resets_at
  if (isRecord(resetTime)) {
    selected.resetTime = pickScalarFields(resetTime, ['seconds', 'nanos'])
  } else if (typeof resetTime === 'string' || typeof resetTime === 'number') {
    selected.resetTime = resetTime
  }
  return selected
}

function projectGroups(body) {
  const groups = []
  for (const group of findGroups(body) ?? []) {
    if (!isRecord(group)) continue
    const bucketList = [group.buckets, group.quotaBuckets, group.windows].find(Array.isArray)
    const buckets = bucketList?.map(projectBucket).filter(Boolean)
    if (buckets?.length) {
      groups.push({
        label: firstText([group.label, group.name, group.displayName, group.id]),
        buckets
      })
    }
  }
  return groups
}

function projectModelConfigs(body) {
  const userStatus = body.userStatus ?? body.user_status
  const modelData = userStatus?.cascadeModelConfigData ?? userStatus?.cascade_model_config_data
  const configList = [
    body.clientModelConfigs,
    modelData?.clientModelConfigs,
    modelData?.client_model_configs
  ].find(Array.isArray)
  const configs = []
  for (const config of configList ?? []) {
    if (!isRecord(config)) continue
    const quotaInfo = projectBucket(config.quotaInfo ?? config.quota_info)
    if (quotaInfo) {
      configs.push({
        label: firstText([config.label, config.modelOrAlias?.model, config.model]),
        quotaInfo
      })
    }
  }
  return configs
}

function projectQuotaPayload(body) {
  if (!isRecord(body)) return undefined
  // 与读取端使用相同的三种格式优先级。只保存显示额度所需的字段。
  const groups = projectGroups(body)
  if (groups.length) return { groups }
  const clientModelConfigs = projectModelConfigs(body)
  if (clientModelConfigs.length) return { clientModelConfigs }

  const bucketList = [body.buckets, body.quotaBuckets].find(Array.isArray)
  const buckets = []
  for (const bucket of bucketList ?? []) {
    const quota = projectBucket(bucket)
    if (quota) {
      buckets.push({ ...quota, group: firstText([bucket.group, bucket.modelFamily, bucket.label]) })
    }
  }
  return buckets.length > 0 ? { buckets } : undefined
}

export async function writeQuotaFileAtomic(filePath, envelope) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const content = `${JSON.stringify(envelope, null, 2)}\n`
  const tempPath = `${filePath}.tmp.${randomUUID()}`
  // 只清理已独占创建的临时文件；成功后保留替换文件的私有权限。
  const tempFile = await fs.open(tempPath, 'wx', 0o600)
  try {
    await tempFile.writeFile(content, 'utf8')
    await tempFile.close()
    await fs.rename(tempPath, filePath)
  } catch (error) {
    await tempFile.close().catch(() => undefined)
    await fs.unlink(tempPath).catch(() => undefined)
    throw error
  }
}

function resolvePollIntervalMs(intervalMs) {
  if (!Number.isFinite(intervalMs)) return DEFAULT_INTERVAL_MS
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.trunc(intervalMs)))
}

export async function pollOnce(options = {}) {
  const env = options.env ?? process.env
  const now = options.now ?? (() => new Date())
  const rpc = options.requestRpc ?? requestLocalRpc
  const writeFile = options.writeQuotaFile ?? writeQuotaFileAtomic

  const rawAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim()
  const address = parseLsAddress(rawAddress)
  if (!address) {
    return {
      ok: false,
      reason: rawAddress ? 'invalid-or-non-loopback-ls-address' : 'missing-ls-address'
    }
  }
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim() || undefined
  const outputPath = options.outputPath ?? resolveOutputPath(env)

  let lastFailure = 'rpc-failed'
  let summaryDiag
  for (const protocol of address.protocols) {
    for (const method of RPC_METHODS) {
      const metadataAttempts = method === 'RetrieveUserQuotaSummary' ? [false, true] : [true]
      for (const includeMetadata of metadataAttempts) {
        let res
        try {
          res = await rpc({
            protocol,
            hostname: address.hostname,
            port: address.port,
            method,
            csrfToken,
            includeMetadata
          })
        } catch (error) {
          lastFailure = error instanceof Error ? error.message : String(error)
          continue
        }
        if (method === 'RetrieveUserQuotaSummary') {
          const topKeys = isRecord(res.body)
            ? Object.keys(res.body).filter((key) => QUOTA_RESPONSE_FIELDS.includes(key))
            : []
          summaryDiag = { status: res.status, topKeys, includeMetadata }
        }
        const quotaPayload =
          res.status >= 200 && res.status < 300 ? projectQuotaPayload(res.body) : undefined
        if (quotaPayload) {
          const envelope = {
            source: 'antigravity-sidecar',
            method,
            fetchedAt: now().toISOString(),
            pollIntervalMs: resolvePollIntervalMs(options.pollIntervalMs),
            ...(summaryDiag ? { summaryDiag } : {}),
            payload: quotaPayload
          }
          try {
            await writeFile(outputPath, envelope)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { ok: false, reason: `write-quota-file-failed: ${message}` }
          }
          return { ok: true, method, outputPath }
        }
        lastFailure =
          res.status >= 200 && res.status < 300 ? 'no-quota-content' : `http-${res.status}`
        // 404/405/501 表示方法不存在，无需换 body 重试
        if (res.status === 404 || res.status === 405 || res.status === 501) {
          break
        }
      }
    }
  }

  return {
    ok: false,
    reason: lastFailure
  }
}

export async function readScriptFingerprint(scriptPath) {
  try {
    const stat = await fs.stat(scriptPath)
    return { mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return null
  }
}

export async function hasScriptChanged(scriptPath, initialFingerprint) {
  if (!initialFingerprint) return false
  const current = await readScriptFingerprint(scriptPath)
  if (!current) return false
  return current.mtimeMs !== initialFingerprint.mtimeMs || current.size !== initialFingerprint.size
}

async function runDaemon() {
  const rawInterval = Number.parseInt(process.env.QUOTA_BRIDGE_INTERVAL_MS ?? '', 10)
  const intervalMs = resolvePollIntervalMs(rawInterval)
  const selfPath = fileURLToPath(import.meta.url)
  const initialFingerprint = await readScriptFingerprint(selfPath)

  let stopped = false
  let timer

  const shutdown = () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  const tick = async () => {
    if (stopped) return
    if (await hasScriptChanged(selfPath, initialFingerprint)) {
      console.error('[codex-status-quota-bridge] bridge.mjs updated, exiting for sidecar restart')
      shutdown()
      process.exit(1)
    }
    try {
      const result = await pollOnce({ pollIntervalMs: intervalMs })
      if (!result.ok) {
        console.error(`[codex-status-quota-bridge] poll failed: ${result.reason}`)
      }
    } catch (error) {
      console.error(
        `[codex-status-quota-bridge] unexpected error: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    if (!stopped) {
      timer = setTimeout(() => {
        void tick()
      }, intervalMs)
    }
  }

  await tick()
}

function isDirectRun() {
  if (!process.argv[1]) return false
  return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
}

if (isDirectRun()) {
  void runDaemon()
}
