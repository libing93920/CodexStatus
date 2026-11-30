/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocket } from 'ws'
import { LanService, hashGroup } from '../src/main/services/lan.ts'
import { ActivityConnectionAuth } from '../src/main/services/lan-activity-auth.ts'
import { validatePeerSnapshot } from '../src/main/services/lan-peer-snapshot.ts'
import { setDiagDirectory } from '../src/main/services/diag-log.ts'

const SCRATCH_DIRECTORY = process.env.PI_SCRATCH_DIR
assert.ok(SCRATCH_DIRECTORY, '请通过 scripts/run-with-test-scratch.mjs 运行测试')
setDiagDirectory(join(SCRATCH_DIRECTORY, 'lan-peer-notifications'))

const SELF = '10000000-0000-4000-8000-000000000001'
const PEER = '10000000-0000-4000-8000-000000000002'
const VERIFIED_PEER = '10000000-0000-4000-8000-000000000003'
const GROUP = 'peer-notification-test'
const GROUP_HASH = hashGroup(GROUP)
const DEEP_SNAPSHOT_DEPTH = 1_200

function setup(t, geminiQuotaNowMs = () => Date.now()) {
  const service = new LanService(() => true, geminiQuotaNowMs)
  const notifications = []
  service.options = {
    peerId: SELF,
    nickname: '本机',
    group: `${GROUP}GM`,
    activityEnabled: true,
    getSnapshot: () => ({}),
    onPeersChange: (peers) => notifications.push(peers),
    onMessage: () => undefined,
    onReaction: () => undefined
  }
  service.groupHash = GROUP_HASH
  const socket = {
    readyState: WebSocket.OPEN,
    sent: [],
    send(raw) {
      this.sent.push(JSON.parse(raw))
    },
    close() {
      this.readyState = WebSocket.CLOSED
    },
    terminate() {
      this.close()
    }
  }
  t.after(() => service.stop())
  return { service, socket, notifications }
}

function snapshot() {
  return {
    nickname: '成员',
    authMode: 'chatgpt',
    remainingPercent: 50,
    weeklyResetsAt: '2026-10-19T00:00:00Z',
    resetCreditCount: 1,
    shortWindow: { label: '5h', remainingPercent: 50 },
    longWindow: { label: '7d', remainingPercent: 80 },
    tokenUsage: { '1d': 2, '7d': 3 },
    costUsage: { '1d': 1, '7d': 2 },
    tokenUsageByAgent: { '1d': { codex: 2, claude: 1 } },
    appVersion: '1.3.26'
  }
}

function hello(overrides = {}) {
  return {
    type: 'hello',
    peerId: PEER,
    nickname: '成员',
    groupHash: GROUP_HASH,
    snapshot: snapshot(),
    ...overrides
  }
}

function send(fixture, message) {
  fixture.service.handleMessage(fixture.socket, fixture.peerId ?? PEER, JSON.stringify(message))
}

function deepSnapshotMessage() {
  const nested = '{"x":'.repeat(DEEP_SNAPSHOT_DEPTH) + '0' + '}'.repeat(DEEP_SNAPSHOT_DEPTH)
  return '{"type":"snapshot","snapshot":{"nickname":"成员","tokenUsage":{"1d":' + nested + '}}}'
}

function authenticate(fixture, { singleConnection = true, ...initial } = {}) {
  const remote = new ActivityConnectionAuth()
  const remoteSocket = {}
  const peerId = fixture.peerId ?? PEER
  const header = {
    peerId,
    role: 'member',
    activityVersion: 1,
    activityEnabled: initial.activityEnabled ?? true,
    ...(singleConnection && { singleConnection: true })
  }
  send(fixture, remote.decorateHello(remoteSocket, GROUP, hello(header)))
  assert.equal(fixture.socket.sent.at(-1).antigravityGeminiQuota, undefined)
  assert.equal(
    remote.receiveHello(remoteSocket, GROUP, peerId, fixture.socket.sent.at(-1)),
    'verified'
  )
  const sendHello = (update) =>
    send(fixture, remote.decorateHello(remoteSocket, GROUP, hello({ ...header, ...update })))
  const sentCount = fixture.socket.sent.length
  sendHello(initial)
  const selectionResponse =
    fixture.socket.sent.length > sentCount && fixture.socket.sent.at(-1).selectionChallenge
  if (selectionResponse)
    sendHello({ ...initial, snapshot: initial.snapshot ?? snapshot(), selectionResponse })
  return sendHello
}

