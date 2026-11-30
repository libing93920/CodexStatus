import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { isIPv4, isIPv6, type AddressInfo } from 'node:net'
import { uptime } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { WebSocketServer, WebSocket } from 'ws'
import { LanDiscovery, type LanAdvertisement } from './lan-discovery.ts'
import { formatDiagError, logDiag } from './diag-log.ts'
import { ActivityConnectionAuth, type ActivityAuthHello } from './lan-activity-auth.ts'
import {
  decodeAntigravityGeminiQuota,
  encodePeerSnapshot,
  getActiveGeminiQuota,
  mergeAntigravityTokenUsage,
  validatePeerSnapshot,
  type PeerSnapshotPayload
} from './lan-peer-snapshot.ts'
import { isAdminDevice, isTeamAdmin } from './admin-device.ts'
import type {
  AgentId,
  AntigravityGeminiQuota,
  AntigravityGeminiQuotaWindow,
  AuthMode,
  BroadcastMessage,
  BroadcastSendResult,
  ReactionMessage,
  ReactionSendResult,
  TeamPeer,
  UsageWindow
} from '../../shared/capsule.ts'
import { parseTeamIdentity, isPeerId, type TeamRole } from '../../shared/team-role.ts'
import {
  ACTIVITY_PROTOCOL_VERSION,
  ACTIVITY_MAX_MESSAGE_BYTES,
  canExchangeActivity,
  validateActivityMessage,
  type ActivityMessage
} from '../../shared/activity.ts'

const GROUP_HASH_LENGTH = 12
// hello 重发等待:连接 open 后发 hello,若此时间内未收到对方 hello 则补发一次
const HELLO_RETRY_DELAY_MS = 3000
// 广播消息约束:超长拒绝、过频丢弃(局域网无鉴权,防刷屏底线)
const BROADCAST_MAX_TEXT_LENGTH = 200
const BROADCAST_MIN_INTERVAL_MS = 2000
const PEER_RECONNECT_DELAY_MS = 100
export const LAN_CONNECTION_TIMEOUT_MS = 5_000
export const LAN_HELLO_TIMEOUT_MS = 10_000
export const LAN_RETRY_DELAY_MS = 10_000
const MAX_PORT = 65_535
const MAX_TIMER_DELAY_MS = 2_147_483_647
const INCOMING_TARGET = 'incoming'

/** peer 间互发的派生展示数据:绝不包含 Codex 凭据 */
export interface PeerSnapshot {
  /** 昵称:每次快照随带,避免只随 hello 传导致竞态显示兜底 'peer' */
  nickname?: string
  /** 登录方式:api=API Key(无订阅额度,额度榜不展示) */
  authMode?: AuthMode
  remainingPercent?: number
  weeklyResetsAt?: string
  resetCreditCount?: number
  /** 短窗口(5h)展示用:label + 剩余% */
  shortWindow?: { label: string; remainingPercent?: number }
  /** 长窗口(7d/1周)展示用:label + 剩余% */
  longWindow?: { label: string; remainingPercent?: number }
  antigravityGeminiQuota?: AntigravityGeminiQuota
  /** 各窗口 token 消耗总数(1d/7d/30d) */
  tokenUsage?: Partial<Record<UsageWindow, number>>
  /** 各窗口估算花费总额(USD,1d/7d/30d) */
  costUsage?: Partial<Record<UsageWindow, number>>
  /** 各窗口各工具 token 消耗(团队榜分段用) */
  tokenUsageByAgent?: Partial<Record<UsageWindow, Partial<Record<AgentId, number>>>>
  /** 应用版本:接收端以组内最高版本为基准判定是否最新 */
  appVersion?: string
}

interface PeerEntry {
  id: string
  nickname: string
  authMode?: AuthMode
  remainingPercent?: number
  weeklyResetsAt?: string
  resetCreditCount?: number
  shortWindow?: { label: string; remainingPercent?: number }
  longWindow?: { label: string; remainingPercent?: number }
  antigravityGeminiQuota?: AntigravityGeminiQuota
  tokenUsage?: Partial<Record<UsageWindow, number>>
  costUsage?: Partial<Record<UsageWindow, number>>
  tokenUsageByAgent?: Partial<Record<UsageWindow, Partial<Record<AgentId, number>>>>
  appVersion?: string
  updatedAt?: string
}

interface StartOptions {
  peerId: string
  nickname: string
  group: string
  activityEnabled?: boolean
  onActivityMessage?: (peerId: string, message: ActivityMessage) => void
  /** 获取本机最新派生数据,用于广播给已连 peer */
  getSnapshot: () => PeerSnapshot
  /** peer 列表变化时回调,主进程据此刷新团队页 */
  onPeersChange: (peers: TeamPeer[]) => void
  /** 收到同组广播消息时回调,主进程据此推给渲染层 */
  onMessage: (message: BroadcastMessage) => void
  /** 收到同组点赞事件时回调,主进程据此推给渲染层 */
  onReaction: (reaction: ReactionMessage) => void
}

interface HelloMessage extends ActivityAuthHello, PeerSnapshotPayload {
  type: 'hello'
  peerId: string
  nickname: string
  groupHash: string
  role?: TeamRole
  activityVersion?: number
  activityEnabled?: boolean
  singleConnection?: true
  selectionChallenge?: string
  selectionResponse?: string
}

interface SnapshotMessage extends PeerSnapshotPayload {
  type: 'snapshot'
}

type PeerMessage =
  | HelloMessage
  | SnapshotMessage
  | BroadcastMessage
  | ReactionMessage
  | ActivityMessage

// mDNS 发现的远程服务信息
interface DiscoveredService {
  peerId: string
  nickname: string
  groupHash: string
  // 候选地址列表(IPv4 优先),逐一尝试连接
  hosts: string[]
  port: number
}

interface PeerSocketIdentity {
  order: number
  peerId?: string
}

/**
 * 局域网团队通信:mDNS 发布+发现同组 peer,WebSocket 互发派生展示数据。
 * 组口令经 SHA-256 哈希比对(只传哈希不传明文);不同口令的 peer 连上即断开。
 */
