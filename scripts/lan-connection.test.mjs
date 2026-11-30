/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import {
  LanService,
  hashGroup,
  LAN_CONNECTION_TIMEOUT_MS,
  LAN_HELLO_TIMEOUT_MS,
  LAN_RETRY_DELAY_MS
} from '../src/main/services/lan.ts'
import { ActivityConnectionAuth } from '../src/main/services/lan-activity-auth.ts'

const SELF = '10000000-0000-4000-8000-000000000001'
const PEER = '10000000-0000-4000-8000-000000000002'
const GROUP = 'connection-test'
const GROUP_HASH = hashGroup(GROUP)
const BAD_ADDRESS = '169.254.99.2'
const GOOD_ADDRESS = '10.80.30.21'
const LOOPBACK_CLOCK_TOLERANCE_MS = 100
const ACTIVE_PROBE_TIMEOUT_MS = 5_000
const RECONNECT_DELAY_MS = 100

class FakeSocket extends EventEmitter {
  constructor(url) {
    super()
    this.url = url
    this.readyState = WebSocket.CONNECTING
    this.sent = []
    this.pings = []
    this.terminateCount = 0
  }
  open() {
    this.readyState = WebSocket.OPEN
    this.emit('open')
  }
  send(raw) {
    this.sent.push(JSON.parse(raw))
  }
  ping(data) {
    this.pings.push(data)
  }
  pong() {
    this.emit('pong', this.pings.at(-1) ?? Buffer.alloc(0))
  }
  message(value) {
    this.emit('message', Buffer.from(JSON.stringify(value)))
  }
  close() {
    this.terminate()
  }
  terminate() {
    if (this.readyState === WebSocket.CLOSED) return
    this.terminateCount++
    this.readyState = WebSocket.CLOSED
    this.emit('close')
  }
  fail() {
    this.emit('error', new Error('offline connection failure'))
    this.terminate()
  }
}

function advertisement(overrides = {}) {
  return {
    name: PEER,
    txt: { peerId: PEER, nick: '对端', groupHash: GROUP_HASH },
    addresses: [BAD_ADDRESS, GOOD_ADDRESS],
    port: 53000,
    ...overrides
  }
}

function setup(t, geminiQuotaNowMs) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const service = new LanService(undefined, geminiQuotaNowMs)
  const sockets = []
  service.options = {
    peerId: SELF,
    nickname: '本机',
    group: GROUP,
    getSnapshot: () => ({}),
    onPeersChange: () => undefined,
    onMessage: () => undefined,
    onReaction: () => undefined
  }
  service.groupHash = GROUP_HASH
  service.createPeerSocket = (url) => {
    const socket = new FakeSocket(url)
    sockets.push(socket)
    return socket
  }
  t.after(() => service.stop())
  return { service, sockets }
}

function legacyHello() {
  return { type: 'hello', peerId: PEER, nickname: '对端', groupHash: GROUP_HASH, snapshot: {} }
}

function attachIncoming(service) {
  const incoming = new FakeSocket('incoming')
  incoming.readyState = WebSocket.OPEN
  service.handleIncoming(incoming)
  return incoming
}

function challenge(socket, peerId = PEER) {
  const remoteAuth = new ActivityConnectionAuth()
  const remoteSocket = {}
  const hello = {
    ...legacyHello(),
    peerId,
    role: 'member',
    activityVersion: 1,
    activityEnabled: false,
    singleConnection: true
  }
  const sendHello = (fields = {}) => {
    socket.message(remoteAuth.decorateHello(remoteSocket, GROUP, { ...hello, ...fields }))
  }
  sendHello({ snapshot: undefined })
  assert.equal(remoteAuth.receiveHello(remoteSocket, GROUP, peerId, socket.sent.at(-1)), 'verified')
  return sendHello
}

function authenticate(socket, initial = {}) {
  const sendHello = challenge(socket, initial.peerId)
  const sentCount = socket.sent.length
  sendHello(initial)
  const selectionResponse = socket.sent.length > sentCount && socket.sent.at(-1).selectionChallenge
  if (selectionResponse)
    sendHello({ ...initial, snapshot: initial.snapshot ?? {}, selectionResponse })
  return sendHello
}

function wireQuota(remainingPercent) {
  return { '5h': { remainingPercent, validForMs: 120_000 } }
}