test('相同快照仅更新接收时间，嵌套对象属性顺序不同不重复通知', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-14T08:00:00Z') })
  const fixture = setup(t)
  send(fixture, hello())
  assert.equal(fixture.notifications.length, 1)
  const receivedAt = fixture.service.getPeers()[0].updatedAt
  t.mock.timers.tick(1_000)
  const reordered = snapshot()
  reordered.shortWindow = { remainingPercent: 50, label: '5h' }
  reordered.tokenUsage = { '7d': 3, '1d': 2 }
  reordered.tokenUsageByAgent = { '1d': { claude: 1, codex: 2 } }
  send(fixture, { type: 'snapshot', snapshot: reordered })
  send(fixture, hello())
  assert.equal(fixture.notifications.length, 1)
  assert.notEqual(fixture.service.getPeers()[0].updatedAt, receivedAt)
})

test('成员业务字段变化和完整快照删除字段都会通知，旧数据不残留', (t) => {
  const fixture = setup(t)
  send(fixture, hello())
  const updates = [
    { nickname: '改名' },
    { authMode: 'api' },
    { remainingPercent: 40 },
    { weeklyResetsAt: '2026-10-20T00:00:00Z' },
    { resetCreditCount: 2 },
    { shortWindow: { label: '5h', remainingPercent: 40 } },
    { longWindow: { label: '7d', remainingPercent: 70 } },
    { tokenUsage: { '1d': 8, '7d': 9 } },
    { costUsage: { '1d': 8 } },
    { tokenUsageByAgent: { '1d': { codex: 3, claude: 1 } } },
    { appVersion: '1.3.27' }
  ]
  for (const update of updates) {
    const count = fixture.notifications.length
    send(fixture, { type: 'snapshot', snapshot: { ...snapshot(), ...update } })
    assert.equal(fixture.notifications.length, count + 1)
  }
  const count = fixture.notifications.length
  send(fixture, { type: 'snapshot', snapshot: { nickname: '成员' } })
  assert.equal(fixture.notifications.length, count + 1)
  const peer = fixture.service.getPeers()[0]
  assert.equal(peer.shortWindow, undefined)
  assert.equal(peer.tokenUsage, undefined)
  assert.equal(peer.appVersion, undefined)
})

test('业务内容相同时已认证活动能力和角色变化仍立即通知并更新权限', (t) => {
  const fixture = setup(t)
  const changeHello = authenticate(fixture)
  const initialCount = fixture.notifications.length
  changeHello({})
  assert.equal(fixture.notifications.length, initialCount)
  assert.equal(fixture.service.getPeers()[0].activitySupported, true)
  changeHello({ activityEnabled: false })
  assert.equal(fixture.notifications.length, initialCount + 1)
  assert.equal(fixture.service.getPeers()[0].activityEnabled, false)
  changeHello({ role: 'admin' })
  assert.equal(fixture.notifications.length, initialCount + 2)
  assert.deepEqual(fixture.service.getActivityAdminIds(), [PEER])
  changeHello({ role: 'member' })
  assert.equal(fixture.notifications.length, initialCount + 3)
  assert.deepEqual(fixture.service.getActivityAdminIds(), [])
})

test('缺少昵称的完整快照会清空旧昵称，未携带快照的握手保留现有数据', (t) => {
  const fixture = setup(t)
  send(fixture, hello())
  send(fixture, hello({ snapshot: undefined }))
  assert.equal(fixture.notifications.length, 1)
  assert.equal(fixture.service.getPeers()[0].nickname, '成员')
  assert.equal(fixture.service.getPeers()[0].remainingPercent, 50)

  send(fixture, { type: 'snapshot', snapshot: {} })
  assert.equal(fixture.notifications.length, 2)
  assert.equal(fixture.service.getPeers()[0].nickname, '')
  send(fixture, { type: 'snapshot', snapshot: {} })
  assert.equal(fixture.notifications.length, 2)
})

test('成员离线及重连不能被相同快照去重吞掉', (t) => {
  const fixture = setup(t)
  send(fixture, hello())
  fixture.service.handleSocketClose(PEER)
  assert.equal(fixture.notifications.length, 2)
  assert.deepEqual(fixture.notifications[1], [])
  send(fixture, hello())
  assert.equal(fixture.notifications.length, 3)
  assert.equal(fixture.service.getPeers()[0].id, PEER)
})

