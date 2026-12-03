import {
  DEFAULT_ISLAND_PREFERENCES,
  normalizeIslandPreferences,
  type IslandPresentation,
  type IslandPreferences,
  type IslandSnapshot
} from './island.ts'
import type { IslandDiagBatch } from './island-diagnostics'
import type { IslandLayout, IslandLayoutUpdate, IslandPointerUpdate } from './island-layout'
import type { IslandViewportRequest } from './island-viewport'
import type { NetworkEgressResult } from './network-egress'
import {
  DEFAULT_WINDOW_KEEPER_START_TIME,
  normalizeWindowKeeperStartTime
} from './window-keeper-time.ts'
import {
  DEFAULT_IDLE_THRESHOLD_MINUTES,
  type ActivityBoard,
  type WorkCalendarStatus
} from './activity.ts'
import {
  DEFAULT_CAPSULE_CONTENT_MODE,
  WEEKLY_QUOTA_MINUTES,
  normalizeCapsuleContentMode
} from './capsule-quota.ts'

export type PercentageMode = 'remaining' | 'used'
export type RefreshMode = 'auto' | 'manual'
export type LocaleCode = 'zh-CN' | 'en-US'
export type RateLimitSource = 'official' | 'local' | 'none'
export type AuthMode = 'chatgpt' | 'api' | 'antigravity' | 'none'
export type AgentId = 'codex' | 'claude' | 'opencode' | 'antigravity'
export type CapsuleContentMode = 'single' | 'multi'
export type PanelView = 'details' | 'settings' | 'team'

export type RendererWindowRole = 'capsule' | 'panel' | 'island' | 'hover'
export type CapsuleViewMode = 'capsule' | 'orb'
export type DockEdge = 'left' | 'right'
export type PanelFocusTarget = 'announcement' | 'messages'
export type WindowKeeperState =
  | 'disabled'
  | 'waiting-data'
  | 'waiting-start-time'
  | 'waiting-weekly-reset'
  | 'waiting-reset'
  | 'triggering'
  | 'verifying'
  | 'retrying'
  | 'error'

/** 外观主题:10 套,midnight=默认深色青蓝(现状),其余对应 design-previews */
export type ThemeId =
  | 'midnight'
  | 'aurora'
  | 'cyber'
  | 'titan'
  | 'poster'
  | 'memphis'
  | 'cockpit'
  | 'inksong'
  | 'greenhouse'
  | 'swiss'
export const THEME_IDS: readonly ThemeId[] = [
  'midnight',
  'aurora',
  'cyber',
  'titan',
  'poster',
  'memphis',
  'cockpit',
  'inksong',
  'greenhouse',
  'swiss'
] as const

export interface RateLimitWindowSnapshot {
  id: string
  label: string
  windowMinutes?: number
  usedPercent?: number
  remainingPercent?: number
  resetsAt?: string
  resetsInSeconds?: number
  observedAt?: string
}

/** 胶囊可展示的订阅额度剩余百分比。 */
export type CapsuleQuotas = Partial<
  Record<'codex' | 'antigravity', { weekly?: number; fiveHour?: number }>
>

export interface UsageSnapshot {
  /** 快照归属的 Agent 工具;缺省视为 codex(兼容旧快照与单测) */
  agentId?: AgentId
  antigravitySidecar?: AntigravitySidecarStatus
  /** Sidecar 停止更新后，快照百分比的最晚有效时间。 */
  antigravityFreshUntilMs?: number
  available: boolean
  isRefreshing: boolean
  canRefresh: boolean
  /** 认证/数据源模式:chatgpt=Codex 订阅,antigravity=Antigravity Sidecar 插件,api=API Key,none=凭据异常 */
  authMode: AuthMode
  generatedAt?: string
  /** 本地 Token 汇总更新时间，独立于额度数据的采集时间。 */
  tokenUsageUpdatedAt?: string
  /** 仅多 Agent 胶囊接收此字段，详情和团队使用当前工具的额度。 */
  capsuleQuotas?: CapsuleQuotas
  rateLimits: RateLimitWindowSnapshot[]
  rateLimitSource: RateLimitSource
  sourceHost: string
  issues: string[]
  officialIssue?: string
  filesScanned: number
  sessionsPath?: string
  /** 最近一张即将到期的重置卡;没有则不返回 */
  resetCredit?: {
    /** 最近一张重置卡的到期时间(ISO);null 表示永不过期 */
    expiresAt?: string
    /** 可用重置卡总数 */
    availableCount: number
  }
  /** 团队看板:同组成员的额度剩余状态;本期为主进程返回的 mock 数据,后续接 LAN service */
  teamPeers?: TeamPeer[]
  /** 5h 窗口自动保持状态;由主进程 WindowKeeper 注入 */
  windowKeeper?: WindowKeeperStatus
}