export class LanService {
  private readonly adminDeviceAllowed: () => boolean
  private readonly geminiQuotaNowMs: () => number
  private httpServer: Server | undefined
  private wss: WebSocketServer | undefined
  private discovery: LanDiscovery | undefined
  private readonly sockets = new Set<WebSocket>()
  private readonly connectionTimers = new Map<WebSocket, NodeJS.Timeout>()
  private readonly connectionFailures = new Map<string, Set<string>>()
  private readonly connections = new Map<string, WebSocket>()
  private readonly pendingOutgoing = new Map<string, WebSocket>()
  private readonly outgoingSockets = new WeakSet<WebSocket>()
  private readonly socketIdentities = new WeakMap<WebSocket, PeerSocketIdentity>()
  private lastSocketOrder = 0
  private readonly singleConnectionSockets = new WeakSet<WebSocket>()
  private readonly confirmedSockets = new WeakSet<WebSocket>()
  private readonly selectionChallenges = new WeakMap<
    WebSocket,
    {
      challenge: string
      active: WebSocket | undefined
      peer: PeerEntry | undefined
      validUntilMs: number
    }
  >()
  private readonly inactiveSockets = new Map<WebSocket, string>()
  private readonly socketProbes = new Map<
    WebSocket,
    { timer: NodeJS.Timeout; onPong: (data: Buffer) => void }
  >()
  private readonly activityAuth = new ActivityConnectionAuth()
  private readonly boundSockets = new WeakMap<WebSocket, string>()
  private readonly peers = new Map<string, PeerEntry>()
  private geminiQuotaExpiryTimer: NodeJS.Timeout | undefined
  private readonly discovered = new Map<string, DiscoveredService>()
  private readonly activityCapabilities = new Map<
    string,
    { role: TeamRole; version: number; enabled: boolean }
  >()
  // hello 重发定时器:连接 open 后若未及时收到对方 hello 则补发
  private readonly helloTimers = new Map<WebSocket, NodeJS.Timeout>()
  private options: StartOptions | undefined
  private groupHash: string | undefined
  private stopped = false
  /** 上次广播时间戳,用于间隔限频 */
  private lastBroadcastAt = 0
  private lifecycleGeneration = 0
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>()

  constructor(adminDeviceAllowed = isAdminDevice, geminiQuotaNowMs = createGeminiQuotaClock()) {
    this.adminDeviceAllowed = adminDeviceAllowed
    this.geminiQuotaNowMs = geminiQuotaNowMs
  }

  start(options: StartOptions): void {
    if (this.options) {
      this.stop()
    }
    const generation = ++this.lifecycleGeneration
    this.stopped = false
    this.options = options
    this.groupHash = hashGroup(options.group)
    this.peers.clear()
    this.discovered.clear()

    this.startServer().then(
      () => {
        if (generation !== this.lifecycleGeneration || this.stopped || !this.options) return
        this.startDiscovery()
      },
      (error) => {
        if (generation !== this.lifecycleGeneration || this.stopped) return
        logDiag(`lan server start failed ${formatDiagError(error)}`)
      }
    )
  }