test('生产入站回调拒绝深层异常快照，不抛错、不覆盖缓存，后续正常快照仍生效', (t) => {
  const fixture = setup(t)
  fixture.socket = Object.assign(new EventEmitter(), fixture.socket)
  fixture.service.handleIncoming(fixture.socket)
  fixture.socket.emit('message', Buffer.from(JSON.stringify(hello())))
  const before = fixture.service.getPeers()
  const raw = Buffer.from(deepSnapshotMessage())
  assert.doesNotThrow(() => {
    fixture.socket.emit('message', raw)
    fixture.socket.emit('message', raw)
  })
  assert.deepEqual(fixture.service.getPeers(), before)
  assert.equal(fixture.notifications.length, 1)
  fixture.socket.emit(
    'message',
    Buffer.from(
      JSON.stringify({ type: 'snapshot', snapshot: { ...snapshot(), remainingPercent: 40 } })
    )
  )
  assert.equal(fixture.service.getPeers()[0].remainingPercent, 40)
  assert.equal(fixture.notifications.length, 2)
})

test('快照容器和已知字段必须符合固定结构，非法字段不会覆盖现有数据', (t) => {
  const fixture = setup(t)
  send(fixture, hello())
  const before = fixture.service.getPeers()
  const invalid = [
    null,
    [],
    1,
    'invalid',
    { nickname: {} },
    { authMode: 'invalid' },
    { remainingPercent: Number.POSITIVE_INFINITY },
    { weeklyResetsAt: {} },
    { resetCreditCount: '1' },
    { appVersion: {} },
    { shortWindow: { label: {} } },
    { shortWindow: { label: '5h', remainingPercent: '50' } },
    { longWindow: { label: '7d', unexpected: {} } },
    { tokenUsage: { '1d': {} } },
    { tokenUsage: { '1h': 1 } },
    { costUsage: [] },
    { tokenUsageByAgent: { '1d': { codex: {} } } },
    { tokenUsageByAgent: { '1d': { unexpected: 1 } } },
    { tokenUsageByAgent: { '31d': { codex: 1 } } },
    { unexpected: {} }
  ]
  for (const value of invalid) {
    send(fixture, { type: 'snapshot', snapshot: value })
    assert.deepEqual(fixture.service.getPeers(), before)
    assert.equal(fixture.notifications.length, 1)
  }
})

test('携带非法快照或非字符串昵称的Hello不登记身份和发送握手', (t) => {
  for (const value of [hello({ snapshot: [] }), hello({ nickname: {} })]) {
    const fixture = setup(t)
    send(fixture, value)
    assert.deepEqual(fixture.service.getPeers(), [])
    assert.deepEqual(fixture.socket.sent, [])
  }
})

test('已认证Hello中的非法快照不能改变活动能力，后续有效角色变更正常生效', (t) => {
  const fixture = setup(t)
  const changeHello = authenticate(fixture)
  const before = fixture.service.getPeers()
  const count = fixture.notifications.length
  changeHello({ role: 'admin', snapshot: { tokenUsage: { '1d': {} } } })
  assert.deepEqual(fixture.service.getPeers(), before)
  assert.deepEqual(fixture.service.getActivityAdminIds(), [])
  assert.equal(fixture.notifications.length, count)
  changeHello({ role: 'admin' })
  assert.deepEqual(fixture.service.getActivityAdminIds(), [PEER])
  assert.equal(fixture.notifications.length, count + 1)
})

test('合法零值、空昵称和部分用量映射不会被结构验证过滤', (t) => {
  const fixture = setup(t)
  const value = {
    nickname: '',
    authMode: 'none',
    remainingPercent: 0,
    weeklyResetsAt: '',
    resetCreditCount: 0,
    shortWindow: { label: '5h' },
    longWindow: { label: '7d', remainingPercent: 0 },
    tokenUsage: { '1d': 0, '7d': 0, '30d': 0 },
    costUsage: { '1d': 0 },
    tokenUsageByAgent: { '1d': { codex: 0, claude: 0, opencode: 0 }, '7d': {} },
    appVersion: ''
  }
  send(fixture, hello({ snapshot: value }))
  const received = fixture.service.getPeers()[0]
  assert.equal(received.nickname, '')
  assert.equal(received.authMode, 'none')
  assert.equal(received.remainingPercent, 0)
  assert.equal(received.resetCreditCount, 0)
  assert.deepEqual(received.shortWindow, { label: '5h' })
  assert.deepEqual(received.longWindow, { label: '7d', remainingPercent: 0 })
  assert.deepEqual(received.tokenUsage, value.tokenUsage)
  assert.deepEqual(received.costUsage, value.costUsage)
  assert.deepEqual(received.tokenUsageByAgent, value.tokenUsageByAgent)
})