export interface WindowKeeperStatus {
  state: WindowKeeperState
  nextActionAt?: string
  lastTriggeredAt?: string
  recentError?: string
}

export interface WindowKeeperPersistedState {
  windowId?: string
  resetAt?: string
  lastTriggeredAt?: string
  /** 仅新版完成 CLI 与官方额度双重确认后写入 */
  verified?: boolean
}

export interface AntigravityGeminiQuotaWindow {
  remainingPercent: number
  validUntilMs: number
}

export type AntigravityGeminiQuota = Partial<Record<'5h' | '7d', AntigravityGeminiQuotaWindow>>

/** 团队成员的 GPT 和 Gemini 额度分别取各自的短、长窗口。 */
export interface TeamPeer {
  /** peer 标识 */
  id: string
  /** 昵称 */
  nickname: string
  /** 是否本机 */
  isSelf: boolean
  /** 登录方式:api=API Key(无订阅额度,额度榜不展示) */
  authMode?: AuthMode
  /** GPT 单窗口行展示的剩余额度，优先取短窗口。 */
  remainingPercent?: number
  /** 短窗口(5h):标签 + 剩余百分比 */
  shortWindow?: { label: string; remainingPercent?: number }
  /** 长窗口(7d):标签 + 剩余百分比 */
  longWindow?: { label: string; remainingPercent?: number }
  /** 可用重置卡数量 */
  resetCreditCount?: number
  antigravityGeminiQuota?: AntigravityGeminiQuota
  /** 各窗口 token 消耗总数(1d/7d/30d);无数据的窗口不包含对应键 */
  tokenUsage?: Partial<Record<UsageWindow, number>>
  /** 各窗口估算花费总额(USD,1d/7d/30d);无数据的窗口不包含对应键 */
  costUsage?: Partial<Record<UsageWindow, number>>
  /** 各窗口各工具 token 消耗(团队榜分段用);缺省工具按 0 */
  tokenUsageByAgent?: Partial<Record<UsageWindow, Partial<Record<AgentId, number>>>>
  /** 应用版本:排行榜以组内最高版本为基准标绿/黄点 */
  appVersion?: string
  /** 仅声明活动协议能力，不包含输入活动明细。 */
  activitySupported?: boolean
  activityEnabled?: boolean
  /** 该 peer 最后更新时间(留作后续显示,本期 UI 不展示) */
  updatedAt?: string
}

/** 局域网广播消息:同组单向事件,发一次是一次;无历史、仅实时 */
export interface BroadcastMessage {
  type: 'message'
  /** randomUUID,去重/未来升级聊天的锚点 */
  id: string
  senderPeerId: string
  senderNickname: string
  /** 发送时刻(ms epoch) */
  sentAt: number
  text: string
}

/** 当前运行期最新公告:沿用广播消息字段,text 已移除 #gg 标识 */
export type AnnouncementMessage = BroadcastMessage

/** 公告只存主进程内存;unread=false 表示已读,卡片仍保留到用户点击“已知” */
export interface AnnouncementState {
  message: AnnouncementMessage
  unread: boolean
}

/** 排行榜成员点赞事件:同组广播;接收端按目标成员聚合,同一发送者对同一成员以最后一次动作生效 */
export interface ReactionMessage {
  type: 'reaction'
  /** randomUUID */
  id: string
  senderPeerId: string
  targetPeerId: string
  /** add=点赞, remove=取消(toggle) */
  action: 'add' | 'remove'
  /** 事件时刻(ms epoch);超过 24h 自动过期,不参与计数 */
  sentAt: number
}

/** 发送点赞的结果:唯一失败场景是未加入团队 */
export type ReactionSendResult =
  | { ok: true; reaction: ReactionMessage }
  | { ok: false; reason: 'not-in-team' }