test('公告响应源在候选中时优先使用，不采纳名单外的来源', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ referer: { address: GOOD_ADDRESS } }))
  assert.equal(sockets[0].url, `ws://${GOOD_ADDRESS}:53000`)
  service.handleServiceUp(advertisement({ referer: { address: '10.80.99.99' } }))
  assert.deepEqual(service.discovered.get(PEER).hosts, [BAD_ADDRESS, GOOD_ADDRESS])
  assert.equal(sockets.length, 1)
})

test('首地址悬挂最多5秒，超时终止并尝试下一地址', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement())
  t.mock.timers.tick(LAN_CONNECTION_TIMEOUT_MS - 1)
  assert.equal(sockets.length, 1)
  t.mock.timers.tick(1)
  assert.equal(sockets[0].terminateCount, 1)
  assert.equal(sockets[1].url, `ws://${GOOD_ADDRESS}:53000`)
})

test('WebSocket打开但没有有效hello，10秒后关闭，不登记成员', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  const socket = sockets[0]
  socket.open()
  const remoteAuth = new ActivityConnectionAuth()
  socket.message(
    remoteAuth.decorateHello({}, GROUP, {
      ...legacyHello(),
      activityVersion: 1,
      role: 'member',
      activityEnabled: true
    })
  )
  assert.equal(service.getPeers().length, 0)
  t.mock.timers.tick(LAN_HELLO_TIMEOUT_MS - 1)
  assert.equal(socket.terminateCount, 0)
  t.mock.timers.tick(1)
  assert.equal(socket.terminateCount, 1)
  assert.equal(service.getPeers().length, 0)
})

test('入站连接也有握手上限，正常旧版握手会清理等待', (t) => {
  const { service } = setup(t)
  const silent = new FakeSocket('incoming-silent')
  silent.readyState = WebSocket.OPEN
  service.handleIncoming(silent)
  t.mock.timers.tick(LAN_HELLO_TIMEOUT_MS)
  assert.equal(silent.terminateCount, 1)
  const valid = new FakeSocket('incoming-valid')
  valid.readyState = WebSocket.OPEN
  service.handleIncoming(valid)
  valid.message(legacyHello())
  assert.equal(service.getPeers().length, 1)
  t.mock.timers.tick(LAN_HELLO_TIMEOUT_MS * 2)
  assert.equal(valid.terminateCount, 0)
})

test('全部地址失败保留候选，10秒主动重试，重复up不绕过重试间隔', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement())
  sockets[0].fail()
  sockets[1].fail()
  assert.equal(service.discovered.has(PEER), true)
  assert.equal(service.reconnectTimers.size, 1)
  service.handleServiceUp(advertisement())
  assert.equal(sockets.length, 2)
  t.mock.timers.tick(LAN_RETRY_DELAY_MS - 1)
  assert.equal(sockets.length, 2)
  t.mock.timers.tick(1)
  assert.equal(sockets[2].url, `ws://${BAD_ADDRESS}:53000`)
})

test('候选IP/端口变化不沿用旧索引，健康连接不被周期公告关闭', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement())
  service.handleServiceUp(advertisement({ addresses: ['10.80.40.21'], port: 53001 }))
  sockets[0].fail()
  assert.equal(sockets[1].url, 'ws://10.80.40.21:53001')
  sockets[1].open()
  sockets[1].message(legacyHello())
  service.handleServiceUp(advertisement({ addresses: ['10.80.50.21'], port: 53002 }))
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].terminateCount, 0)
  assert.equal(service.getPeers().length, 1)
  sockets[1].terminate()
  t.mock.timers.tick(100)
  assert.equal(sockets[2].url, 'ws://10.80.50.21:53002')
})

test('旧socket迟到close不清除新连接的等待计时器', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  const oldSocket = sockets[0]
  service.pendingOutgoing.delete(PEER)
  service.connectToPeer(PEER)
  assert.equal(sockets.length, 2)
  oldSocket.fail()
  assert.equal(service.pendingOutgoing.get(PEER), sockets[1])
  t.mock.timers.tick(LAN_CONNECTION_TIMEOUT_MS)
  assert.equal(sockets[1].terminateCount, 1)
  assert.equal(service.reconnectTimers.size, 1)
})

test('首选出站连接仍挂起时，已经认证的入站连接可以同步 Gemini', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  const pending = sockets[0]
  assert.equal(pending.readyState, WebSocket.CONNECTING)

  const incoming = attachIncoming(service)
  authenticate(incoming, { antigravityGeminiQuota: wireQuota(61) })
  assert.equal(service.connections.get(PEER), incoming)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 61)

  pending.fail()
  assert.equal(service.connections.get(PEER), incoming)
  assert.equal(service.pendingOutgoing.has(PEER), false)
})