test('Antigravity 用量在握手和广播中保留旧版快照，新版接收后计入总量', (t) => {
  const fixture = setup(t)
  const legacy = {
    ...snapshot(),
    tokenUsage: { '1d': 5, '7d': 12 },
    tokenUsageByAgent: { '1d': { codex: 5 }, '7d': { codex: 9, opencode: 3 } }
  }
  const current = {
    ...legacy,
    tokenUsage: { '1d': 25, '7d': 52 },
    tokenUsageByAgent: {
      '1d': { ...legacy.tokenUsageByAgent['1d'], antigravity: 20 },
      '7d': { ...legacy.tokenUsageByAgent['7d'], antigravity: 40 }
    }
  }
  fixture.service.options.getSnapshot = () => current
  send(fixture, hello({ snapshot: legacy }))
  const reply = fixture.socket.sent.at(-1)
  assert.equal(reply.type, 'hello')
  assert.equal(validatePeerSnapshot(reply.snapshot), true)
  assert.deepEqual(reply.snapshot, legacy)
  assert.deepEqual(reply.antigravityTokenUsage, { '1d': 20, '7d': 40 })

  send(
    fixture,
    hello({ snapshot: reply.snapshot, antigravityTokenUsage: reply.antigravityTokenUsage })
  )
  assert.deepEqual(fixture.service.getPeers()[0].tokenUsage, current.tokenUsage)
  assert.deepEqual(fixture.service.getPeers()[0].tokenUsageByAgent, current.tokenUsageByAgent)
  assert.deepEqual(fixture.service.getPeers()[0].costUsage, legacy.costUsage)

  fixture.service.broadcastSnapshot()
  const broadcast = fixture.socket.sent.at(-1)
  assert.equal(broadcast.type, 'snapshot')
  assert.deepEqual(broadcast.snapshot, legacy)
  assert.deepEqual(broadcast.antigravityTokenUsage, reply.antigravityTokenUsage)
  send(fixture, { type: 'snapshot', snapshot: legacy })
  assert.deepEqual(fixture.service.getPeers()[0].tokenUsageByAgent, legacy.tokenUsageByAgent)
})

test('无效的 Antigravity 汇总扩展不能替换当前团队排行数据', (t) => {
  const fixture = setup(t)
  send(fixture, hello())
  const before = fixture.service.getPeers()
  for (const extension of [{ '1d': -1 }, { '1d': 0.5 }, { '7d': '1' }, { '31d': 1 }, []]) {
    send(fixture, {
      type: 'snapshot',
      snapshot: { nickname: '新名字' },
      antigravityTokenUsage: extension
    })
    assert.deepEqual(fixture.service.getPeers(), before)
  }
})

test('超出安全整数的 Antigravity 总量不会阻断基础快照', (t) => {
  const fixture = setup(t)
  fixture.service.options.getSnapshot = () => ({
    nickname: '本机',
    tokenUsage: { '1d': Number.MAX_SAFE_INTEGER + 2, '7d': 42 },
    tokenUsageByAgent: {
      '1d': { codex: 2, antigravity: Number.MAX_SAFE_INTEGER },
      '7d': { antigravity: 42 }
    }
  })
  send(fixture, hello())
  const reply = fixture.socket.sent.at(-1)
  assert.deepEqual(reply.snapshot.tokenUsage, { '1d': 2, '7d': 0 })
  assert.deepEqual(reply.antigravityTokenUsage, { '7d': 42 })

  const before = fixture.service.getPeers()
  send(fixture, {
    type: 'snapshot',
    snapshot: { tokenUsage: { '1d': 2 } },
    antigravityTokenUsage: { '1d': Number.MAX_SAFE_INTEGER }
  })
  assert.deepEqual(fixture.service.getPeers(), before)
})