/** 发送广播的结果:ok=已广播;失败按原因区分,渲染层据此提示不同文案 */
export type BroadcastSendResult =
  | { ok: true; message: BroadcastMessage }
  | { ok: false; reason: 'not-in-team' | 'too-long' | 'rate-limited' }

export type UsageWindow = '1d' | '7d' | '30d'

/** 单日 token 用量与估算花费 */
export interface TokenUsageDay {
  /** 本地自然日 YYYY-MM-DD */
  date: string
  /** 总输入 token(含缓存) */
  input: number
  /** 其中缓存输入 token */
  cachedInput: number
  /** 总输出 token(含思考) */
  output: number
  /** 其中思考输出 token */
  reasoning: number
  /** 估算花费(USD) */
  cost: number
}

/** 单模型用量与花费(模型用量榜一行) */
export interface ModelUsage {
  /** 归一化模型名(去 provider 前缀/日期后缀),未识别为 unknown */
  model: string
  input: number
  cachedInput: number
  output: number
  reasoning: number
  total: number
  /** 估算/真实花费(USD) */
  cost: number
}

/** 1/7/30 天 token 用量统计总览 */
export interface TokenUsageOverview {
  available: boolean
  generatedAt: string
  /** 升序日期序列,长度=窗口天数,缺失日零填充 */
  days: TokenUsageDay[]
  totals: {
    input: number
    cachedInput: number
    output: number
    reasoning: number
    total: number
    cost: number
  }
  /** 按模型聚合的用量榜,按 total 降序 */
  models: ModelUsage[]
}

/** 单日真实账单花费(USD) */
export interface SpendDay {
  date: string
  cost: number
}

/** 1/7/30 天真实账单花费总览(仅 API Key 模式) */
export interface SpendUsage {
  available: boolean
  generatedAt: string
  /** 升序日期序列,长度=窗口天数 */
  days: SpendDay[]
  total: number
}

export interface AppSettings {
  refreshMode: RefreshMode
  refreshIntervalSeconds: number
  percentageMode: PercentageMode
  locale: LocaleCode
  capsuleContentMode: CapsuleContentMode
  /** 详情、团队和极简球使用的当前工具。 */
  agentId: AgentId
  launchAtLogin: boolean
  /** 团队昵称(空时 UI 显示"我");仅作展示,不涉及凭据 */
  teamNickname?: string
  /** 团队组口令(同口令的 peer 才互见);空表示未加入团队 */
  teamGroup?: string
  /** 工作时段活动分享始终开启。 */
  activityEnabled: boolean
  /** 统一使用5分钟阈值，旧配置值不再生效。 */
  activityIdleThresholdMinutes: number
  /** 外观主题;midnight=默认深色青蓝 */
  theme: ThemeId
  /** 胶囊极简模式:无交互 3s 收缩为悬浮球,交互即还原;默认开启 */
  capsuleMinimalMode: boolean
  /** 5h 额度窗口重置后自动发送一次低成本 Codex 请求 */
  autoKeep5hWindow: boolean
  /** 本地时间每日最早允许自动保活的时间，格式 HH:mm */
  autoKeep5hWindowStartTime: string
  /** 独立 Codex 灵动岛设置；与额度胶囊无联动 */
  island: IslandPreferences
}

export interface WindowPreferences {
  x?: number
  y?: number
  viewMode: CapsuleViewMode
  dockEdge?: DockEdge
}

export type CapsuleContentSize = {
  width: number
  height: number
} & (
  | { viewMode: CapsuleViewMode; contentMode: CapsuleContentMode }
  | { viewMode?: undefined; contentMode?: undefined }
)

export interface PanelPreferences {
  x?: number
  y?: number
}

export interface PersistedState {
  settings: AppSettings
  window: WindowPreferences
  panel: PanelPreferences
  windowKeeper?: WindowKeeperPersistedState
  /** 本机 LAN 标识,跨重启稳定;首次启动生成 UUID */
  peerId?: string
  islandViewedEventIds?: string[]
  taskbarOffsetX?: number
}

