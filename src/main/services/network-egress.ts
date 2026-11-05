import { isIP } from 'node:net'
import type { LocaleCode } from '../../shared/capsule.ts'
import type { NetworkEgress, NetworkEgressResult } from '../../shared/network-egress.ts'

export const NETWORK_EGRESS_CACHE_MS = 5 * 60 * 1000
export const NETWORK_EGRESS_TIMEOUT_MS = 10_000
const NETWORK_EGRESS_ENDPOINT = 'https://ipwho.is/'
const NETWORK_EGRESS_FIELDS = 'success,ip,country,region,city,connection.isp'
type NetworkFetch = (
  url: string,
  options: RequestInit
) => Promise<Pick<Response, 'status' | 'json'>>

export function createNetworkEgressService({
  fetch,
  now = Date.now
}: {
  fetch: NetworkFetch
  now?: () => number
}): { get: (locale: LocaleCode, force?: boolean) => Promise<NetworkEgressResult> } {
  const cached = new Map<LocaleCode, NetworkEgressResult>()
  const pending = new Map<LocaleCode, Promise<NetworkEgressResult>>()
  return {
    get(locale, force = false) {
      const inFlight = pending.get(locale)
      if (inFlight) return inFlight
      const previous = cached.get(locale)
      if (!force && previous?.data && !previous.error) {
        const age = now() - Date.parse(previous.data.queriedAt)
        if (age >= 0 && age < NETWORK_EGRESS_CACHE_MS) return Promise.resolve(previous)
      }
      const request = queryNetworkEgress({ fetch, now, locale })
        .then((result) => {
          // 查询失败时保留原时间，不能把旧出口伪装成本次查询结果。
          const next = result.error ? { data: previous?.data, error: result.error } : result
          cached.set(locale, next)
          return next
        })
        .finally(() => pending.delete(locale))
      pending.set(locale, request)
      return request
    }
  }
}

async function queryNetworkEgress({
  fetch,
  now,
  locale
}: {
  fetch: NetworkFetch
  now: () => number
  locale: LocaleCode
}): Promise<NetworkEgressResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), NETWORK_EGRESS_TIMEOUT_MS)
  const url = new URL(NETWORK_EGRESS_ENDPOINT)
  url.searchParams.set('lang', locale === 'zh-CN' ? 'zh-CN' : 'en')
  url.searchParams.set('fields', NETWORK_EGRESS_FIELDS)
  try {
    const response = await fetch(url.href, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal
    })
    if (response.status === 429) return { error: 'rate-limit' }
    if (response.status !== 200) return { error: 'unavailable' }
    const body: unknown = await response.json().catch(() => null)
    if (controller.signal.aborted) return { error: 'timeout' }
    const data = parseNetworkEgress(body, now())
    return data ? { data } : { error: 'invalid-response' }
  } catch {
    return { error: controller.signal.aborted ? 'timeout' : 'unavailable' }
  } finally {
    clearTimeout(timer)
  }
}

function parseNetworkEgress(value: unknown, queriedAt: number): NetworkEgress | undefined {
  if (!value || typeof value !== 'object') return undefined
  const body = value as Record<string, unknown>
  if (body.success !== true || typeof body.ip !== 'string' || !isIP(body.ip)) return undefined
  const connection = body.connection
  const isp =
    connection && typeof connection === 'object'
      ? (connection as Record<string, unknown>).isp
      : undefined
  return {
    ip: body.ip,
    country: readText(body.country),
    region: readText(body.region),
    city: readText(body.city),
    isp: readText(isp),
    queriedAt: new Date(queriedAt).toISOString()
  }
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