test('未验证的旧版连接只收发原 GPT 和 Token 快照，Gemini 双向隔离', (t) => {
  const fixture = setup(t)
  const validForMs = 120_000
  const wireGemini = { '5h': { remainingPercent: 12, validForMs } }
  fixture.service.options.getSnapshot = () => ({
    ...snapshot(),
    antigravityGeminiQuota: {
      '5h': { remainingPercent: 12, validUntilMs: Date.now() + validForMs }
    },
    tokenUsage: { '1d': 22 },
    tokenUsageByAgent: { '1d': { codex: 2, antigravity: 20 } }
  })

  send(fixture, hello({ antigravityGeminiQuota: wireGemini, antigravityTokenUsage: { '1d': 3 } }))
  let peer = fixture.service.getPeers()[0]
  assert.equal(peer.antigravityGeminiQuota, undefined)
  assert.equal(peer.remainingPercent, 50)
  assert.equal(peer.tokenUsage['1d'], 5)
  const reply = fixture.socket.sent.at(-1)
  const verified = { ...fixture, socket: { ...fixture.socket, sent: [] }, peerId: VERIFIED_PEER }
  authenticate(verified)
  fixture.service.broadcastSnapshot()
  const broadcast = fixture.socket.sent.at(-1)
  assert.equal(verified.socket.sent.at(-1).antigravityGeminiQuota?.['5h']?.remainingPercent, 12)
  assert.equal(reply.type, 'hello')
  assert.equal(broadcast.type, 'snapshot')
  for (const packet of [reply, broadcast]) {
    assert.equal(packet.antigravityGeminiQuota, undefined)
    assert.equal(validatePeerSnapshot(packet.snapshot), true)
    assert.equal(packet.snapshot.remainingPercent, 50)
    assert.deepEqual(packet.snapshot.tokenUsageByAgent, { '1d': { codex: 2 } })
    assert.deepEqual(packet.antigravityTokenUsage, { '1d': 20 })
  }

  send(fixture, {
    type: 'snapshot',
    snapshot: { authMode: 'chatgpt', remainingPercent: 37, tokenUsage: { '1d': 8 } },
    antigravityGeminiQuota: wireGemini
  })
  peer = fixture.service.getPeers()[0]
  assert.equal(peer.antigravityGeminiQuota, undefined)
  assert.equal(peer.remainingPercent, 37)
  assert.equal(peer.tokenUsage['1d'], 8)
})

test('无单连接能力的已认证旧版仍交换活动、GPT 与 Token，不交换 Gemini', (t) => {
  const fixture = setup(t)
  const antigravityGeminiQuota = { '5h': { remainingPercent: 64, validForMs: 120_000 } }
  fixture.service.options.getSnapshot = () => ({
    ...snapshot(),
    antigravityGeminiQuota: {
      '5h': { remainingPercent: 62, validUntilMs: Date.now() + 120_000 }
    }
  })
  authenticate(fixture, { singleConnection: false, antigravityGeminiQuota })
  assert.equal(fixture.service.getPeers()[0].activitySupported, true)
  assert.equal(fixture.service.getPeers()[0].antigravityGeminiQuota, undefined)
  for (const packet of fixture.socket.sent) assert.equal(packet.antigravityGeminiQuota, undefined)

  send(fixture, {
    type: 'snapshot',
    snapshot: { authMode: 'chatgpt', remainingPercent: 73, tokenUsage: { '1d': 8 } },
    antigravityGeminiQuota
  })
  const peer = fixture.service.getPeers()[0]
  assert.equal(peer.antigravityGeminiQuota, undefined)
  assert.equal(peer.remainingPercent, 73)
  assert.equal(peer.tokenUsage['1d'], 8)
  fixture.service.broadcastSnapshot()
  const broadcast = fixture.socket.sent.at(-1)
  assert.equal(broadcast.antigravityGeminiQuota, undefined)
  assert.equal(broadcast.snapshot.remainingPercent, 50)
  assert.deepEqual(broadcast.snapshot.tokenUsage, snapshot().tokenUsage)
})

test('同一成员的旧连接迟到快照不会覆盖已验证连接与 Gemini 额度', (t) => {
  const legacy = setup(t)
  send(legacy, hello())
  assert.equal(legacy.service.connections.get(PEER), legacy.socket)

  const verified = { ...legacy, socket: { ...legacy.socket, sent: [] } }
  const antigravityGeminiQuota = { '5h': { remainingPercent: 72, validForMs: 120_000 } }
  authenticate(verified, { antigravityGeminiQuota })
  assert.equal(legacy.service.connections.get(PEER), verified.socket)
  const before = legacy.service.getPeers()
  assert.equal(before[0].antigravityGeminiQuota['5h'].remainingPercent, 72)
  const notifications = legacy.notifications.length

  send(legacy, { type: 'snapshot', snapshot: { remainingPercent: 15 } })
  assert.equal(legacy.service.connections.get(PEER), verified.socket)
  assert.deepEqual(legacy.service.getPeers(), before)
  assert.equal(legacy.notifications.length, notifications)

  send(verified, {
    type: 'snapshot',
    snapshot: snapshot(),
    antigravityGeminiQuota: { '5h': { remainingPercent: 0, validForMs: 120_000 } }
  })
  assert.equal(legacy.service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 0)
})