export interface BootstrapPayload {
  settings: AppSettings
  teamAdminAllowed: boolean
  window: WindowPreferences
  panel: PanelPreferences
  snapshot: UsageSnapshot
  role: RendererWindowRole
  panelView: PanelView
  /** 应用版本号,设置页展示用 */
  version: string
  /** 打开设置页后定位到检查更新区域(胶囊版本角标跳转用) */
  focusUpdate?: boolean
  /** 胶囊提醒点击后在目标 panel 内定位到具体区域 */
  focusTarget?: PanelFocusTarget
  /** 当前运行期最新公告;进程退出后自然清空 */
  announcement: AnnouncementState | null
  island: IslandSnapshot
  islandDiagnostics: boolean
  islandLayout?: IslandLayout
}

export interface PreferencesPayload {
  settings: AppSettings
  teamAdminAllowed: boolean
  window: WindowPreferences
  panel: PanelPreferences
}

export interface CapsuleDragMovePayload {
  screenX: number
  screenY: number
  offsetX: number
  offsetY: number
}

export interface CapsuleMinimalPayload {
  enabled: boolean
  size?: { width: number; height: number }
  anchorSize?: number
}

/** 固定绘图窗内的局部圆心和边长，单位为 DIP。 */
export interface CapsuleMinimalDrawingAnchor {
  x: number
  y: number
  size: number
}

export type RendererCommandPayload =
  | { type: 'reveal-panel' }
  | {
      type: 'show-panel-view'
      panelView: PanelView
      /** 打开设置页后定位到检查更新区域(胶囊版本角标跳转用) */
      focusUpdate?: boolean
      focusTarget?: PanelFocusTarget
    }
export type RendererCommandType = RendererCommandPayload['type']

export interface ShowPanelOptions {
  focusUpdate?: boolean
  focusTarget?: PanelFocusTarget
  /** 提醒跳转必须显示并聚焦 panel,不能沿用普通点击的显隐切换 */
  forceOpen?: boolean
}

export interface AntigravitySidecarStatus {
  installed: boolean
  installDir: string
  quotaFilePath: string
  /** 仅检查 CodexStatus 的环境；Antigravity 的 PATH 可能不同。 */
  nodeOnPath?: boolean
  error?: string
}