  stop(): void {
    this.lifecycleGeneration++
    this.stopped = true
    this.discovery?.stop()
    this.discovery = undefined
    this.clearGeminiQuotaExpiryTimer()
    for (const timers of [this.helloTimers, this.connectionTimers, this.reconnectTimers]) {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
    for (const socket of this.socketProbes.keys()) this.clearSocketProbe(socket)
    // 包括尚未认证和被另一连接替换的 socket，退出时不能等待对端 close 握手。
    const sockets = new Set([
      ...this.sockets,
      ...this.connections.values(),
      ...this.pendingOutgoing.values(),
      ...this.inactiveSockets.keys(),
      ...(this.wss?.clients ?? [])
    ])
    for (const socket of sockets) socket.terminate()
    this.sockets.clear()
    this.connections.clear()
    this.pendingOutgoing.clear()
    this.inactiveSockets.clear()
    this.connectionFailures.clear()
    const peersChanged = this.peers.size > 0
    this.peers.clear()
    this.activityCapabilities.clear()
    this.discovered.clear()
    this.wss?.close()
    this.wss = undefined
    this.httpServer?.close()
    this.httpServer = undefined
    const onPeersChange = this.options?.onPeersChange
    this.options = undefined
    this.groupHash = undefined
    if (peersChanged) onPeersChange?.([])
  }

  /** 本机 snapshot 变化后,推送给所有已连 peer */
  broadcastSnapshot(): void {
    if (!this.options) return
    const { antigravityGeminiQuota, ...legacy } = encodePeerSnapshot(this.options.getSnapshot())
    const packet = { type: 'snapshot', ...legacy } satisfies SnapshotMessage
    const legacyPayload = JSON.stringify(packet)
    // Gemini 在已验证的单连接上同步，完整快照沿同一个连接保序。
    const verifiedPayload = antigravityGeminiQuota
      ? JSON.stringify({ ...packet, antigravityGeminiQuota })
      : legacyPayload
    for (const [peerId, socket] of this.connections) {
      if (socket.readyState === WebSocket.OPEN && this.boundSockets.get(socket) === peerId) {
        socket.send(this.canExchangeGeminiQuota(socket, peerId) ? verifiedPayload : legacyPayload)
      }
    }
  }

  /** 校验后向所有已连 peer 广播一条消息;未启动/超长/过频分别返回失败原因 */
  broadcastMessage(text: string): BroadcastSendResult {
    if (!this.options) {
      return { ok: false, reason: 'not-in-team' }
    }
    const trimmed = text.trim()
    if (trimmed.length === 0 || trimmed.length > BROADCAST_MAX_TEXT_LENGTH) {
      return { ok: false, reason: 'too-long' }
    }
    const now = Date.now()
    if (now - this.lastBroadcastAt < BROADCAST_MIN_INTERVAL_MS) {
      return { ok: false, reason: 'rate-limited' }
    }
    this.lastBroadcastAt = now
    const message: BroadcastMessage = {
      type: 'message',
      id: randomUUID(),
      senderPeerId: this.options.peerId,
      senderNickname: this.options.nickname,
      sentAt: now,
      text: trimmed
    }
    const payload = JSON.stringify(message)
    for (const [peerId, socket] of this.connections) {
      if (socket.readyState === WebSocket.OPEN && this.boundSockets.get(socket) === peerId) {
        socket.send(payload)
      }
    }
    return { ok: true, message }
  }

  /** 校验后向所有已连 peer 广播一条点赞事件;未启动返回失败原因(点赞无长度/限频约束) */
  broadcastReaction(targetPeerId: string, action: 'add' | 'remove'): ReactionSendResult {
    if (!this.options) {
      return { ok: false, reason: 'not-in-team' }
    }
    const reaction: ReactionMessage = {
      type: 'reaction',
      id: randomUUID(),
      senderPeerId: this.options.peerId,
      targetPeerId,
      action,
      sentAt: Date.now()
    }
    const payload = JSON.stringify(reaction)
    for (const [peerId, socket] of this.connections) {
      if (socket.readyState === WebSocket.OPEN && this.boundSockets.get(socket) === peerId) {
        socket.send(payload)
      }
    }
    return { ok: true, reaction }
  }

  getActivityAdminIds(): string[] {
    return [...this.activityCapabilities.entries()]
      .filter(
        ([id, capability]) =>
          this.peers.has(id) &&
          this.activityAuth.isVerified(this.connections.get(id), id) &&
          capability.role === 'admin' &&
          capability.version === ACTIVITY_PROTOCOL_VERSION
      )
      .map(([id]) => id)
  }

  sendActivity(peerId: string, message: ActivityMessage): boolean {
    const capability = this.activityCapabilities.get(peerId)
    const socket = this.connections.get(peerId)
    if (
      !this.options ||
      !this.peers.has(peerId) ||
      capability?.version !== ACTIVITY_PROTOCOL_VERSION ||
      socket?.readyState !== WebSocket.OPEN ||
      !this.activityAuth.isVerified(socket, peerId)
    )
      return false
    const localAdmin = isTeamAdmin(this.options.group, this.adminDeviceAllowed())
    if (
      !canExchangeActivity(message.type, localAdmin, capability.role === 'admin', 'send') ||
      !validateActivityMessage(message)
    )
      return false
    const payload = JSON.stringify(message)
    if (Buffer.byteLength(payload) > ACTIVITY_MAX_MESSAGE_BYTES) return false
    socket.send(payload)
    return true
  }

  private applyActivityCapabilities(message: HelloMessage, verified: boolean): boolean {
    const previous = this.activityCapabilities.get(message.peerId)
    const role: TeamRole = message.role === 'admin' ? 'admin' : 'member'
    const version =
      verified && message.activityVersion === ACTIVITY_PROTOCOL_VERSION
        ? ACTIVITY_PROTOCOL_VERSION
        : 0
    const enabled = message.activityEnabled === true
    this.activityCapabilities.set(message.peerId, { role, version, enabled })
    return previous?.role !== role || previous.version !== version || previous.enabled !== enabled
  }

  private receiveActivity(peerId: string, message: ActivityMessage, socket: WebSocket): void {
    const capability = this.activityCapabilities.get(peerId)
    if (
      !this.options ||
      !this.peers.has(peerId) ||
      capability?.version !== ACTIVITY_PROTOCOL_VERSION ||
      !this.activityAuth.isVerified(socket, peerId)
    )
      return
    const localAdmin = isTeamAdmin(this.options.group, this.adminDeviceAllowed())
    if (!canExchangeActivity(message.type, localAdmin, capability.role === 'admin', 'receive'))
      return
    if (message.type === 'activity-day' && message.day.peerId !== peerId) return
    this.options.onActivityMessage?.(peerId, message)
  }

  /** 当前 peer 列表(不含 self),供主进程合并 self 生成 teamPeers */
  getPeers(): TeamPeer[] {
    const nowMs = this.geminiQuotaNowMs()
    return Array.from(this.peers.values()).map((entry) => ({
      id: entry.id,
      nickname: entry.nickname,
      isSelf: false,
      authMode: entry.authMode,
      remainingPercent: entry.remainingPercent,
      shortWindow: entry.shortWindow,
      longWindow: entry.longWindow,
      resetCreditCount: entry.resetCreditCount,
      antigravityGeminiQuota: getActiveGeminiQuota(entry.antigravityGeminiQuota, nowMs),
      tokenUsage: entry.tokenUsage,
      costUsage: entry.costUsage,
      tokenUsageByAgent: entry.tokenUsageByAgent,
      appVersion: entry.appVersion,
      activitySupported:
        this.activityCapabilities.get(entry.id)?.version === ACTIVITY_PROTOCOL_VERSION,
      activityEnabled: this.activityCapabilities.get(entry.id)?.enabled,
      updatedAt: entry.updatedAt
    }))
  }

  expireGeminiQuotas(): void {
    const nowMs = this.geminiQuotaNowMs()
    let changed = false
    for (const [peerId, peer] of this.peers) {
      const activeQuota = getActiveGeminiQuota(peer.antigravityGeminiQuota, nowMs)
      if (activeQuota === peer.antigravityGeminiQuota) continue
      this.peers.set(peerId, { ...peer, antigravityGeminiQuota: activeQuota })
      changed = true
    }
    if (changed) this.emitPeersChange()
    else this.syncGeminiQuotaExpiryTimer()
  }

  private async startServer(): Promise<void> {
    const server = createServer()
    this.httpServer = server

    const wss = new WebSocketServer({ server })
    this.wss = wss
    wss.on('connection', (socket) => this.handleIncoming(socket))

    await new Promise<void>((resolve) => {
      server.listen(0, '0.0.0.0', () => resolve())
    })
  }

  private startDiscovery(): void {
    if (!this.options || !this.groupHash || !this.httpServer) return
    const address = this.httpServer.address()
    if (!address || typeof address === 'string') return
    this.discovery = new LanDiscovery({
      peerId: this.options.peerId,
      nickname: this.options.nickname,
      groupHash: this.groupHash,
      port: (address as AddressInfo).port,
      onUp: (service) => this.handleServiceUp(service),
      onDown: (service) => this.handleServiceDown(service)
    })
    this.discovery.start()
  }

  private handleServiceUp(service: LanAdvertisement): void {
    if (this.stopped || !this.options || !this.groupHash) return
    const peerId = service.txt?.peerId
    const nickname = service.txt?.nick
    const groupHash = service.txt?.groupHash
    if (!peerId || !nickname || groupHash !== this.groupHash || peerId === this.options.peerId)
      return
    if (!Number.isInteger(service.port) || service.port <= 0 || service.port > MAX_PORT) return
    const hosts = sortServiceHosts(service.addresses, service.referer?.address)
    if (hosts.length === 0) return
    const existing = this.discovered.get(peerId)
    const sameAddress =
      existing?.port === service.port &&
      existing.hosts.length === hosts.length &&
      existing.hosts.every((host, index) => host === hosts[index])
    if (sameAddress) existing.nickname = nickname
    else this.discovered.set(peerId, { peerId, nickname, groupHash, hosts, port: service.port })
    if (!this.reconnectTimers.has(peerId)) this.connectToPeer(peerId)
  }

  private handleServiceDown(service: { name?: string }): void {
    const peerId = service.name
    if (!peerId) return
    this.clearReconnectTimer(peerId)
    this.connectionFailures.delete(peerId)
    this.discovered.delete(peerId)
    const socket = this.connections.get(peerId)
    const pending = this.pendingOutgoing.get(peerId)
    this.connections.delete(peerId)
    this.pendingOutgoing.delete(peerId)
    if (socket) this.retirePeerSocket(socket)
    if (pending) this.retirePeerSocket(pending)
    this.closeInactiveSockets(peerId)
    if (this.peers.delete(peerId)) {
      this.emitPeersChange()
    }
  }

  // 当前一轮按候选顺序尝试；全部失败保留发现信息，定时重试而不是等待缓存再次发 up。
  private connectToPeer(peerId: string, fromIndex = 0): void {
    const info = this.discovered.get(peerId)
    if (this.stopped || !this.options || !info || this.hasConnectionAttempt(peerId)) return
    if (fromIndex >= info.hosts.length) {
      this.scheduleReconnect(peerId, LAN_RETRY_DELAY_MS)
      return
    }
    const target = `ws://${formatWsHost(info.hosts[fromIndex])}:${info.port}`
    let socket: WebSocket
    try {
      socket = this.createPeerSocket(target)
    } catch (error) {
      this.reportConnectionFailure(peerId, target, 'connect', error)
      this.connectToPeer(peerId, fromIndex + 1)
      return
    }
    const generation = this.lifecycleGeneration
    this.sockets.add(socket)
    this.outgoingSockets.add(socket)
    this.rememberPeerSocket(socket, peerId)
    this.pendingOutgoing.set(peerId, socket)
    let closed = false
    const handleClose = (): void => {
      if (closed) return
      closed = true
      this.clearSocketTimers(socket)
      this.sockets.delete(socket)
      this.inactiveSockets.delete(socket)
      if (generation !== this.lifecycleGeneration || this.stopped) return
      this.handleOutgoingClose(peerId, socket, { info, index: fromIndex })
    }
    socket.on('open', () => {
      if (
        generation !== this.lifecycleGeneration ||
        this.stopped ||
        this.pendingOutgoing.get(peerId) !== socket
      ) {
        socket.terminate()
        return
      }
      this.onOutgoingOpen(peerId, socket)
    })
    socket.on('message', (raw) => {
      if (generation === this.lifecycleGeneration)
        this.handleMessage(socket, peerId, raw.toString())
    })
    socket.on('close', handleClose)
    socket.on('error', (error) => {
      if (!closed && generation === this.lifecycleGeneration && !this.stopped)
        this.reportConnectionFailure(peerId, target, 'transport', error)
      handleClose()
      socket.terminate()
    })
    this.waitForSocket(socket, {
      timeoutMs: LAN_CONNECTION_TIMEOUT_MS,
      phase: 'connect',
      target,
      peerId
    })
  }

  private createPeerSocket(url: string): WebSocket {
    return new WebSocket(url, { handshakeTimeout: LAN_CONNECTION_TIMEOUT_MS })
  }

  private onOutgoingOpen(peerId: string, socket: WebSocket): void {
    this.waitForSocket(socket, {
      timeoutMs: LAN_HELLO_TIMEOUT_MS,
      phase: 'hello',
      target: socket.url,
      peerId
    })
    this.sendHello(socket)
    if (!this.boundSockets.has(socket)) this.scheduleHelloRetry(socket)
  }

  private handleOutgoingClose(
    peerId: string,
    socket: WebSocket,
    attempt: { info: DiscoveredService; index: number }
  ): void {
    const pending = this.pendingOutgoing.get(peerId) === socket
    if (pending) this.pendingOutgoing.delete(peerId)
    if (this.connections.get(peerId) === socket) {
      this.handleSocketClose(peerId)
      return
    }
    if (!pending) return
    const nextIndex = this.discovered.get(peerId) === attempt.info ? attempt.index + 1 : 0
    this.connectToPeer(peerId, nextIndex)
  }

  private handleIncoming(socket: WebSocket): void {
    const generation = this.lifecycleGeneration
    this.sockets.add(socket)
    this.rememberPeerSocket(socket)
    this.waitForSocket(socket, {
      timeoutMs: LAN_HELLO_TIMEOUT_MS,
      phase: 'hello',
      target: INCOMING_TARGET
    })
    let boundPeerId: string | undefined
    socket.on('message', (raw) => {
      if (generation !== this.lifecycleGeneration || this.stopped) return
      const message = parseMessage(raw.toString())
      if (!message) return
      if (
        message.type === 'hello' &&
        (!isPeerId(message.peerId) || (boundPeerId !== undefined && message.peerId !== boundPeerId))
      ) {
        socket.close()
        return
      }
      if (message.type === 'hello') boundPeerId = message.peerId
      if (boundPeerId) this.handleMessage(socket, boundPeerId, raw.toString())
    })
    socket.on('error', (error) => {
      if (generation === this.lifecycleGeneration && !this.stopped)
        this.reportConnectionFailure(INCOMING_TARGET, INCOMING_TARGET, 'transport', error)
    })
    socket.on('close', () => {
      this.clearSocketTimers(socket)
      this.sockets.delete(socket)
      this.inactiveSockets.delete(socket)
      if (generation !== this.lifecycleGeneration || this.stopped) return
      if (boundPeerId && this.connections.get(boundPeerId) === socket)
        this.handleSocketClose(boundPeerId)
    })
  }

  private sendHello(
    socket: WebSocket,
    includeSnapshot = false,
    selection: Pick<HelloMessage, 'selectionChallenge' | 'selectionResponse'> = {}
  ): void {
    if (!this.options || !this.groupHash) return
    const payload = includeSnapshot ? encodePeerSnapshot(this.options.getSnapshot()) : undefined
    const peerId = this.boundSockets.get(socket)
    if (payload && (!peerId || !this.canExchangeGeminiQuota(socket, peerId))) {
      payload.antigravityGeminiQuota = undefined
    }
    const hello: HelloMessage = {
      type: 'hello',
      peerId: this.options.peerId,
      nickname: this.options.nickname,
      groupHash: this.groupHash,
      role: isTeamAdmin(this.options.group, this.adminDeviceAllowed()) ? 'admin' : 'member',
      activityVersion: ACTIVITY_PROTOCOL_VERSION,
      activityEnabled: this.options.activityEnabled === true,
      singleConnection: true,
      ...payload,
      ...selection
    }
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify(this.activityAuth.decorateHello(socket, this.options.group, hello))
      )
    }
  }

  private handleMessage(socket: WebSocket, peerId: string, raw: string): void {
    if (
      this.stopped ||
      !this.options ||
      socket.readyState !== WebSocket.OPEN ||
      this.inactiveSockets.has(socket)
    )
      return
    const message = parseMessage(raw)
    if (!message) return
    if (message.type === 'hello') {
      this.handlePeerHello(socket, peerId, message)
      return
    }
    if (this.boundSockets.get(socket) !== peerId || !this.acceptBoundSocket(peerId, socket)) return
    if (message.type === 'snapshot') {
      this.applyPeerSnapshot(
        peerId,
        undefined,
        this.readPeerSnapshot(message, socket, peerId),
        false
      )
      if (message.snapshot) this.confirmPeerSocket(peerId, socket)
    } else if (message.type === 'message') {
      this.options?.onMessage(message)
    } else if (message.type === 'reaction') {
      this.options?.onReaction(message)
    } else if (validateActivityMessage(message)) {
      this.receiveActivity(peerId, message, socket)
    }
  }

  private handlePeerHello(socket: WebSocket, peerId: string, message: HelloMessage): void {
    const options = this.options
    const active = this.connections.get(peerId)
    const wasVerified = this.activityAuth.isVerified(active, peerId)
    if (
      !options ||
      !this.groupHash ||
      message.groupHash !== this.groupHash ||
      message.peerId !== peerId ||
      !isPeerId(message.peerId)
    ) {
      socket.close()
      return
    }
    this.rememberPeerSocket(socket, peerId)
    if (!this.verifyPeerHello(socket, message, options, wasVerified)) return
    const verified = this.activityAuth.isVerified(socket, peerId)
    if (verified && message.singleConnection === true) this.singleConnectionSockets.add(socket)
    if (!this.selectPeerSocket(socket, active, options.peerId < peerId)) {
      if (active && this.singleConnectionSockets.has(socket)) {
        this.deactivatePeerSocket(peerId, active, socket)
        if (this.confirmedSockets.has(active)) this.probePeerSocket(peerId, active)
      } else {
        this.retirePeerSocket(socket)
      }
      return
    }
    if (!this.confirmIncomingSelection(socket, message, active)) return
    this.bindPeerHello(socket, message, active, wasVerified)
  }

  private bindPeerHello(
    socket: WebSocket,
    message: HelloMessage,
    active: WebSocket | undefined,
    wasVerified: boolean
  ): void {
    const { peerId } = message
    const verified = this.activityAuth.isVerified(socket, peerId)
    const alreadyBound = this.boundSockets.get(socket) === peerId
    this.boundSockets.set(socket, peerId)
    this.connections.set(peerId, socket)
    if (this.pendingOutgoing.get(peerId) === socket) this.pendingOutgoing.delete(peerId)
    if (!alreadyBound) this.clearSocketTimers(socket)
    this.clearReconnectTimer(peerId)
    this.connectionFailures.delete(peerId)
    this.completePeerSelection(peerId, socket, active, message.snapshot)
    const capabilityChanged = this.applyActivityCapabilities(message, verified)
    this.applyPeerSnapshot(
      message.peerId,
      message.nickname,
      this.readPeerSnapshot(message, socket, peerId),
      !alreadyBound || capabilityChanged || wasVerified !== verified
    )
    const request = message.selectionChallenge
    const selectionResponse =
      this.canExchangeGeminiQuota(socket, peerId) && isPeerId(request) ? request : undefined
    if (
      selectionResponse ||
      !alreadyBound ||
      (!wasVerified && verified) ||
      this.activityAuth.needsReply(socket)
    )
      this.sendHello(socket, true, { selectionResponse })
    if (!alreadyBound)
      logDiag(`lan peer connected target=${socket.url || INCOMING_TARGET} peers=${this.peers.size}`)
  }

  private confirmIncomingSelection(
    socket: WebSocket,
    message: HelloMessage,
    active: WebSocket | undefined
  ): boolean {
    if (
      this.outgoingSockets.has(socket) ||
      this.boundSockets.has(socket) ||
      !this.singleConnectionSockets.has(socket)
    )
      return true
    const pending = this.selectionChallenges.get(socket)
    const peer = this.peers.get(message.peerId)
    const nowMs = this.geminiQuotaNowMs()
    if (
      pending &&
      pending.active === active &&
      pending.peer === peer &&
      pending.validUntilMs > nowMs
    ) {
      if (!message.snapshot || message.selectionResponse !== pending.challenge) return false
      this.selectionChallenges.delete(socket)
      return true
    }
    // 旧连接上的完整 hello 只能证明对端曾经选中过它。入站选中前，请对端在当前连接上重新取值。
    const challenge = randomUUID()
    const activeQuota = getActiveGeminiQuota(peer?.antigravityGeminiQuota, nowMs)
    this.selectionChallenges.set(socket, {
      challenge,
      active,
      peer,
      validUntilMs: getGeminiQuotaExpiry(activeQuota)
    })
    this.sendHello(socket, false, { selectionChallenge: challenge })
    return false
  }

  private verifyPeerHello(
    socket: WebSocket,
    message: HelloMessage,
    options: StartOptions,
    wasVerified: boolean
  ): boolean {
    const requiresActivityAuth =
      message.activityVersion !== undefined ||
      message.activityNonce !== undefined ||
      message.activityProof !== undefined
    if (!requiresActivityAuth) {
      if (!wasVerified) return true
      socket.close()
      return false
    }
    const result = this.activityAuth.receiveHello(socket, options.group, options.peerId, message)
    if (result === 'invalid') socket.close()
    if (result === 'pending' && this.activityAuth.needsReply(socket)) this.sendHello(socket)
    return result === 'verified'
  }

  private hasConnectionAttempt(peerId: string): boolean {
    return this.connections.has(peerId) || this.pendingOutgoing.has(peerId)
  }

  private rememberPeerSocket(socket: WebSocket, peerId?: string): void {
    const identity = this.socketIdentities.get(socket)
    if (!identity) {
      this.socketIdentities.set(socket, { order: ++this.lastSocketOrder, peerId })
    } else if (peerId !== undefined) {
      identity.peerId = peerId
    }
  }

  private selectPeerSocket(
    candidate: WebSocket,
    active: WebSocket | undefined,
    preferOutgoing: boolean
  ): boolean {
    if (!active || active === candidate || active.readyState !== WebSocket.OPEN) return true
    const candidateSupportsSelection = this.singleConnectionSockets.has(candidate)
    const activeSupportsSelection = this.singleConnectionSockets.has(active)
    if (candidateSupportsSelection !== activeSupportsSelection) return candidateSupportsSelection
    if (!candidateSupportsSelection) return true
    const outgoing = this.outgoingSockets.has(candidate)
    // 双向竞争时，两端都选择较小成员 ID 的出站连接。同向只接受较新的重拨。
    if (outgoing !== this.outgoingSockets.has(active)) return outgoing === preferOutgoing
    return (
      (this.socketIdentities.get(candidate)?.order ?? 0) >
      (this.socketIdentities.get(active)?.order ?? 0)
    )
  }

  private acceptBoundSocket(peerId: string, socket: WebSocket): boolean {
    const active = this.connections.get(peerId)
    if (active === socket) return true
    if (
      this.singleConnectionSockets.has(socket) ||
      (active && this.singleConnectionSockets.has(active))
    )
      return false
    if (
      this.activityAuth.isVerified(active, peerId) &&
      !this.activityAuth.isVerified(socket, peerId)
    )
      return false
    // 旧客户端可能仍从另一条已绑定连接发送基础快照。
    this.connections.set(peerId, socket)
    return true
  }

  private completePeerSelection(
    peerId: string,
    socket: WebSocket,
    previous: WebSocket | undefined,
    snapshot: PeerSnapshot | undefined
  ): void {
    if (!this.singleConnectionSockets.has(socket)) return
    if (previous !== socket) this.retireEarlierHandshakes(peerId, socket)
    if (previous && previous !== socket) this.deactivatePeerSocket(peerId, socket, previous)
    if (snapshot) {
      this.confirmPeerSocket(peerId, socket)
    } else if (previous !== socket) {
      this.waitForSocket(socket, {
        timeoutMs: LAN_HELLO_TIMEOUT_MS,
        phase: 'snapshot',
        target: socket.url || INCOMING_TARGET,
        peerId,
        awaitingSnapshot: true
      })
    }
  }

  private retireEarlierHandshakes(peerId: string, active: WebSocket): void {
    const order = this.socketIdentities.get(active)?.order
    if (order === undefined) return
    for (const socket of this.sockets) {
      if (this.boundSockets.has(socket) || this.inactiveSockets.has(socket)) continue
      const identity = this.socketIdentities.get(socket)
      if (
        identity?.peerId === peerId &&
        identity.order < order &&
        this.outgoingSockets.has(socket) === this.outgoingSockets.has(active)
      )
        this.retirePeerSocket(socket)
    }
  }

  private confirmPeerSocket(peerId: string, socket: WebSocket): void {
    if (!this.singleConnectionSockets.has(socket) || this.confirmedSockets.has(socket)) return
    this.confirmedSockets.add(socket)
    this.clearSocketTimers(socket)
    this.closeInactiveSockets(peerId)
  }

  private deactivatePeerSocket(peerId: string, active: WebSocket, previous: WebSocket): void {
    if (this.pendingOutgoing.get(peerId) === previous) this.pendingOutgoing.delete(peerId)
    if (this.confirmedSockets.has(active)) {
      this.retirePeerSocket(previous)
      return
    }
    // 首份完整快照说明对端也已选中该连接。交接期间停止接收旧数据，暂时保留传输。
    this.boundSockets.delete(previous)
    this.clearSocketTimers(previous)
    this.inactiveSockets.set(previous, peerId)
  }

  private closeInactiveSockets(peerId: string): void {
    for (const [socket, owner] of this.inactiveSockets) {
      if (owner === peerId) this.retirePeerSocket(socket)
    }
  }

  private retirePeerSocket(socket: WebSocket): void {
    this.inactiveSockets.delete(socket)
    this.boundSockets.delete(socket)
    this.clearSocketTimers(socket)
    socket.terminate()
  }

  private probePeerSocket(peerId: string, socket: WebSocket): void {
    if (this.socketProbes.has(socket)) return
    const challenge = Buffer.from(randomUUID())
    const onPong = (data: Buffer): void => {
      if (data.equals(challenge)) this.clearSocketProbe(socket)
    }
    const timer = setTimeout(() => {
      this.clearSocketProbe(socket)
      if (this.connections.get(peerId) === socket) this.retirePeerSocket(socket)
    }, LAN_CONNECTION_TIMEOUT_MS)
    timer.unref()
    this.socketProbes.set(socket, { timer, onPong })
    socket.on('pong', onPong)
    socket.ping(challenge)
  }

  private clearSocketProbe(socket: WebSocket): void {
    const probe = this.socketProbes.get(socket)
    if (!probe) return
    this.socketProbes.delete(socket)
    clearTimeout(probe.timer)
    socket.off('pong', probe.onPong)
  }

  private canExchangeGeminiQuota(socket: WebSocket, peerId: string): boolean {
    return this.singleConnectionSockets.has(socket) && this.activityAuth.isVerified(socket, peerId)
  }

  private readPeerSnapshot(
    payload: PeerSnapshotPayload,
    socket: WebSocket,
    peerId: string
  ): PeerSnapshot | undefined {
    const { snapshot, antigravityGeminiQuota } = payload
    if (
      !snapshot ||
      antigravityGeminiQuota === undefined ||
      !this.canExchangeGeminiQuota(socket, peerId)
    )
      return snapshot
    // Gemini 独立校验，异常扩展不会丢弃其余合法的排行数据。
    return {
      ...snapshot,
      antigravityGeminiQuota: decodeAntigravityGeminiQuota(
        antigravityGeminiQuota,
        this.geminiQuotaNowMs()
      )
    }
  }

  private applyPeerSnapshot(
    peerId: string,
    nickname: string | undefined,
    snapshot: PeerSnapshot | undefined,
    forceNotify: boolean
  ): void {
    const existing = this.peers.get(peerId)
    // 昵称缺省时留空串,前端按 locale 显示本地化占位名;绝不用 'peer' 之类的字面量兜底,
    // 那会冒充真名出现在排行榜里,无法与成员实际设置的昵称区分
    const resolvedNickname =
      snapshot?.nickname ?? nickname ?? (snapshot ? '' : (existing?.nickname ?? ''))
    const now = new Date()
    const quotaNowMs = this.geminiQuotaNowMs()
    const entry: PeerEntry = {
      id: peerId,
      nickname: resolvedNickname,
      // 快照是"当前完整状态"的载体:字段缺失(序列化去掉 undefined)即表示对方当前无该数据,
      // 必须覆盖旧值,否则已消失的 5h/额度等会因 ?? 兜底永久残留;只有快照本身为空(hello 未带)才保留旧值
      authMode: snapshot ? snapshot.authMode : existing?.authMode,
      remainingPercent: snapshot ? snapshot.remainingPercent : existing?.remainingPercent,
      weeklyResetsAt: snapshot ? snapshot.weeklyResetsAt : existing?.weeklyResetsAt,
      resetCreditCount: snapshot ? snapshot.resetCreditCount : existing?.resetCreditCount,
      shortWindow: snapshot ? snapshot.shortWindow : existing?.shortWindow,
      longWindow: snapshot ? snapshot.longWindow : existing?.longWindow,
      antigravityGeminiQuota: getActiveGeminiQuota(
        snapshot ? snapshot.antigravityGeminiQuota : existing?.antigravityGeminiQuota,
        quotaNowMs
      ),
      tokenUsage: snapshot ? snapshot.tokenUsage : existing?.tokenUsage,
      costUsage: snapshot ? snapshot.costUsage : existing?.costUsage,
      tokenUsageByAgent: snapshot ? snapshot.tokenUsageByAgent : existing?.tokenUsageByAgent,
      appVersion: snapshot ? snapshot.appVersion : existing?.appVersion,
      updatedAt: now.toISOString()
    }
    this.peers.set(peerId, entry)
    if (forceNotify || shouldNotifyPeerSnapshot(existing, entry, quotaNowMs)) {
      this.emitPeersChange()
    } else if (
      getGeminiQuotaExpiry(existing?.antigravityGeminiQuota) !==
      getGeminiQuotaExpiry(entry.antigravityGeminiQuota)
    ) {
      this.syncGeminiQuotaExpiryTimer()
    }
  }

  private handleSocketClose(peerId: string): void {
    const removed = this.connections.delete(peerId)
    if (removed) this.closeInactiveSockets(peerId)
    if (removed && this.peers.delete(peerId)) {
      this.emitPeersChange()
      this.scheduleReconnect(peerId)
    }
  }

  private scheduleReconnect(peerId: string, delayMs = PEER_RECONNECT_DELAY_MS): void {
    if (
      this.stopped ||
      !this.options ||
      !this.groupHash ||
      !this.discovered.has(peerId) ||
      this.hasConnectionAttempt(peerId) ||
      this.reconnectTimers.has(peerId)
    )
      return
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(peerId)
      if (
        this.stopped ||
        !this.options ||
        !this.groupHash ||
        !this.discovered.has(peerId) ||
        this.hasConnectionAttempt(peerId)
      )
        return
      this.connectToPeer(peerId)
    }, delayMs)
    timer.unref()
    this.reconnectTimers.set(peerId, timer)
  }

  private clearReconnectTimer(peerId: string): void {
    const timer = this.reconnectTimers.get(peerId)
    if (timer) {
      clearTimeout(timer)
      this.reconnectTimers.delete(peerId)
    }
  }

  private scheduleHelloRetry(socket: WebSocket): void {
    const timer = setTimeout(() => {
      this.helloTimers.delete(socket)
      if (!this.stopped && socket.readyState === WebSocket.OPEN && !this.boundSockets.has(socket))
        this.sendHello(socket)
    }, HELLO_RETRY_DELAY_MS)
    timer.unref()
    this.helloTimers.set(socket, timer)
  }

  private waitForSocket(
    socket: WebSocket,
    options: {
      timeoutMs: number
      phase: string
      target: string
      peerId?: string
      awaitingSnapshot?: boolean
    }
  ): void {
    this.clearSocketTimers(socket)
    const timer = setTimeout(() => {
      this.connectionTimers.delete(socket)
      const ready = options.awaitingSnapshot
        ? this.confirmedSockets.has(socket)
        : this.boundSockets.has(socket)
      if (this.stopped || ready) return
      this.reportConnectionFailure(options.peerId ?? options.target, options.target, options.phase)
      socket.terminate()
    }, options.timeoutMs)
    timer.unref()
    this.connectionTimers.set(socket, timer)
  }

  private clearSocketTimers(socket: WebSocket): void {
    this.clearSocketProbe(socket)
    for (const timers of [this.helloTimers, this.connectionTimers]) {
      const timer = timers.get(socket)
      if (timer) clearTimeout(timer)
      timers.delete(socket)
    }
  }

  private reportConnectionFailure(
    peerId: string,
    target: string,
    phase: string,
    error?: unknown
  ): void {
    const message = error === undefined ? 'timeout' : formatDiagError(error)
    const key = `${phase}:${target}:${message}`
    const failures = this.connectionFailures.get(peerId) ?? new Set<string>()
    if (failures.has(key)) return
    failures.add(key)
    this.connectionFailures.set(peerId, failures)
    logDiag(`lan ${phase} failed target=${target} ${message}`)
  }

  private emitPeersChange(): void {
    if (this.stopped || !this.options) return
    for (const id of this.activityCapabilities.keys())
      if (!this.peers.has(id)) this.activityCapabilities.delete(id)
    this.syncGeminiQuotaExpiryTimer()
    this.options.onPeersChange(this.getPeers())
  }

  private syncGeminiQuotaExpiryTimer(): void {
    this.clearGeminiQuotaExpiryTimer()
    let expiry = Infinity
    for (const { antigravityGeminiQuota: quota } of this.peers.values()) {
      expiry = Math.min(expiry, getGeminiQuotaExpiry(quota))
    }
    if (expiry === Infinity) return
    const delay = Math.max(1, Math.min(MAX_TIMER_DELAY_MS, expiry - this.geminiQuotaNowMs()))
    this.geminiQuotaExpiryTimer = setTimeout(() => this.expireGeminiQuotas(), delay)
    this.geminiQuotaExpiryTimer.unref()
  }

  private clearGeminiQuotaExpiryTimer(): void {
    if (this.geminiQuotaExpiryTimer !== undefined) clearTimeout(this.geminiQuotaExpiryTimer)
    this.geminiQuotaExpiryTimer = undefined
  }
}