test('同一成员先前已认证的重复连接不能恢复刚撤下的 Gemini 额度', (t) => {
  const first = setup(t)
  const second = { ...first, socket: { ...first.socket, sent: [] } }
  const antigravityGeminiQuota = { '7d': { remainingPercent: 84, validForMs: 120_000 } }
  authenticate(first, { antigravityGeminiQuota })
  authenticate(second, { antigravityGeminiQuota })
  const activeSocket = first.service.connections.get(PEER)
  const [active, duplicate] = activeSocket === first.socket ? [first, second] : [second, first]
  assert.equal(active.service.activityAuth.isVerified(active.socket, PEER), true)
  assert.equal(duplicate.service.activityAuth.isVerified(duplicate.socket, PEER), true)
  assert.equal(first.service.getPeers()[0].antigravityGeminiQuota['7d'].remainingPercent, 84)

  send(active, { type: 'snapshot', snapshot: snapshot() })
  assert.equal(first.service.getPeers()[0].antigravityGeminiQuota, undefined)
  const notifications = first.notifications.length
  send(duplicate, { type: 'snapshot', snapshot: snapshot(), antigravityGeminiQuota })
  assert.equal(first.service.connections.get(PEER), activeSocket)
  assert.equal(first.service.getPeers()[0].antigravityGeminiQuota, undefined)
  assert.equal(first.notifications.length, notifications)
})

test('已验证连接可握手和广播 Gemini 额度，并保留 GPT 与 Antigravity Token', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-29T00:00:00Z') })
  const fixture = setup(t)
  const antigravityGeminiQuota = {
    '5h': { remainingPercent: 0, validUntilMs: Date.now() + 60_000 },
    '7d': { remainingPercent: 90, validUntilMs: Date.now() + 120_000 }
  }
  const wireGemini = {
    '5h': { remainingPercent: 0, validForMs: 60_000 },
    '7d': { remainingPercent: 90, validForMs: 120_000 }
  }
  const legacySnapshot = {
    ...snapshot(),
    tokenUsage: { '1d': 2 },
    tokenUsageByAgent: { '1d': { codex: 2 } }
  }
  fixture.service.options.getSnapshot = () => ({
    ...legacySnapshot,
    antigravityGeminiQuota,
    tokenUsage: { '1d': 22 },
    tokenUsageByAgent: { '1d': { codex: 2, antigravity: 20 } }
  })

  const changeHello = authenticate(fixture, {
    snapshot: legacySnapshot,
    antigravityGeminiQuota: wireGemini,
    activityEnabled: false
  })
  assert.deepEqual(fixture.service.getPeers()[0].antigravityGeminiQuota, antigravityGeminiQuota)
  const reply = fixture.socket.sent.at(-1)
  assert.equal(reply.type, 'hello')
  fixture.service.broadcastSnapshot()
  const broadcast = fixture.socket.sent.at(-1)
  assert.equal(broadcast.type, 'snapshot')
  for (const packet of [reply, broadcast]) {
    assert.equal(validatePeerSnapshot(packet.snapshot), true)
    assert.deepEqual(packet.snapshot, legacySnapshot)
    assert.deepEqual(packet.antigravityGeminiQuota, wireGemini)
    assert.deepEqual(packet.antigravityTokenUsage, { '1d': 20 })
  }

  send(fixture, broadcast)
  let peer = fixture.service.getPeers()[0]
  assert.deepEqual(peer.antigravityGeminiQuota, antigravityGeminiQuota)
  assert.deepEqual(peer.tokenUsage, { '1d': 22 })
  assert.equal(peer.remainingPercent, legacySnapshot.remainingPercent)
  changeHello({ snapshot: undefined })
  assert.deepEqual(fixture.service.getPeers()[0].antigravityGeminiQuota, antigravityGeminiQuota)

  send(fixture, { type: 'snapshot', snapshot: legacySnapshot })
  peer = fixture.service.getPeers()[0]
  assert.equal(peer.antigravityGeminiQuota, undefined)
  assert.deepEqual(peer.tokenUsage, legacySnapshot.tokenUsage)
  assert.equal(peer.remainingPercent, legacySnapshot.remainingPercent)
})

test('坏 Gemini 扩展不能污染额度，也不阻断 GPT 和 Token 更新', (t) => {
  const fixture = setup(t)
  const validWindow = { remainingPercent: 75.4, validForMs: 120_000 }
  const changeHello = authenticate(fixture)
  for (const extension of [
    [],
    { '30d': validWindow },
    { '5h': { ...validWindow, model: 'Claude' } },
    { '5h': { ...validWindow, remainingPercent: -1 } },
    { '5h': { ...validWindow, remainingPercent: 101 } },
    { '5h': { ...validWindow, remainingPercent: 99.94 } },
    { '5h': { ...validWindow, remainingPercent: '50' } },
    { '5h': { ...validWindow, validForMs: 0 } },
    { '5h': { ...validWindow, validForMs: 0.5 } },
    { '5h': { ...validWindow, validForMs: Number.MAX_SAFE_INTEGER } },
    { '5h': validWindow, '7d': { validForMs: validWindow.validForMs } }
  ]) {
    changeHello({ antigravityGeminiQuota: { '5h': validWindow } })
    assert.equal(
      fixture.service.getPeers()[0].antigravityGeminiQuota?.['5h']?.remainingPercent,
      75.4
    )
    send(fixture, {
      type: 'snapshot',
      snapshot: { nickname: '其它统计仍有效', authMode: 'chatgpt', remainingPercent: 72 },
      antigravityGeminiQuota: extension,
      antigravityTokenUsage: { '1d': 3 }
    })
    const peer = fixture.service.getPeers()[0]
    assert.equal(peer.antigravityGeminiQuota, undefined)
    assert.equal(peer.remainingPercent, 72)
    assert.equal(peer.nickname, '其它统计仍有效')
    assert.deepEqual(peer.tokenUsage, { '1d': 3 })
  }
})