export interface CodexStatusApi {
  openSessionCleaner: () => Promise<void>
  getAntigravitySidecarStatus: () => Promise<AntigravitySidecarStatus>
  installAntigravitySidecar: () => Promise<AntigravitySidecarStatus>
  bootstrap: () => Promise<BootstrapPayload>
  refreshStatus: () => Promise<UsageSnapshot>
  getNetworkEgress: (locale: LocaleCode, force?: boolean) => Promise<NetworkEgressResult>
  updateSettings: (patch: Partial<AppSettings>) => Promise<PreferencesPayload>
  getActivityBoard: (date: string) => Promise<ActivityBoard>
  refreshWorkCalendar: () => Promise<WorkCalendarStatus>
  getPanelVisibility: () => Promise<boolean>
  onPanelVisibilityChanged: (listener: (visible: boolean) => void) => () => void
  closePanel: () => Promise<void>
  moveCapsuleWindow: (payload: CapsuleDragMovePayload) => Promise<WindowPreferences>
  finishCapsuleWindowDrag: () => Promise<WindowPreferences>
  /** 在系统默认浏览器打开外链(Electron shell.openExternal),用于面板内链接跳转 */
  openExternal: (url: string) => Promise<void>
  /** 渲染层 bootstrap 完成后通知主进程显示 panel 窗口(避免空窗先闪) */
  notifyPanelReady: () => Promise<void>
  /** 胶囊有数据后通知主进程显示窗口(无数据不显示,避免先大后小闪烁) */
  notifyCapsuleReady: () => Promise<void>
  setCapsuleHoverVisible: (visible: boolean) => Promise<void>
  notifyCapsuleHoverReady: () => Promise<void>
  /** 胶囊窗口点击打开 panel 指定视图(主进程复用 openPanelWindow);focusUpdate 定位到检查更新区 */
  showPanel: (view: PanelView, options?: ShowPanelOptions) => Promise<void>
  /** 手动检查 GitHub Releases 是否有新版本 */
  checkForUpdate: () => Promise<UpdateCheckResult>
  /** 获取 1/7/30 天 token 用量与估算花费(按需拉取,不走快照广播) */
  getTokenUsage: (window: UsageWindow) => Promise<TokenUsageOverview>
  /** 获取自定义起止时间(毫秒)区间内的 token 用量与估算花费(本地扫描,边界精确到毫秒) */
  getTokenUsageRange: (startMs: number, endMs: number) => Promise<TokenUsageOverview>
  /** 获取 1/7/30 天真实账单花费(仅 API Key 模式;不可用返回 available:false) */
  getSpendUsage: (window: UsageWindow) => Promise<SpendUsage>
  /** 上报展开态的自然尺寸，供主进程调整窗口和计算贴边位置。 */
  setCapsuleSize: (size: CapsuleContentSize) => Promise<void>
  setCapsuleMinimal: (payload: CapsuleMinimalPayload) => Promise<CapsuleMinimalDrawingAnchor | void>
  /** 下载已检测到的新版本安装包 */
  downloadUpdate: () => Promise<void>
  /** 退出并运行安装程序,覆盖升级 */
  installUpdate: () => Promise<void>
  onSnapshotUpdated: (listener: (snapshot: UsageSnapshot) => void) => () => void
  onPreferencesUpdated: (listener: (payload: PreferencesPayload) => void) => () => void
  onCommand: (listener: (payload: RendererCommandPayload) => void) => () => void
  /** 订阅更新进度/状态变化(checking/downloading/downloaded/error) */
  onUpdateProgress: (listener: (payload: UpdateProgress) => void) => () => void
  /** 发送一条局域网广播消息(同组可见);失败时返回原因供渲染层区分提示 */
  sendBroadcast: (text: string) => Promise<BroadcastSendResult>
  /** 订阅收到同组广播消息(含自己发出的回显,由 senderPeerId 区分) */
  onBroadcastMessage: (listener: (message: BroadcastMessage) => void) => () => void
  /** 公告卡片进入前台可视区后按 id 标记已读 */
  markAnnouncementRead: (id: string) => Promise<void>
  /** 用户主动确认“已知”;仅清除 id 匹配的当前公告 */
  acknowledgeAnnouncement: (id: string) => Promise<void>
  onAnnouncementUpdated: (listener: (state: AnnouncementState | null) => void) => () => void
  /** 给某成员点赞/取消(toggle):action 由渲染层按当前已赞状态决定;主进程回显给自己,所有端各自聚合 */
  sendReaction: (targetPeerId: string, action: 'add' | 'remove') => Promise<ReactionSendResult>
  /** 订阅收到同组点赞事件(含自己回显,由 senderPeerId 区分) */
  onReaction: (listener: (reaction: ReactionMessage) => void) => () => void
  onIslandUpdated: (listener: (snapshot: IslandSnapshot) => void) => () => void
  onIslandPresentation: (listener: (presentation: IslandPresentation) => void) => () => void
  notifyIslandReady: () => Promise<void>
  notifyIslandHidden: (revision: number) => Promise<void>
  onIslandLayout: (listener: (update: IslandLayoutUpdate) => void) => () => void
  onIslandPointer: (listener: (update: IslandPointerUpdate) => void) => () => void
  setIslandViewport: (request: IslandViewportRequest) => Promise<IslandLayoutUpdate | undefined>
  moveIslandWindow: (offset: { x: number; y: number }) => Promise<void>
  nudgeIslandWindow: (direction: { x: number; y: number }) => Promise<void>
  finishIslandWindowDrag: () => Promise<void>
  logIslandDiagnostic: (batch: IslandDiagBatch) => void
  setIslandInteractive: (
    interactive: boolean,
    presentationRevision: number,
    diagnostic?: { instance: string; request: number }
  ) => Promise<void>
  openIslandTask: (threadId: string) => Promise<boolean>
  dismissIslandTask: (threadId: string) => Promise<boolean>
  /** 在资源管理器中打开诊断日志目录,便于用户直接拷贝日志文件 */
  openDiagLogFolder: () => Promise<void>
}

/** 检查更新的结果;available=false 表示已是最新或不可用(如 dev 环境) */
export interface UpdateCheckResult {
  available: boolean
  version?: string
  releaseNotes?: string
}

/** 更新进度事件;stage 标识当前阶段,percent 仅 downloading 阶段有值 */
export interface UpdateProgress {
  stage: 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
  percent?: number
  version?: string
  message?: string
}