test('同方向的新已认证连接可接管半开的旧连接，旧快照不再生效', (t) => {
  const { service } = setup(t)
  const halfOpen = attachIncoming(service)
  authenticate(halfOpen, { antigravityGeminiQuota: wireQuota(61) })
  assert.equal(service.connections.get(PEER), halfOpen)
  const replacement = attachIncoming(service)
  authenticate(replacement, { antigravityGeminiQuota: wireQuota(84) })
  assert.equal(service.connections.get(PEER), replacement)
  assert.equal(halfOpen.terminateCount, 1)

  halfOpen.message({ type: 'snapshot', snapshot: {}, antigravityGeminiQuota: wireQuota(61) })
  assert.equal(service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 84)
})

function completeNewerIncoming(t) {
  const { service } = setup(t)
  const older = attachIncoming(service)
  const finishOlder = challenge(older)
  const newer = attachIncoming(service)
  authenticate(newer)
  assert.equal(service.connections.get(PEER), newer)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota, undefined)
  return { service, older, newer, finishOlder }
}

test('同向旧候选的完整 hello 迟到时保持已完成的新连接和空榜', (t) => {
  const { service, older, newer, finishOlder } = completeNewerIncoming(t)
  finishOlder({ antigravityGeminiQuota: wireQuota(61) })
  assert.equal(older.terminateCount, 1)
  assert.equal(newer.terminateCount, 0)
  assert.equal(service.connections.get(PEER), newer)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota, undefined)
})

test('同向新连接关闭后，旧候选迟到的完整 hello 不会恢复成员或额度', (t) => {
  const { service, older, newer, finishOlder } = completeNewerIncoming(t)
  newer.terminate()
  assert.deepEqual(service.getPeers(), [])
  finishOlder({ antigravityGeminiQuota: wireQuota(61) })
  assert.equal(older.terminateCount, 1)
  assert.equal(service.connections.has(PEER), false)
  assert.deepEqual(service.getPeers(), [])
})

function recoverThroughReverseConnection(t, { geminiQuotaNowMs, activeQuota } = {}) {
  const { service, sockets } = setup(t, geminiQuotaNowMs)
  service.options.peerId = PEER
  const older = attachIncoming(service)
  const finishOlder = challenge(older, SELF)
  service.handleServiceUp(
    advertisement({
      name: SELF,
      txt: { peerId: SELF, nick: '对端', groupHash: GROUP_HASH },
      addresses: [GOOD_ADDRESS]
    })
  )
  const current = sockets[0]
  current.open()
  authenticate(current, { peerId: SELF, antigravityGeminiQuota: activeQuota })
  assert.equal(service.connections.get(SELF), current)
  assert.equal(
    service.getPeers()[0].antigravityGeminiQuota?.['5h']?.remainingPercent,
    activeQuota?.['5h']?.remainingPercent
  )
  return { service, current, older, finishOlder }
}

test('反向连接已同步空榜后，迟到的旧首选完整 hello 只能发起选择挑战', (t) => {
  const { service, current, older, finishOlder } = recoverThroughReverseConnection(t)
  finishOlder({ antigravityGeminiQuota: wireQuota(61) })

  const reply = older.sent.at(-1)
  assert.equal(typeof reply.selectionChallenge, 'string')
  assert.equal(reply.snapshot, undefined)
  assert.equal(reply.antigravityGeminiQuota, undefined)
  assert.equal(service.connections.get(SELF), current)
  assert.equal(current.terminateCount, 0)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota, undefined)
})

test('已验证对端的错误选择回执不能切换连接或恢复旧 Gemini 额度', (t) => {
  const { service, current, older, finishOlder } = recoverThroughReverseConnection(t)
  const antigravityGeminiQuota = wireQuota(61)
  finishOlder({ antigravityGeminiQuota })
  const challengeNonce = older.sent.at(-1).selectionChallenge
  const selectionResponse = '00000000-0000-4000-8000-000000000001'
  assert.equal(typeof challengeNonce, 'string')
  assert.notEqual(challengeNonce, selectionResponse)

  finishOlder({ antigravityGeminiQuota, selectionResponse })
  assert.equal(service.connections.get(SELF), current)
  assert.equal(current.terminateCount, 0)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota, undefined)
})