test('Gemini 续期不重推榜单，短窗和长窗按新截止时间分别撤下', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-29T00:00:00Z') })
  const fixture = setup(t)
  const antigravityGeminiQuota = {
    '5h': { remainingPercent: 0, validForMs: 100 },
    '7d': { remainingPercent: 60, validForMs: 400 }
  }
  authenticate(fixture, { antigravityGeminiQuota })
  const original = fixture.service.getPeers()[0]
  const originalEntry = fixture.service.peers.get(PEER)

  t.mock.timers.tick(50)
  send(fixture, { type: 'snapshot', snapshot: snapshot(), antigravityGeminiQuota })
  const renewed = fixture.service.getPeers()[0]
  assert.notEqual(renewed.updatedAt, original.updatedAt)
  assert.notEqual(fixture.service.peers.get(PEER), originalEntry)
  assert.deepEqual(renewed.antigravityGeminiQuota, {
    '5h': { remainingPercent: 0, validUntilMs: Date.now() + 100 },
    '7d': { remainingPercent: 60, validUntilMs: Date.now() + 400 }
  })
  assert.equal(fixture.notifications.length, 1)

  t.mock.timers.tick(99)
  assert.equal(fixture.notifications.length, 1)
  assert.equal(fixture.service.getPeers()[0].antigravityGeminiQuota['5h'].remainingPercent, 0)
  t.mock.timers.tick(1)
  assert.equal(fixture.notifications.length, 2)
  assert.deepEqual(fixture.notifications[1][0].antigravityGeminiQuota, {
    '7d': renewed.antigravityGeminiQuota['7d']
  })
  t.mock.timers.tick(300)
  assert.equal(fixture.notifications.length, 3)
  assert.equal(fixture.notifications[2][0].antigravityGeminiQuota, undefined)
  assert.equal(fixture.notifications[2][0].remainingPercent, original.remainingPercent)
})

test('Gemini 截止提前、已到期后恢复或同包业务字段变化仍通知', (t) => {
  const start = Date.parse('2026-11-29T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const fixture = setup(t)
  const wireQuota = (validForMs) => ({ '5h': { remainingPercent: 0, validForMs } })
  authenticate(fixture, { antigravityGeminiQuota: wireQuota(120_000) })
  send(fixture, {
    type: 'snapshot',
    snapshot: snapshot(),
    antigravityGeminiQuota: wireQuota(60_000)
  })
  assert.equal(fixture.notifications.length, 2)

  t.mock.timers.setTime(start + 60_000)
  assert.equal(fixture.service.getPeers()[0].antigravityGeminiQuota, undefined)
  send(fixture, {
    type: 'snapshot',
    snapshot: snapshot(),
    antigravityGeminiQuota: wireQuota(120_000)
  })
  assert.equal(fixture.notifications.length, 3)
  assert.equal(fixture.notifications[2][0].antigravityGeminiQuota['5h'].remainingPercent, 0)

  send(fixture, {
    type: 'snapshot',
    snapshot: { ...snapshot(), tokenUsage: { '1d': 9 } },
    antigravityGeminiQuota: wireQuota(130_000)
  })
  assert.equal(fixture.notifications.length, 4)
  assert.deepEqual(fixture.notifications[3][0].tokenUsage, { '1d': 9 })
})

test('静默连接的 Gemini 短窗和长窗各自到期，GPT 与零额度语义保持', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-29T00:00:00Z') })
  const fixture = setup(t)
  const antigravityGeminiQuota = {
    '5h': { remainingPercent: 70, validUntilMs: Date.now() + 100 },
    '7d': { remainingPercent: 0, validUntilMs: Date.now() + 200 }
  }
  authenticate(fixture, {
    antigravityGeminiQuota: {
      '5h': { remainingPercent: 70, validForMs: 100 },
      '7d': { remainingPercent: 0, validForMs: 200 }
    }
  })
  t.mock.timers.tick(99)
  assert.equal(fixture.notifications.length, 1)
  assert.deepEqual(fixture.service.getPeers()[0].antigravityGeminiQuota, antigravityGeminiQuota)

  t.mock.timers.tick(2)
  assert.equal(fixture.notifications.length, 2)
  assert.deepEqual(fixture.notifications[1][0].antigravityGeminiQuota, {
    '7d': antigravityGeminiQuota['7d']
  })
  assert.equal(fixture.notifications[1][0].remainingPercent, 50)

  t.mock.timers.tick(100)
  assert.equal(fixture.notifications.length, 3)
  assert.equal(fixture.notifications[2][0].antigravityGeminiQuota, undefined)
  assert.equal(fixture.service.getPeers()[0].antigravityGeminiQuota, undefined)
  assert.equal(fixture.service.getPeers()[0].remainingPercent, 50)
})