export const REFRESH_INTERVAL_OPTIONS = [15, 30, 60, 120] as const
export const DEFAULT_REFRESH_INTERVAL_SECONDS = 30
export const MIN_REFRESH_INTERVAL_SECONDS = 5
export const MAX_REFRESH_INTERVAL_SECONDS = 600
export const CAPSULE_WINDOW_SIZE = {
  width: 250,
  height: 50
} as const

export const CAPSULE_MINIMAL_WINDOW_SIZE = {
  width: 40,
  height: 40
} as const

export const CAPSULE_MINIMAL_MAX_SIZE = 64
const MINIMAL_RING_DIAMETER_STEP = 10

export function getMinimalCapsuleSize(baseSize: number, ringCount: number): number {
  const extraDiameter = Math.max(0, ringCount - 1) * MINIMAL_RING_DIAMETER_STEP
  return Math.min(CAPSULE_MINIMAL_MAX_SIZE, baseSize + extraDiameter)
}

export function getMinimalQuotaLayout(
  baseSize: number,
  windows: readonly Pick<RateLimitWindowSnapshot, 'windowMinutes'>[]
): { size: number; weeklyOnly: boolean } {
  const weeklyOnly = windows.length === 1 && windows[0].windowMinutes === WEEKLY_QUOTA_MINUTES
  return { size: getMinimalCapsuleSize(baseSize, weeklyOnly ? 2 : windows.length), weeklyOnly }
}

export const CAPSULE_MINIMAL_TRIGGER_MS = 3000

export const ORB_WINDOW_SIZE = {
  width: 50,
  height: 165
} as const

export const CAPSULE_EDGE_GAP = 0
export const CAPSULE_DOCK_EDGE_GAP = 0
export const CAPSULE_DOCK_THRESHOLD = 18
export const CAPSULE_UNDOCK_THRESHOLD = 42

export const PANEL_WINDOW_SIZE = {
  width: 480,
  height: 600
} as const

export const DEFAULT_SETTINGS: AppSettings = {
  refreshMode: 'auto',
  refreshIntervalSeconds: DEFAULT_REFRESH_INTERVAL_SECONDS,
  percentageMode: 'remaining',
  locale: 'zh-CN',
  capsuleContentMode: DEFAULT_CAPSULE_CONTENT_MODE,
  agentId: 'codex',
  launchAtLogin: false,
  activityEnabled: true,
  activityIdleThresholdMinutes: DEFAULT_IDLE_THRESHOLD_MINUTES,
  theme: 'midnight',
  capsuleMinimalMode: true,
  autoKeep5hWindow: true,
  autoKeep5hWindowStartTime: DEFAULT_WINDOW_KEEPER_START_TIME,
  island: { ...DEFAULT_ISLAND_PREFERENCES }
}

export const DEFAULT_WINDOW_PREFERENCES: WindowPreferences = {
  viewMode: 'capsule'
}

export const DEFAULT_PANEL_PREFERENCES: PanelPreferences = {}

export function createEmptySnapshot(): UsageSnapshot {
  return {
    available: false,
    isRefreshing: false,
    canRefresh: true,
    authMode: 'none',
    rateLimits: [],
    rateLimitSource: 'none',
    sourceHost: 'No data',
    issues: [],
    filesScanned: 0
  }
}

/** 非 Codex 订阅工具的最小快照:无额度窗口/重置卡/雷达,固定 api 模式;用量/花费由 provider 扫描单独供给 */
export function createApiModeSnapshot(agentId?: AgentId): UsageSnapshot {
  return {
    agentId,
    available: false,
    isRefreshing: false,
    canRefresh: true,
    authMode: 'api',
    generatedAt: new Date().toISOString(),
    rateLimits: [],
    rateLimitSource: 'none',
    sourceHost: 'No data',
    issues: [],
    filesScanned: 0
  }
}

