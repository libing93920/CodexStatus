export interface NetworkEgress {
  ip: string
  country: string
  region: string
  city: string
  isp: string
  queriedAt: string
}

export type NetworkEgressError = 'timeout' | 'rate-limit' | 'unavailable' | 'invalid-response'

export interface NetworkEgressResult {
  data?: NetworkEgress
  error?: NetworkEgressError
}