test('活动连接等待期间更新快照后，原选择回执须重新验证', (t) => {
  const { service, current, older, finishOlder } = recoverThroughReverseConnection(t)
  const antigravityGeminiQuota = wireQuota(61)
  finishOlder({ antigravityGeminiQuota })
  const selectionResponse = older.sent.at(-1).selectionChallenge
  assert.equal(typeof selectionResponse, 'string')

  current.message({ type: 'snapshot', snapshot: { nickname: '当前反向链路' } })
  finishOlder({ antigravityGeminiQuota, selectionResponse })

  const renewedChallenge = older.sent.at(-1).selectionChallenge
  assert.equal(typeof renewedChallenge, 'string')
  assert.notEqual(renewedChallenge, selectionResponse)
  assert.equal(service.connections.get(SELF), current)
  assert.equal(service.getPeers()[0].nickname, '当前反向链路')
  assert.equal(service.getPeers()[0].antigravityGeminiQuota, undefined)
})

function verifySelectionAfterActiveQuotaExpiry(t, timerRan) {
  const validForMs = 100
  let elapsedMs = 0
  const { service, current, older, finishOlder } = recoverThroughReverseConnection(t, {
    geminiQuotaNowMs: () => elapsedMs,
    activeQuota: { '5h': { remainingPercent: 84, validForMs } }
  })
  const antigravityGeminiQuota = wireQuota(61)
  finishOlder({ antigravityGeminiQuota })
  const selectionResponse = older.sent.at(-1).selectionChallenge
  assert.equal(typeof selectionResponse, 'string')
  const beforeExpiry = service.peers.get(SELF)

  elapsedMs += validForMs
  if (timerRan) t.mock.timers.tick(validForMs)
  assert.equal(service.peers.get(SELF) !== beforeExpiry, timerRan)
  finishOlder({ antigravityGeminiQuota, selectionResponse })

  const renewedChallenge = older.sent.at(-1).selectionChallenge
  assert.equal(typeof renewedChallenge, 'string')
  assert.notEqual(renewedChallenge, selectionResponse)
  assert.equal(service.connections.get(SELF), current)
  assert.equal(current.terminateCount, 0)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota, undefined)
}

test('活动连接额度到期且定时器已清理时，旧选择回执会收到新挑战', (t) => {
  verifySelectionAfterActiveQuotaExpiry(t, true)
})

test('活动连接额度到期而定时器尚未运行时，旧选择回执仍会收到新挑战', (t) => {
  verifySelectionAfterActiveQuotaExpiry(t, false)
})

function challengePreferredConnection(t) {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  const preferred = sockets[0]
  preferred.open()
  authenticate(preferred, { antigravityGeminiQuota: wireQuota(61) })
  const contender = attachIncoming(service)
  authenticate(contender, { antigravityGeminiQuota: wireQuota(84) })
  assert.equal(contender.terminateCount, 1)
  assert.equal(service.connections.get(PEER), preferred)
  assert.equal(preferred.pings.length, 1)
  return { service, sockets, preferred }
}

test('反向候选不抢占已同步的首选连接，首选返回 pong 后继续在线', (t) => {
  const { service, preferred } = challengePreferredConnection(t)
  preferred.pong()
  t.mock.timers.tick(ACTIVE_PROBE_TIMEOUT_MS)
  assert.equal(preferred.terminateCount, 0)
  assert.equal(service.connections.get(PEER), preferred)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 61)
})

test('反向候选触发验活，首选无 pong 超时后会重连', (t) => {
  const { service, sockets, preferred } = challengePreferredConnection(t)
  t.mock.timers.tick(ACTIVE_PROBE_TIMEOUT_MS - 1)
  assert.equal(preferred.terminateCount, 0)
  t.mock.timers.tick(1)
  assert.equal(preferred.terminateCount, 1)
  assert.equal(service.connections.has(PEER), false)
  t.mock.timers.tick(RECONNECT_DELAY_MS)
  const replacement = sockets[1]
  replacement.open()
  authenticate(replacement, { antigravityGeminiQuota: wireQuota(84) })
  assert.equal(service.connections.get(PEER), replacement)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 84)
})

test('首选连接只有口令证明时保留原连接，第一份完整 hello 到达后清理', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  const preferred = sockets[0]
  preferred.open()
  const previous = attachIncoming(service)
  const sendPreviousHello = authenticate(previous, { antigravityGeminiQuota: wireQuota(61) })

  const finishHello = authenticate(preferred, { snapshot: undefined })
  assert.equal(service.connections.get(PEER), preferred)
  sendPreviousHello({ antigravityGeminiQuota: wireQuota(97) })
  previous.message({ type: 'snapshot', snapshot: {}, antigravityGeminiQuota: wireQuota(98) })
  assert.equal(previous.terminateCount, 0)
  assert.equal(service.connections.get(PEER), preferred)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 61)
  finishHello({ snapshot: {}, antigravityGeminiQuota: wireQuota(84) })
  assert.equal(previous.terminateCount, 1)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 84)
})