export function hashGroup(group: string): string {
  return createHash('sha256')
    .update(parseTeamIdentity(group).group)
    .digest('hex')
    .slice(0, GROUP_HASH_LENGTH)
}

function createGeminiQuotaClock(): () => number {
  // 固定一次时间基准，再按系统运行时长推进。休眠计入经过时间，校时不影响到期判断。
  const origin = Date.now() - Math.round(uptime() * 1_000)
  return () => origin + Math.round(uptime() * 1_000)
}

function getGeminiQuotaExpiry(quota: AntigravityGeminiQuota | undefined): number {
  return Math.min(quota?.['5h']?.validUntilMs ?? Infinity, quota?.['7d']?.validUntilMs ?? Infinity)
}

function shouldNotifyPeerSnapshot(
  previous: PeerEntry | undefined,
  entry: PeerEntry,
  nowMs: number
): boolean {
  if (!previous) return true
  const previousQuota = previous.antigravityGeminiQuota
  const quota = entry.antigravityGeminiQuota
  // 已到期后恢复的窗口要重新通知，期间其他成员的更新可能已将它隐藏。
  const renewed =
    previousQuota !== quota &&
    getGeminiQuotaExpiry(previousQuota) > nowMs &&
    isSameOrExtendedWindow(previousQuota?.['5h'], quota?.['5h']) &&
    isSameOrExtendedWindow(previousQuota?.['7d'], quota?.['7d'])
  return !isDeepStrictEqual(
    { ...previous, updatedAt: undefined },
    { ...entry, updatedAt: undefined, antigravityGeminiQuota: renewed ? previousQuota : quota }
  )
}