test('恢复时清除已过期的 Gemini 额度，不等待原定时器', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-29T00:00:00Z') })
  const fixture = setup(t)
  const validForMs = 60_000
  const validUntilMs = Date.now() + validForMs
  authenticate(fixture, { antigravityGeminiQuota: { '7d': { remainingPercent: 70, validForMs } } })
  t.mock.timers.setTime(validUntilMs)
  fixture.service.expireGeminiQuotas()
  assert.equal(fixture.notifications.length, 2)
  assert.equal(fixture.notifications[1][0].antigravityGeminiQuota, undefined)
  assert.equal(fixture.service.getPeers()[0].remainingPercent, 50)
})

test('接收端时钟领先三分钟，仍按发送时剩余的两分钟接收并清理 Gemini 额度', (t) => {
  const sentAt = Date.parse('2026-11-29T00:00:00Z')
  const receiveAt = sentAt + 180_000
  const validForMs = 120_000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: sentAt })
  const fixture = setup(t)
  fixture.service.options.getSnapshot = () => ({
    ...snapshot(),
    antigravityGeminiQuota: { '5h': { remainingPercent: 0, validUntilMs: sentAt + validForMs } }
  })
  authenticate(fixture)
  fixture.service.broadcastSnapshot()
  const packet = fixture.socket.sent.at(-1)
  assert.equal(packet.type, 'snapshot')
  assert.deepEqual(packet.antigravityGeminiQuota, { '5h': { remainingPercent: 0, validForMs } })

  t.mock.timers.setTime(receiveAt)
  send(fixture, packet)
  assert.deepEqual(fixture.service.getPeers()[0].antigravityGeminiQuota, {
    '5h': { remainingPercent: 0, validUntilMs: receiveAt + validForMs }
  })
  t.mock.timers.tick(validForMs - 1)
  assert.equal(fixture.notifications.at(-1)[0].antigravityGeminiQuota?.['5h']?.remainingPercent, 0)
  t.mock.timers.tick(1)
  assert.equal(fixture.notifications.at(-1)[0].antigravityGeminiQuota, undefined)
  assert.equal(fixture.service.getPeers()[0].remainingPercent, 50)
})

test('墙钟前拨或回拨不改变 Gemini 有效期，休眠经过的时间会计入到期', (t) => {
  const startingWallMs = Date.parse('2026-11-29T00:00:00Z')
  const validForMs = 120_000
  const wallAdjustmentMs = 3 * validForMs
  let elapsedMs = 0
  t.mock.timers.enable({ apis: ['Date'], now: startingWallMs })
  const fixture = setup(t, () => startingWallMs + elapsedMs)
  authenticate(fixture, { antigravityGeminiQuota: { '5h': { remainingPercent: 0, validForMs } } })

  t.mock.timers.setTime(startingWallMs + wallAdjustmentMs)
  fixture.service.expireGeminiQuotas()
  assert.equal(fixture.service.getPeers()[0].antigravityGeminiQuota?.['5h']?.remainingPercent, 0)
  assert.equal(fixture.notifications.length, 1)

  t.mock.timers.setTime(startingWallMs - wallAdjustmentMs)
  elapsedMs = validForMs - 1
  fixture.service.expireGeminiQuotas()
  assert.equal(fixture.service.getPeers()[0].antigravityGeminiQuota?.['5h']?.remainingPercent, 0)

  elapsedMs = validForMs
  fixture.service.expireGeminiQuotas()
  assert.equal(fixture.service.getPeers()[0].antigravityGeminiQuota, undefined)
  assert.equal(fixture.notifications.length, 2)
  assert.equal(fixture.notifications[1][0].remainingPercent, 50)
})