test('首选还未收完整快照时保持后到的反向候选，首份普通快照到达后清理', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  const preferred = sockets[0]
  preferred.open()
  authenticate(preferred, { snapshot: undefined })
  const contender = attachIncoming(service)
  authenticate(contender, { antigravityGeminiQuota: wireQuota(61) })
  assert.equal(service.connections.get(PEER), preferred)
  assert.equal(contender.terminateCount, 0)
  assert.equal(preferred.pings.length, 0)

  preferred.message({ type: 'snapshot', snapshot: {}, antigravityGeminiQuota: wireQuota(84) })
  assert.equal(contender.terminateCount, 1)
  assert.equal(service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 84)
})

test('首选一直不发送完整快照时，确认超时释放保留的链路并重连', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  const preferred = sockets[0]
  preferred.open()
  const previous = attachIncoming(service)
  authenticate(previous, { antigravityGeminiQuota: wireQuota(61) })
  const finishHello = authenticate(preferred, { snapshot: undefined })

  t.mock.timers.tick(LAN_HELLO_TIMEOUT_MS - 1)
  assert.equal(preferred.terminateCount, 0)
  assert.equal(previous.terminateCount, 0)
  finishHello({ snapshot: undefined })
  t.mock.timers.tick(1)
  assert.equal(preferred.terminateCount, 1)
  assert.equal(previous.terminateCount, 1)
  assert.equal(service.getPeers().length, 0)

  t.mock.timers.tick(RECONNECT_DELAY_MS)
  assert.equal(service.pendingOutgoing.get(PEER), sockets[1])
})

test('停止后所有socket和计时器释放，旧事件不会再次建连', (t) => {
  const { service, sockets } = setup(t)
  service.handleServiceUp(advertisement({ addresses: [GOOD_ADDRESS] }))
  sockets[0].open()
  const incoming = new FakeSocket('incoming')
  incoming.readyState = WebSocket.OPEN
  service.handleIncoming(incoming)
  service.stop()
  assert.equal(sockets[0].terminateCount, 1)
  assert.equal(incoming.terminateCount, 1)
  assert.equal(service.connectionTimers.size, 0)
  assert.equal(service.helloTimers.size, 0)
  assert.equal(service.reconnectTimers.size, 0)
  t.mock.timers.tick(LAN_RETRY_DELAY_MS * 3)
  sockets[0].emit('open')
  sockets[0].message(legacyHello())
  assert.equal(sockets.length, 1)
  assert.equal(service.getPeers().length, 0)
})

test('地址导致WebSocket构造抛错时继续下一候选，不让发现回调结束进程', (t) => {
  const { service, sockets } = setup(t)
  const createSocket = service.createPeerSocket
  service.createPeerSocket = (url) => {
    if (url.includes('%')) throw new SyntaxError('Invalid URL')
    return createSocket(url)
  }
  assert.doesNotThrow(() =>
    service.handleServiceUp(
      advertisement({
        addresses: ['fe80::1%10', '2001:db8::2']
      })
    )
  )
  assert.equal(sockets[0].url, 'ws://[2001:db8::2]:53000')
})

function startLoopbackPeer(t, peerId, getSnapshot) {
  const service = new LanService()
  service.startDiscovery = () => undefined
  t.after(() => service.stop())
  service.start({
    peerId,
    nickname: peerId,
    group: GROUP,
    getSnapshot,
    onPeersChange: () => undefined,
    onMessage: () => undefined,
    onReaction: () => undefined
  })
  return service
}

function discoverLoopback(receiver, remote) {
  const { peerId, nickname } = remote.options
  receiver.handleServiceUp(
    advertisement({
      name: peerId,
      txt: { peerId, nick: nickname, groupHash: GROUP_HASH },
      addresses: ['127.0.0.1'],
      port: remote.httpServer.address().port
    })
  )
}

async function waitForLoopbackUpdate(predicate) {
  const deadline = Date.now() + 3_000
  while (!predicate() && Date.now() < deadline) await delay(10)
  assert.ok(predicate(), '未收到本机 WebSocket 排行更新')
}