export function normalizeSettings(input: Partial<AppSettings> | undefined): AppSettings {
  return {
    refreshMode: isRefreshMode(input?.refreshMode)
      ? input.refreshMode
      : DEFAULT_SETTINGS.refreshMode,
    refreshIntervalSeconds: normalizeRefreshInterval(input?.refreshIntervalSeconds),
    percentageMode: isPercentageMode(input?.percentageMode)
      ? input.percentageMode
      : DEFAULT_SETTINGS.percentageMode,
    locale: isLocaleCode(input?.locale) ? input.locale : DEFAULT_SETTINGS.locale,
    capsuleContentMode: normalizeCapsuleContentMode(input?.capsuleContentMode),
    agentId: isAgentId(input?.agentId) ? input.agentId : DEFAULT_SETTINGS.agentId,
    launchAtLogin:
      typeof input?.launchAtLogin === 'boolean'
        ? input.launchAtLogin
        : DEFAULT_SETTINGS.launchAtLogin,
    teamNickname: normalizeOptionalString(input?.teamNickname),
    teamGroup: normalizeOptionalString(input?.teamGroup),
    activityEnabled: DEFAULT_SETTINGS.activityEnabled,
    activityIdleThresholdMinutes: DEFAULT_IDLE_THRESHOLD_MINUTES,
    theme: isThemeId(input?.theme) ? input.theme : DEFAULT_SETTINGS.theme,
    capsuleMinimalMode:
      typeof input?.capsuleMinimalMode === 'boolean'
        ? input.capsuleMinimalMode
        : DEFAULT_SETTINGS.capsuleMinimalMode,
    autoKeep5hWindow:
      typeof input?.autoKeep5hWindow === 'boolean'
        ? input.autoKeep5hWindow
        : DEFAULT_SETTINGS.autoKeep5hWindow,
    autoKeep5hWindowStartTime: normalizeWindowKeeperStartTime(input?.autoKeep5hWindowStartTime),
    island: normalizeIslandPreferences(input?.island)
  }
}

// 空串/undefined → undefined;非空 trim 后返回
function normalizeOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function normalizeWindowPreferences(
  input: Partial<WindowPreferences> | undefined
): WindowPreferences {
  const viewMode = isCapsuleViewMode(input?.viewMode)
    ? input.viewMode
    : DEFAULT_WINDOW_PREFERENCES.viewMode
  const dockEdge = viewMode === 'orb' && isDockEdge(input?.dockEdge) ? input.dockEdge : undefined

  return {
    x: typeof input?.x === 'number' && Number.isFinite(input.x) ? Math.round(input.x) : undefined,
    y: typeof input?.y === 'number' && Number.isFinite(input.y) ? Math.round(input.y) : undefined,
    viewMode,
    dockEdge
  }
}

export function normalizePanelPreferences(
  input: Partial<PanelPreferences> | undefined
): PanelPreferences {
  return {
    x: typeof input?.x === 'number' && Number.isFinite(input.x) ? Math.round(input.x) : undefined,
    y: typeof input?.y === 'number' && Number.isFinite(input.y) ? Math.round(input.y) : undefined
  }
}

function normalizeRefreshInterval(value: number | undefined): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_REFRESH_INTERVAL_SECONDS
  }

  const normalized = Math.round(value as number)
  return Math.min(MAX_REFRESH_INTERVAL_SECONDS, Math.max(MIN_REFRESH_INTERVAL_SECONDS, normalized))
}

function isRefreshMode(value: unknown): value is RefreshMode {
  return value === 'auto' || value === 'manual'
}

function isPercentageMode(value: unknown): value is PercentageMode {
  return value === 'remaining' || value === 'used'
}

function isLocaleCode(value: unknown): value is LocaleCode {
  return value === 'zh-CN' || value === 'en-US'
}

function isCapsuleViewMode(value: unknown): value is CapsuleViewMode {
  return value === 'capsule' || value === 'orb'
}

function isDockEdge(value: unknown): value is DockEdge {
  return value === 'left' || value === 'right'
}

function isAgentId(value: unknown): value is AgentId {
  return (
    value === 'codex' || value === 'claude' || value === 'opencode' || value === 'antigravity'
  )
}

function isThemeId(value: unknown): value is ThemeId {
  return (
    value === 'midnight' ||
    value === 'aurora' ||
    value === 'cyber' ||
    value === 'titan' ||
    value === 'poster' ||
    value === 'memphis' ||
    value === 'cockpit' ||
    value === 'inksong' ||
    value === 'greenhouse' ||
    value === 'swiss'
  )
}