function isSameOrExtendedWindow(
  previous: AntigravityGeminiQuotaWindow | undefined,
  window: AntigravityGeminiQuotaWindow | undefined
): boolean {
  return (
    previous?.remainingPercent === window?.remainingPercent &&
    (previous?.validUntilMs ?? 0) <= (window?.validUntilMs ?? 0)
  )
}

// 响应来源必须在公告中才优先使用，避免公告里的虚拟地址挡在物理地址之前。
function sortServiceHosts(addresses?: string[], source?: string): string[] {
  const hosts = [...new Set(addresses ?? [])]
  const v4 = hosts.filter((address) => isIPv4(address))
  const v6 = hosts.filter((address) => isIPv6(address))
  if (source && v4.includes(source)) return [source, ...v4.filter((host) => host !== source), ...v6]
  return [...v4, ...v6]
}

// IPv6 地址在 URL 里必须用方括号包裹,否则 ws 库解析抛 Invalid URL
function formatWsHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function parseMessage(raw: string): PeerMessage | undefined {
  if (Buffer.byteLength(raw) > ACTIVITY_MAX_MESSAGE_BYTES) return undefined
  try {
    const message = JSON.parse(raw) as PeerMessage
    if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined
    if (message.type === 'hello' || message.type === 'snapshot') {
      if (message.snapshot !== undefined && !validatePeerSnapshot(message.snapshot))
        return undefined
      if (message.antigravityTokenUsage !== undefined) {
        const snapshot = mergeAntigravityTokenUsage(message.snapshot, message.antigravityTokenUsage)
        if (!snapshot) return undefined
        message.snapshot = snapshot
      }
    }
    if (message.type === 'hello' && typeof message.nickname !== 'string') return undefined
    return message
  } catch {
    return undefined
  }
}