async function verifySingleDiscoveryQuotaExchange(t, discoveredByGpt) {
  const validUntilMs = Date.now() + 60_000
  let geminiQuota = { '7d': { remainingPercent: 64, validUntilMs } }
  const gpt = startLoopbackPeer(t, SELF, () => ({
    authMode: 'chatgpt',
    longWindow: { label: '7d', remainingPercent: 42 }
  }))
  const gemini = startLoopbackPeer(t, PEER, () => ({
    authMode: 'api',
    antigravityGeminiQuota: geminiQuota
  }))
  await Promise.all([once(gpt.httpServer, 'listening'), once(gemini.httpServer, 'listening')])
  const connectStartedAt = Date.now()
  const [initiator, target] = discoveredByGpt ? [gpt, gemini] : [gemini, gpt]
  discoverLoopback(initiator, target)

  await waitForLoopbackUpdate(
    () => gpt.getPeers()[0]?.antigravityGeminiQuota && gemini.getPeers()[0]?.longWindow
  )
  const receivedWindow = gpt.getPeers()[0].antigravityGeminiQuota['7d']
  assert.equal(receivedWindow.remainingPercent, 64)
  assert.ok(receivedWindow.validUntilMs >= validUntilMs - LOOPBACK_CLOCK_TOLERANCE_MS)
  assert.ok(
    receivedWindow.validUntilMs <=
      validUntilMs + (Date.now() - connectStartedAt) + LOOPBACK_CLOCK_TOLERANCE_MS
  )
  assert.equal(gpt.getPeers()[0].longWindow, undefined)
  assert.equal(gemini.getPeers()[0].longWindow.remainingPercent, 42)
  assert.equal(gemini.getPeers()[0].antigravityGeminiQuota, undefined)

  geminiQuota = { '7d': { remainingPercent: 0, validUntilMs } }
  gemini.broadcastSnapshot()
  await waitForLoopbackUpdate(
    () => gpt.getPeers()[0]?.antigravityGeminiQuota?.['7d']?.remainingPercent === 0
  )
  geminiQuota = undefined
  gemini.broadcastSnapshot()
  await waitForLoopbackUpdate(() => gpt.getPeers()[0]?.antigravityGeminiQuota === undefined)
  assert.equal(gemini.getPeers()[0].longWindow.remainingPercent, 42)
}

test('GPT 单向发现并经真实 WebSocket 交换独立的 GPT 与 Gemini 额度', (t) => {
  return verifySingleDiscoveryQuotaExchange(t, true)
})

test('Gemini 单向发现并经真实 WebSocket 交换独立的 GPT 与 Gemini 额度', (t) => {
  return verifySingleDiscoveryQuotaExchange(t, false)
})

test('同组双向同时发现后只保留同一条连接，双方首份 Gemini 到达并可正常撤下', async (t) => {
  const validUntilMs = Date.now() + 60_000
  const firstQuota = { '5h': { remainingPercent: 53, validUntilMs } }
  let secondQuota = { '7d': { remainingPercent: 64, validUntilMs } }
  const first = startLoopbackPeer(t, SELF, () => ({
    authMode: 'api',
    antigravityGeminiQuota: firstQuota
  }))
  const second = startLoopbackPeer(t, PEER, () => ({
    authMode: 'api',
    antigravityGeminiQuota: secondQuota
  }))
  await Promise.all([once(first.httpServer, 'listening'), once(second.httpServer, 'listening')])
  discoverLoopback(first, second)
  discoverLoopback(second, first)

  await waitForLoopbackUpdate(
    () =>
      first.sockets.size === 1 &&
      second.sockets.size === 1 &&
      first.getPeers()[0]?.antigravityGeminiQuota?.['7d']?.remainingPercent === 64 &&
      second.getPeers()[0]?.antigravityGeminiQuota?.['5h']?.remainingPercent === 53
  )
  const firstSocket = first.connections.get(PEER)._socket
  const secondSocket = second.connections.get(SELF)._socket
  assert.equal(firstSocket.localPort, secondSocket.remotePort)
  assert.equal(firstSocket.remotePort, secondSocket.localPort)

  secondQuota = undefined
  second.broadcastSnapshot()
  await waitForLoopbackUpdate(() => first.getPeers()[0]?.antigravityGeminiQuota === undefined)
  assert.equal(first.getPeers().length, 1)
  assert.equal(second.getPeers()[0]?.antigravityGeminiQuota?.['5h']?.remainingPercent, 53)
})
