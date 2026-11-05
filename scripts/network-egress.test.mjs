/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createNetworkEgressService,
  NETWORK_EGRESS_CACHE_MS,
  NETWORK_EGRESS_TIMEOUT_MS
} from '../src/main/services/network-egress.ts'

const response = (body, status = 200) => ({ status, json: async () => body })
const body = (ip = '203.0.113.8') => ({
  success: true,
  ip,
  country: ' China ',
  region: ' Zhejiang ',
  city: ' Hangzhou ',
  connection: { isp: ' Example ISP ' }
})

async function withImmediateTimeout(run) {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (callback) => {
    return setImmediate(callback)
  }
  globalThis.clearTimeout = () => {}
  try {
    await run()
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
}

test('请求固定 HTTPS 服务，omit 凭据并解析 IPv4、IPv6 与异常响应', async () => {
  const requests = []
  const service = createNetworkEgressService({
    fetch: async (url, options) => {
      requests.push({ url: new URL(url), options })
      return response(body(requests.length === 2 ? '2001:db8::1' : '203.0.113.8'))
    },
    now: () => Date.UTC(2026, 10, 5)
  })

  const ipv4 = await service.get('zh-CN')
  const ipv6 = await service.get('en-US')
  assert.equal(ipv4.data.ip, '203.0.113.8')
  assert.equal(ipv4.data.country, 'China')
  assert.equal(ipv4.data.isp, 'Example ISP')
  assert.equal(ipv4.data.queriedAt, '2026-11-05T00:00:00.000Z')
  assert.equal(ipv6.data.ip, '2001:db8::1')

  for (const { url, options } of requests) {
    assert.equal(url.origin, 'https://ipwho.is')
    assert.equal(url.pathname, '/')
    assert.equal(url.searchParams.get('fields'), 'success,ip,country,region,city,connection.isp')
    assert.equal(options.method, 'GET')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers, undefined)
    assert.ok(options.signal instanceof AbortSignal)
  }
  assert.equal(requests[0].url.searchParams.get('lang'), 'zh-CN')
  assert.equal(requests[1].url.searchParams.get('lang'), 'en')

  const invalid = createNetworkEgressService({
    fetch: async () => response(body('not-an-ip'))
  })
  assert.deepEqual(await invalid.get('zh-CN'), {
    data: undefined,
    error: 'invalid-response'
  })
})

test('按 locale 缓存，TTL 到边界即过期，强制刷新绕过缓存', async () => {
  let now = Date.UTC(2026, 10, 5)
  let calls = 0
  const service = createNetworkEgressService({
    fetch: async () => response(body(`203.0.113.${++calls}`)),
    now: () => now
  })

  const first = await service.get('zh-CN')
  now += NETWORK_EGRESS_CACHE_MS - 1
  assert.equal(await service.get('zh-CN'), first)
  assert.equal(calls, 1)
  now += 1
  assert.equal((await service.get('zh-CN')).data.ip, '203.0.113.2')
  assert.equal((await service.get('en-US')).data.ip, '203.0.113.3')
  assert.equal(calls, 3)
  assert.equal((await service.get('zh-CN', true)).data.ip, '203.0.113.4')
  assert.equal(calls, 4)
})

test('并发请求合并；失败保留旧数据及 queriedAt，之后允许重查', async () => {
  let calls = 0
  let release
  const service = createNetworkEgressService({
    fetch: async () => {
      calls += 1
      if (calls === 1) {
        await new Promise((resolve) => (release = resolve))
        return response(body())
      }
      if (calls === 2) return response({}, 503)
      return response(body('198.51.100.4'))
    },
    now: () => Date.UTC(2026, 10, 5)
  })

  const firstRequest = service.get('zh-CN')
  const joinedRequest = service.get('zh-CN', true)
  assert.equal(calls, 1)
  release()
  const first = await firstRequest
  assert.equal(await joinedRequest, first)

  const failure = await service.get('zh-CN', true)
  assert.equal(failure.error, 'unavailable')
  assert.equal(failure.data.queriedAt, first.data.queriedAt)
  assert.equal(failure.data.ip, first.data.ip)
  assert.equal((await service.get('zh-CN')).data.ip, '198.51.100.4')
  assert.equal(calls, 3)
})

test('429、HTTP 错误、抛错和超时都返回错误状态', async () => {
  for (const [fetch, expected] of [
    [async () => response({}, 429), 'rate-limit'],
    [async () => response({}, 500), 'unavailable'],
    [
      async () => {
        throw new Error('offline')
      },
      'unavailable'
    ]
  ]) {
    const service = createNetworkEgressService({ fetch })
    assert.deepEqual(await service.get('en-US'), { data: undefined, error: expected })
  }

  assert.equal(NETWORK_EGRESS_TIMEOUT_MS, 10_000)
  await withImmediateTimeout(async () => {
    const service = createNetworkEgressService({
      fetch: async (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    })
    assert.deepEqual(await service.get('en-US'), { data: undefined, error: 'timeout' })
  })
})

test('拒绝 success:false、null 和非 JSON 响应', async () => {
  for (const fetch of [
    async () => response({ ...body(), success: false }),
    async () => response(null),
    async () => ({
      status: 200,
      json: async () => {
        throw new Error('invalid JSON')
      }
    })
  ]) {
    const service = createNetworkEgressService({ fetch })
    assert.deepEqual(await service.get('en-US'), {
      data: undefined,
      error: 'invalid-response'
    })
  }
})

test('允许缺少可选归属地字段并规范为空字符串', async () => {
  const service = createNetworkEgressService({
    fetch: async () => response({ success: true, ip: '203.0.113.8' })
  })
  const result = await service.get('en-US')
  assert.deepEqual(
    {
      country: result.data.country,
      region: result.data.region,
      city: result.data.city,
      isp: result.data.isp
    },
    { country: '', region: '', city: '', isp: '' }
  )
})

test('读取响应体期间超时仍报告 timeout', async () => {
  await withImmediateTimeout(async () => {
    const service = createNetworkEgressService({
      fetch: async (_url, { signal }) => ({
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
      })
    })
    assert.deepEqual(await service.get('en-US'), { data: undefined, error: 'timeout' })
  })
})
