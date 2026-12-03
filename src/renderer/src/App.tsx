import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  DEFAULT_SETTINGS,
  DEFAULT_WINDOW_PREFERENCES,
  CAPSULE_MINIMAL_MAX_SIZE,
  CAPSULE_MINIMAL_TRIGGER_MS,
  CAPSULE_MINIMAL_WINDOW_SIZE,
  REFRESH_INTERVAL_OPTIONS,
  MAX_REFRESH_INTERVAL_SECONDS,
  MIN_REFRESH_INTERVAL_SECONDS,
  createEmptySnapshot,
  getMinimalCapsuleSize,
  getMinimalQuotaLayout,
  type AgentId,
  type AnnouncementState,
  type AppSettings,
  type BroadcastMessage,
  type CapsuleMinimalDrawingAnchor,
  type LocaleCode,
  type PanelFocusTarget,
  type PanelView,
  type PercentageMode,
  type ReactionMessage,
  type RendererWindowRole,
  type TeamPeer,
  type ThemeId,
  type TokenUsageOverview,
  type UsageSnapshot,
  type UsageWindow,
  type WindowPreferences
} from '../../shared/capsule'
import { formatAnnouncementTime, resolveCapsuleAlert } from '../../shared/announcement'
import { isWindowKeeperStartTime } from '../../shared/window-keeper-time'
import { createEmptyIslandSnapshot, type IslandSnapshot } from '../../shared/island'
import { IslandSettingsCard } from './island/IslandSettingsCard'
import { parseTeamIdentity } from '../../shared/team-role'
import { ActivityPanel } from './activity/ActivityPanel'
import { NetworkEgressCard } from './components/NetworkEgressCard'
import { activityCopy } from './activity/copy'
import { COPY, HEART_EFFECT_KINDS, THEME_OPTIONS, type HeartEffectKind } from './copy'
import {
  CloseIcon,
  HourglassIcon,
  RefreshIcon,
  ResetIcon,
  SessionCleanerIcon,
  SparkleIcon,
  TicketIcon
} from './components/icons'
import { HeartEffect } from './components/HeartEffect'
import { MinimalCapsuleViewport } from './MinimalCapsuleViewport'
import { QuotaGroupsCapsule } from './QuotaGroupsCapsule'
import { PANEL_TAB_MOTION_CLEAR_MS } from './ui-constants'
import { ApiCapsuleStat, QuotaCard, UsageCard, WindowKeeperStatusCard } from './components/usage'
import {
  DetailRow,
  PanelTabs,
  SegmentedControl,
  SettingField,
  TeamRow,
  TeamUsageRow,
  ToggleSwitch
} from './components/controls'
import {
  compareSemver,
  createMetricProgressStyle,
  fitFontSize,
  formatAbsoluteDate,
  formatCompactTokensDisplay,
  formatCountdownCapsule,
  formatCountdownShort,
  formatRelativeDate,
  isFixedRefreshInterval,
  localDayKey,
  normalizeCustomRefreshInterval
} from './formatters'
import {
  clampProgressPercent,
  FIVE_HOUR_QUOTA_MINUTES,
  WEEKLY_QUOTA_MINUTES,
  quotaWindowMinutes,
  resolveMinimalMetricColor
} from './minimal-quota'
import { useDisplayClock } from './useDisplayClock'

const DEFAULT_CUSTOM_REFRESH_INTERVAL_SECONDS = 40
const CAPSULE_CLICK_DRAG_DISTANCE = 5
const MANUAL_REFRESH_FEEDBACK_MS = 680
const TEAM_BOARD_MOTION_CLEAR_MS = 1360
// 广播消息:胶囊进入消息态后无操作 N 毫秒自动回额度;panel 会话内消息流上限
const BROADCAST_REVERT_MS = 15000
const BROADCAST_FEED_LIMIT = 3
// 跑马灯时长随文本长度线性,夹在 6s~20s 之间
const CAPSULE_MARQUEE_MIN_MS = 6000
const CAPSULE_MARQUEE_MAX_MS = 20000
const CAPSULE_MARQUEE_PER_CHAR_MS = 80
// 点赞特效:播放时长(覆盖胶囊后淡出恢复),连赞会重新播放并刷新计时
const HEART_EFFECT_DURATION_MS = 2400
const CAPSULE_MINIMAL_COLLAPSE_MS = 200
const CAPSULE_MINIMAL_LEAVE_MS = 120
const CAPSULE_MINIMAL_REVEAL_MS = 240
type CapsuleMinimalStage = 'full' | 'collapsing' | 'minimal' | 'expanding'
// 点赞过期按本地自然日(与 token 榜 1d 窗口同为自然日),跨天即清零,避免滚动24h与榜单错位

interface CapsulePointerState {
  pointerId: number
  originScreenX: number
  originScreenY: number
  offsetX: number
  offsetY: number
  hasDragged: boolean
}

interface AntigravityInstallState {
  pending: boolean
  error?: string
}

function isCapsuleQuotaPeriod(minutes: number | undefined): boolean {
  return minutes === FIVE_HOUR_QUOTA_MINUTES || minutes === WEEKLY_QUOTA_MINUTES
}

function resolveAntigravitySidecarNotice(
  snapshot: UsageSnapshot,
  locale: LocaleCode,
  install: AntigravityInstallState
): { value: string; hint?: string; showRetry?: boolean } | undefined {
  const chinese = locale === 'zh-CN'
  if (install.pending) return { value: chinese ? '安装中' : 'Installing', showRetry: true }

  const sidecar = snapshot.antigravitySidecar
  const issue = snapshot.officialIssue ?? snapshot.issues[0]
  const noGeminiQuota =
    snapshot.rateLimitSource === 'local' && snapshot.rateLimits.length === 0 && !issue
  const synced = snapshot.available || noGeminiQuota
  const installError = sidecar?.error ?? (synced ? undefined : install.error)
  const nodeHint =
    !synced && sidecar?.nodeOnPath === false
      ? chinese
        ? 'Antigravity 运行 Sidecar 需要 Node.js，请检查其 PATH。'
        : 'Antigravity needs Node.js on its PATH to run the Sidecar.'
      : undefined
  if (installError || sidecar?.installed === false) {
    return {
      value: installError
        ? chinese
          ? '安装失败'
          : 'Installation failed'
        : chinese
          ? '未安装'
          : 'Not installed',
      hint: [installError, nodeHint].filter(Boolean).join(' '),
      showRetry: true
    }
  }

  if (noGeminiQuota) return { value: chinese ? '暂无 Gemini 额度' : 'No Gemini quota' }
  if (!issue && !nodeHint && (snapshot.available || !sidecar)) return undefined
  return {
    value:
      snapshot.rateLimits.length > 0
        ? chinese
          ? '待同步'
          : 'Stale'
        : chinese
          ? '等待同步'
          : 'Waiting for sync',
    hint: [issue, nodeHint].filter(Boolean).join(' ')
  }
}

function rankTeamQuotaPeers(peers: TeamPeer[], isAntigravity: boolean): TeamPeer[] {
  const eligible = isAntigravity
    ? peers.flatMap((peer) => {
        const shortRemaining = peer.antigravityGeminiQuota?.['5h']?.remainingPercent
        const longRemaining = peer.antigravityGeminiQuota?.['7d']?.remainingPercent
        if (shortRemaining === undefined && longRemaining === undefined) return []
        return [
          {
            ...peer,
            shortWindow: { label: '5h', remainingPercent: shortRemaining },
            longWindow: { label: '7d', remainingPercent: longRemaining },
            remainingPercent: longRemaining ?? shortRemaining
          }
        ]
      })
    : peers.filter((peer) => peer.authMode !== 'api')

  // 先比较 7d，再比较 5h。缺项排在有效的 0% 之后。
  return eligible.sort((a, b) => {
    const byLong = (b.longWindow?.remainingPercent ?? -1) - (a.longWindow?.remainingPercent ?? -1)
    if (byLong !== 0) return byLong
    const byShort =
      (b.shortWindow?.remainingPercent ?? -1) - (a.shortWindow?.remainingPercent ?? -1)
    return byShort || (isAntigravity ? a.id.localeCompare(b.id) : 0)
  })
}

function App(): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<UsageSnapshot>(() => createEmptySnapshot())
  const [antigravityInstall, setAntigravityInstall] = useState<AntigravityInstallState>({
    pending: false
  })
  // API Key 模式胶囊:今日 token 用量(取 1d 窗口,算缓存命中率与今日用量)
  const capsuleAgentId = snapshot.agentId ?? 'codex'
  const [capsuleUsage, setCapsuleUsage] = useState<{
    agentId: AgentId
    usage: TokenUsageOverview
  }>()
  if (capsuleUsage && (capsuleUsage.agentId !== capsuleAgentId || snapshot.authMode !== 'api')) {
    setCapsuleUsage(undefined)
  }
  const capsuleToday = capsuleUsage?.agentId === capsuleAgentId ? capsuleUsage.usage : undefined
  const [settings, setSettings] = useState<AppSettings>({ ...DEFAULT_SETTINGS })
  const [teamAdminAllowed, setTeamAdminAllowed] = useState(false)
  const [islandSnapshot, setIslandSnapshot] = useState<IslandSnapshot>(createEmptyIslandSnapshot)
  const [windowPreferences, setWindowPreferences] = useState<WindowPreferences>({
    ...DEFAULT_WINDOW_PREFERENCES
  })
  const [windowRole, setWindowRole] = useState<RendererWindowRole>('capsule')
  const [panelView, setPanelView] = useState<PanelView>('details')
  const [panelVisible, setPanelVisible] = useState(false)
  const [panelRevealRequest, setPanelRevealRequest] = useState(0)
  const [tabMotionView, setTabMotionView] = useState<PanelView | null>(null)
  const [customRefreshInput, setCustomRefreshInput] = useState(
    String(DEFAULT_SETTINGS.refreshIntervalSeconds)
  )
  const [teamNicknameInput, setTeamNicknameInput] = useState(DEFAULT_SETTINGS.teamNickname ?? '')
  const [teamGroupInput, setTeamGroupInput] = useState(DEFAULT_SETTINGS.teamGroup ?? '')
  const [windowKeeperStartTimeInput, setWindowKeeperStartTimeInput] = useState(
    DEFAULT_SETTINGS.autoKeep5hWindowStartTime
  )
  // 仅按保存的时间字段回显，主题切换不会覆盖正在编辑的草稿。
  // 团队页排行榜模式:quota=额度, tokens=Token 消耗, cost=花费;用量模式共用窗口
  const [teamBoardMode, setTeamBoardMode] = useState<'quota' | 'tokens' | 'cost'>('quota')
  const [teamUsageWindow, setTeamUsageWindow] = useState<UsageWindow>('1d')
  const [teamView, setTeamView] = useState<'rankings' | 'management'>('rankings')
  const [teamBoardMotionActive, setTeamBoardMotionActive] = useState(false)
  const [capsulePointerActive, setCapsulePointerActive] = useState(false)
  const [minimalStage, setMinimalStage] = useState<CapsuleMinimalStage>('full')
  const [minimalAnchor, setMinimalAnchor] = useState<CapsuleMinimalDrawingAnchor>()
  const [pointerInsideCapsule, setPointerInsideCapsule] = useState(false)
  const [minimalReveal, setMinimalReveal] = useState(false)
  const [minimalBaseSize, setMinimalBaseSize] = useState<number>(CAPSULE_MINIMAL_WINDOW_SIZE.width)
  const [manualRefreshActive, setManualRefreshActive] = useState(false)
  const [appVersion, setAppVersion] = useState('')
  // 在线更新状态机:idle/checking/upToDate/available/downloading/downloaded/error
  // upToDate:检查完无更新(或 dev 环境),提示几秒后回 idle
  const [updateState, setUpdateState] = useState<
    'idle' | 'checking' | 'upToDate' | 'available' | 'downloading' | 'downloaded' | 'error'
  >('idle')
  const [updateVersion, setUpdateVersion] = useState('')
  const [updateProgress, setUpdateProgress] = useState(0)
  const [updateError, setUpdateError] = useState('')
  // 刷新完成后短暂触发百分比"弹跳"反馈,让用户感知新数据到达
  const [justRefreshed, setJustRefreshed] = useState(false)
  const [ready, setReady] = useState(false)
  // 胶囊版本角标跳转:打开设置页后需定位到检查更新区(一次性,滚动后清除)
  const [focusUpdatePending, setFocusUpdatePending] = useState(false)
  const [focusTargetPending, setFocusTargetPending] = useState<PanelFocusTarget | null>(null)
  const aboutRowRef = useRef<HTMLDivElement | null>(null)
  const panelHideGenerationRef = useRef(0)
  const capsulePointerRef = useRef<CapsulePointerState | null>(null)
  const minimalStageRef = useRef<CapsuleMinimalStage>('full')
  const minimalStageTimerRef = useRef<number | undefined>(undefined)
  const minimalRevealTimerRef = useRef<number | undefined>(undefined)
  const capsuleRef = useRef<HTMLElement | null>(null)
  const manualRefreshTimerRef = useRef<number | undefined>(undefined)
  const justRefreshedTimerRef = useRef<number | undefined>(undefined)
  const tabMotionTimerRef = useRef<number | undefined>(undefined)
  const teamBoardMotionTimerRef = useRef<number | undefined>(undefined)
  // "已是最新"提示停留几秒后自动回 idle
  const upToDateTimerRef = useRef<number | undefined>(undefined)
  // 局域网广播消息:panel 会话内消息流 + 胶囊当前展示消息(到达即切,无操作自动回)
  const [broadcastMessages, setBroadcastMessages] = useState<BroadcastMessage[]>([])
  const [capsuleMessage, setCapsuleMessage] = useState<BroadcastMessage | null>(null)
  const capsuleMessageTimerRef = useRef<number | undefined>(undefined)
  // 消息文本是否溢出胶囊:放得下就静态显示全文,溢出才启用跑马灯(方案C)
  const [capsuleMessageOverflow, setCapsuleMessageOverflow] = useState(false)
  const capsuleMessageTextRef = useRef<HTMLSpanElement | null>(null)
  // self peerId 在 bootstrap 后才知道,订阅回调里用 ref 读取避免闭包过期
  const selfPeerIdRef = useRef<string | undefined>(undefined)
  // 广播发送:输入、发送中、失败提示(区分未加入团队/发送过快)
  const [broadcastInput, setBroadcastInput] = useState('')
  const [broadcastSending, setBroadcastSending] = useState(false)
  const [broadcastSendError, setBroadcastSendError] = useState('')
  // 排行榜点赞事件:会话内收集,按目标成员聚合;超 24h 自动过期
  const [reactions, setReactions] = useState<ReactionMessage[]>([])
  // 点赞特效:收到赞后随机播放一种,id 变化强制重播,结束后置空恢复胶囊原样
  const [heartEffect, setHeartEffect] = useState<{ kind: HeartEffectKind; id: number } | null>(null)
  const heartEffectIdRef = useRef(0)
  const heartEffectTimerRef = useRef<number | undefined>(undefined)
  const lastHeartEffectKindRef = useRef<HeartEffectKind | undefined>(undefined)
  // 消息流容器:新消息到达时滚到底,保证最新可见
  const broadcastFeedRef = useRef<HTMLDivElement | null>(null)
  const announcementRef = useRef<HTMLElement | null>(null)
  // 三个视图共用同一个 .panel__content 滚动节点(React 按位置复用,不卸载),切换 tab 需手动重置滚动
  const panelContentRef = useRef<HTMLDivElement | null>(null)
  const announcementVisibleRef = useRef(false)
  const [announcement, setAnnouncement] = useState<AnnouncementState | null>(null)
  const hasResetWindow = snapshot.rateLimits.some((item) => item.resetsAt !== undefined)
  const needsDisplayClock =
    (windowRole === 'capsule' && hasResetWindow) ||
    (windowRole === 'panel' &&
      ((panelView === 'details' && hasResetWindow) ||
        (panelView === 'team' && announcement !== null)))
  const nowTick = useDisplayClock(needsDisplayClock, windowRole === 'panel')

  // 每次切换 tab 滚动回顶部
  useLayoutEffect(() => {
    panelContentRef.current?.scrollTo(0, 0)
  }, [panelView])

  useEffect(() => {
    // 团队或角色切换后，不保留上一个管理页的选择。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTeamView('rankings')
  }, [settings.teamGroup])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWindowKeeperStartTimeInput(settings.autoKeep5hWindowStartTime)
  }, [settings.autoKeep5hWindowStartTime])

  useEffect(() => {
    let active = true

    void window.codexStatus
      .bootstrap()
      .then((payload) => {
        if (!active) {
          return
        }

        setSnapshot(payload.snapshot)
        setSettings(payload.settings)
        setTeamAdminAllowed(payload.teamAdminAllowed === true)
        setIslandSnapshot(payload.island)
        setWindowPreferences(payload.window)
        setWindowRole(payload.role)
        setPanelView(payload.panelView)
        setAnnouncement(payload.announcement)
        if (payload.focusUpdate) {
          setFocusUpdatePending(true)
        }
        if (payload.focusTarget) {
          setFocusTargetPending(payload.focusTarget)
        }
        setCustomRefreshInput(String(payload.settings.refreshIntervalSeconds))
        setTeamNicknameInput(payload.settings.teamNickname ?? '')
        setTeamGroupInput(payload.settings.teamGroup ?? '')
        setAppVersion(payload.version)
        setReady(true)
      })
      .catch((error) => {
        if (!active) {
          return
        }

        setSnapshot({
          ...createEmptySnapshot(),
          issues: [error instanceof Error ? error.message : String(error)]
        })
        setReady(true)
      })

    const disposeSnapshot = window.codexStatus.onSnapshotUpdated((nextSnapshot) => {
      setSnapshot(nextSnapshot)
    })

    const disposePreferences = window.codexStatus.onPreferencesUpdated((payload) => {
      setSettings(payload.settings)
      setTeamAdminAllowed(payload.teamAdminAllowed === true)
      setWindowPreferences(payload.window)
      setCustomRefreshInput(String(payload.settings.refreshIntervalSeconds))
      setTeamNicknameInput(payload.settings.teamNickname ?? '')
      setTeamGroupInput(payload.settings.teamGroup ?? '')
    })

    const disposeIsland = window.codexStatus.onIslandUpdated(setIslandSnapshot)

    const disposeCommand = window.codexStatus.onCommand((payload) => {
      if (payload.type === 'reveal-panel') {
        setPanelRevealRequest((value) => value + 1)
        return
      }

      if (payload.panelView !== 'team') {
        announcementVisibleRef.current = false
        if (teamBoardMotionTimerRef.current !== undefined) {
          window.clearTimeout(teamBoardMotionTimerRef.current)
          teamBoardMotionTimerRef.current = undefined
        }
        setTeamBoardMotionActive(false)
      }
      if (tabMotionTimerRef.current !== undefined) {
        window.clearTimeout(tabMotionTimerRef.current)
        tabMotionTimerRef.current = undefined
      }
      setTabMotionView(null)
      setPanelView(payload.panelView)
      if (payload.focusUpdate) {
        setFocusUpdatePending(true)
      }
      if (payload.focusTarget) {
        setFocusTargetPending(payload.focusTarget)
      }
      setPanelRevealRequest((value) => value + 1)
    })

    // 订阅更新进度:主进程转发 autoUpdater 事件,据此驱动 UI 状态机
    const disposeUpdateProgress = window.codexStatus.onUpdateProgress((payload) => {
      switch (payload.stage) {
        case 'checking':
          setUpdateState('checking')
          break
        case 'available':
          setUpdateState('available')
          setUpdateVersion(payload.version ?? '')
          break
        case 'not-available':
          // 无更新:进 upToDate 态停留几秒回 idle,给用户明确反馈而非静默
          setUpdateError('')
          setUpdateState('upToDate')
          if (upToDateTimerRef.current !== undefined) {
            window.clearTimeout(upToDateTimerRef.current)
          }
          upToDateTimerRef.current = window.setTimeout(() => {
            setUpdateState('idle')
            upToDateTimerRef.current = undefined
          }, 3000)
          break
        case 'downloading':
          setUpdateState('downloading')
          setUpdateProgress(Math.round(payload.percent ?? 0))
          break
        case 'downloaded':
          setUpdateState('downloaded')
          break
        case 'error':
          setUpdateState('error')
          setUpdateError(payload.message ?? 'error')
          break
      }
    })

    // 订阅局域网广播消息:进会话流;非自己发的再驱动胶囊消息态(到达即切,重置回退定时器)
    const disposeBroadcast = window.codexStatus.onBroadcastMessage((message) => {
      setBroadcastMessages((previous) => [...previous, message].slice(-BROADCAST_FEED_LIMIT))
      if (message.senderPeerId === selfPeerIdRef.current) {
        return
      }
      setCapsuleMessage(message)
      if (capsuleMessageTimerRef.current !== undefined) {
        window.clearTimeout(capsuleMessageTimerRef.current)
      }
      if (minimalStageTimerRef.current !== undefined) {
        window.clearTimeout(minimalStageTimerRef.current)
      }
      if (minimalRevealTimerRef.current !== undefined) {
        window.clearTimeout(minimalRevealTimerRef.current)
      }
      capsuleMessageTimerRef.current = window.setTimeout(() => {
        setCapsuleMessage(null)
        capsuleMessageTimerRef.current = undefined
      }, BROADCAST_REVERT_MS)
    })

    const disposeAnnouncement = window.codexStatus.onAnnouncementUpdated((state) => {
      setAnnouncement(state)
    })

    // 订阅点赞事件:追加并裁剪非今日事件,聚合在渲染时按目标成员计算
    const disposeReaction = window.codexStatus.onReaction((reaction) => {
      setReactions((previous) => {
        const todayKey = localDayKey(Date.now())
        const pruned = previous.filter((r) => localDayKey(r.sentAt) === todayKey)
        return [...pruned, reaction]
      })
      // 别人给我点赞:胶囊整体播放爱心特效数秒,提供被赞的情绪价值
      if (reaction.action === 'add' && reaction.targetPeerId === selfPeerIdRef.current) {
        if (minimalStageRef.current === 'full') spawnHeartEffect()
      }
    })

    return () => {
      active = false
      if (manualRefreshTimerRef.current !== undefined) {
        window.clearTimeout(manualRefreshTimerRef.current)
      }
      if (justRefreshedTimerRef.current !== undefined) {
        window.clearTimeout(justRefreshedTimerRef.current)
      }
      if (tabMotionTimerRef.current !== undefined) {
        window.clearTimeout(tabMotionTimerRef.current)
      }
      if (teamBoardMotionTimerRef.current !== undefined) {
        window.clearTimeout(teamBoardMotionTimerRef.current)
      }
      if (upToDateTimerRef.current !== undefined) {
        window.clearTimeout(upToDateTimerRef.current)
      }
      if (heartEffectTimerRef.current !== undefined) {
        window.clearTimeout(heartEffectTimerRef.current)
      }
      if (capsuleMessageTimerRef.current !== undefined) {
        window.clearTimeout(capsuleMessageTimerRef.current)
      }
      disposeSnapshot()
      disposePreferences()
      disposeIsland()
      disposeCommand()
      disposeUpdateProgress()
      disposeBroadcast()
      disposeAnnouncement()
      disposeReaction()
    }
  }, [])

  useLayoutEffect(() => {
    minimalStageRef.current = minimalStage
  }, [minimalStage])

  useLayoutEffect(() => {
    if (windowRole !== 'capsule' || !capsuleRef.current) return
    const raw = window
      .getComputedStyle(capsuleRef.current)
      .getPropertyValue('--capsule-minimal-size')
    const size = Number.parseFloat(raw)
    if (Number.isFinite(size) && size >= 24 && size <= CAPSULE_MINIMAL_MAX_SIZE) {
      setMinimalBaseSize(Math.round(size))
    }
  }, [ready, windowRole, settings.theme])

  // API Key 模式胶囊:随快照刷新(每 30s)拉取今日 token,驱动缓存命中率进度条与今日用量
  useEffect(() => {
    if (windowRole !== 'capsule' || snapshot.authMode !== 'api') {
      return
    }
    let cancelled = false
    window.codexStatus
      .getTokenUsage('1d')
      .then((result) => {
        if (!cancelled) {
          setCapsuleUsage({ agentId: capsuleAgentId, usage: result })
        }
      })
      .catch(() => {
        // 同一 Agent 刷新失败时仍可显示它上次成功读取的用量。
      })
    return () => {
      cancelled = true
    }
  }, [windowRole, capsuleAgentId, snapshot.authMode, snapshot.generatedAt])

  const copy = COPY[settings.locale]
  const teamIdentity = parseTeamIdentity(settings.teamGroup)
  const isTeamAdmin =
    teamAdminAllowed && teamIdentity.valid && !!teamIdentity.group && teamIdentity.role === 'admin'
  const showActivityManagement = isTeamAdmin && teamView === 'management'
  const activityLabels = activityCopy(settings.locale)
  const fixedRefreshValues = REFRESH_INTERVAL_OPTIONS.map((option) => String(option))
  const isCustomRefreshInterval = !fixedRefreshValues.includes(
    String(settings.refreshIntervalSeconds)
  )
  const intervalControlValue = isCustomRefreshInterval
    ? 'custom'
    : String(settings.refreshIntervalSeconds)
  const canEditCustomRefresh = settings.refreshMode === 'auto' && isCustomRefreshInterval
  const isApiMode = snapshot.authMode === 'api'
  const isMultiQuotaMode = settings.capsuleContentMode === 'multi'
  const capsuleDataReady =
    snapshot.generatedAt !== undefined ||
    (isMultiQuotaMode &&
      Boolean(snapshot.capsuleQuotas?.codex || snapshot.capsuleQuotas?.antigravity))
  const canRefresh = isMultiQuotaMode || snapshot.canRefresh !== false
  const isCodex = settings.agentId === 'codex'
  const isAntigravity = settings.agentId === 'antigravity'
  const hasFiveHourWindow = snapshot.rateLimits.some(
    (windowState) => windowState.windowMinutes === FIVE_HOUR_QUOTA_MINUTES
  )
  const isWindowKeeperAvailable = isCodex && snapshot.authMode === 'chatgpt' && hasFiveHourWindow
  const sourceValue = isApiMode
    ? copy.apiModeSource
    : snapshot.rateLimitSource === 'none'
      ? copy.noData
      : snapshot.sourceHost
  const rateLimitWindows = (
    isAntigravity
      ? [...snapshot.rateLimits]
      : [...snapshot.rateLimits].sort((a, b) => {
          // Codex 等单组工具保持短窗口(5h)在前、长窗口(7d)在后
          const am = a.windowMinutes ?? 0
          const bm = b.windowMinutes ?? 0
          return am - bm
        })
  ).map((w) => ({
    ...w,
    label:
      settings.locale === 'zh-CN'
        ? w.label === '7d'
          ? '1周'
          : w.label === '5h'
            ? '5小时'
            : w.label.endsWith(' 7d')
              ? `${w.label.slice(0, -3)} 1周`
              : w.label.endsWith(' 5h')
                ? `${w.label.slice(0, -3)} 5小时`
                : w.label
        : w.label
  }))
  const cardWindows = rateLimitWindows
  const cardWindowCount = cardWindows.length
  // 胶囊:主指标取"剩余最少的窗口"(瓶颈),两窗口任一耗尽即代表不能用;无有效数据回退短窗口
  // 下游百分比/进度条/告急色/倒计时都走这个引用,单点改动即全量跟随
  const windowsWithRemaining = rateLimitWindows.filter(
    (w): w is typeof w & { remainingPercent: number } => Number.isFinite(w.remainingPercent)
  )
  const displayedRateLimit =
    windowsWithRemaining.length > 0
      ? windowsWithRemaining.reduce((best, w) =>
          w.remainingPercent < best.remainingPercent ? w : best
        )
      : rateLimitWindows[0]
  // Antigravity 只有明确的 5h 或 7d 窗口才使用胶囊周期标签。
  const selectedWindowMinutes =
    displayedRateLimit && quotaWindowMinutes(displayedRateLimit, snapshot.agentId)
  const hasCapsuleWindowBadge = !isAntigravity || isCapsuleQuotaPeriod(selectedWindowMinutes)
  const hasHoverQuota =
    snapshot.agentId === 'antigravity'
      ? rateLimitWindows.some((window) => isCapsuleQuotaPeriod(window.windowMinutes))
      : rateLimitWindows.length > 0
  const capsuleWindowBadge =
    !isApiMode && displayedRateLimit && hasCapsuleWindowBadge
      ? (selectedWindowMinutes ?? 0) >= 1440
        ? settings.locale === 'zh-CN'
          ? '1周'
          : '7d'
        : '5h'
      : ''
  // API Key 模式:无订阅额度窗口,主指标改为今日缓存命中率,左槽改为今日 token
  const apiTodayTotal = capsuleToday?.available === true ? capsuleToday.totals.total : undefined
  const apiTodayInput = capsuleToday?.available === true ? capsuleToday.totals.input : 0
  const apiTodayCached = capsuleToday?.available === true ? capsuleToday.totals.cachedInput : 0
  const apiCacheHit = apiTodayInput > 0 ? (apiTodayCached / apiTodayInput) * 100 : undefined
  const codexWeeklyQuota = snapshot.capsuleQuotas?.codex?.weekly
  const codexFiveHourQuota = snapshot.capsuleQuotas?.codex?.fiveHour
  const antigravityWeeklyQuota = snapshot.capsuleQuotas?.antigravity?.weekly
  const antigravityFiveHourQuota = snapshot.capsuleQuotas?.antigravity?.fiveHour
  const capsuleDisplayPercent = isApiMode
    ? apiCacheHit
    : settings.percentageMode === 'used'
      ? displayedRateLimit?.usedPercent
      : displayedRateLimit?.remainingPercent
  const capsulePercentText =
    capsuleDisplayPercent === undefined ? '--' : `${Math.round(capsuleDisplayPercent)}%`
  const capsuleProgressStyle = createMetricProgressStyle(
    capsuleDisplayPercent,
    isApiMode ? 'remaining' : settings.percentageMode,
    settings.theme
  )
  const capsuleResetAt = displayedRateLimit?.resetsAt
  const capsuleResetText = formatCountdownCapsule(capsuleResetAt, nowTick)
  // API Key 模式左槽:今日 token;OAuth 模式为窗口重置倒计时
  const capsuleWeeklyText = isApiMode
    ? apiTodayTotal === undefined
      ? '--'
      : formatCompactTokensDisplay(apiTodayTotal, settings.locale)
    : capsuleResetText
  // API Key 模式胶囊数值与自适应字号(长文本自动缩小,不出框)
  // 竖版仅 50px 宽,字号与最大宽度都比横版收紧
  const apiTokenText = isApiMode ? capsuleWeeklyText : ''
  const apiHitText = isApiMode ? capsulePercentText : ''
  const apiIsOrb = windowPreferences.viewMode === 'orb'
  const apiTokenFont = fitFontSize(apiTokenText, apiIsOrb ? 12 : 14, apiIsOrb ? 40 : 80)
  const apiHitFont = fitFontSize(apiHitText, apiIsOrb ? 12 : 14, apiIsOrb ? 44 : 64)
  const capsuleCreditText = snapshot.resetCredit?.expiresAt
    ? formatCountdownShort(snapshot.resetCredit.expiresAt, settings.locale)
    : ''
  const capsuleViewMode = windowPreferences.viewMode
  // 告急:remaining 模式剩余<20%,used 模式已用>80%,触发进度条呼吸提醒
  const goodScore =
    capsuleDisplayPercent === undefined
      ? undefined
      : settings.percentageMode === 'remaining'
        ? capsuleDisplayPercent
        : 100 - capsuleDisplayPercent
  const isCritical = !isApiMode && goodScore !== undefined && goodScore < 20
  // 胶囊中部指标盒(百分比+进度条):OAuth 显示额度,API 模式显示缓存命中率
  const capsuleMetricBox = (
    <div className="capsule__metric-box">
      <div
        className={`capsule__percent${justRefreshed ? ' is-just-refreshed' : ''}${isCritical ? ' is-critical' : ''}`}
      >
        {capsulePercentText}
      </div>
      <span className="capsule__progress" aria-hidden="true">
        <span />
      </span>
    </div>
  )
  // 胶囊左槽:OAuth 为窗口重置倒计时(沙漏),API 模式为今日 token(由 ApiCapsuleStat 渲染)
  const capsuleWeeklyOrb = (
    <div className="capsule__weekly">
      <HourglassIcon />
      <span>{capsuleWeeklyText}</span>
    </div>
  )

  // API 单组和多 Agent 内容均按自然尺寸请求窗口大小。
  useLayoutEffect(() => {
    if (
      (!isApiMode && !isMultiQuotaMode) ||
      windowRole !== 'capsule' ||
      minimalStage !== 'full' ||
      capsuleMessage !== null
    ) {
      return
    }
    const section = capsuleRef.current
    if (!section) {
      return
    }
    let active = true
    const measure = (): void => {
      if (!active) return
      const prevWidth = section.style.width
      const prevHeight = section.style.height
      section.style.width = 'max-content'
      section.style.height = 'max-content'
      const width = section.offsetWidth
      const height = section.offsetHeight
      section.style.width = prevWidth
      section.style.height = prevHeight
      if (width > 0 && height > 0) {
        void window.codexStatus.setCapsuleSize({
          width,
          height,
          viewMode: capsuleViewMode,
          contentMode: isMultiQuotaMode ? 'multi' : 'single'
        })
      }
    }
    measure()
    if (document.fonts?.status === 'loading') void document.fonts.ready.then(measure)
    return () => {
      active = false
    }
  }, [
    isApiMode,
    isMultiQuotaMode,
    windowRole,
    apiTokenText,
    apiHitText,
    codexWeeklyQuota,
    codexFiveHourQuota,
    antigravityWeeklyQuota,
    antigravityFiveHourQuota,
    capsuleViewMode,
    minimalStage,
    capsuleMessage,
    settings.theme,
    settings.locale,
    settings.percentageMode
  ])
  const isQuotaTeamBoardAvailable = isAntigravity || (isCodex && snapshot.authMode === 'chatgpt')
  const effectiveTeamBoardMode =
    !isQuotaTeamBoardAvailable && teamBoardMode === 'quota' ? 'tokens' : teamBoardMode
  const isTeamUsageBoard = effectiveTeamBoardMode !== 'quota'
  const teamQuotaTitle = isAntigravity ? copy.teamGeminiBoard : copy.teamBoard
  const rankingPeers =
    windowRole === 'panel' && panelView === 'team' && !showActivityManagement
      ? snapshot.teamPeers
      : undefined
  const [teamBoardPeers, teamUsageMax] = useMemo((): [TeamPeer[], number] => {
    if (!rankingPeers?.length) return [[], 0]
    if (effectiveTeamBoardMode === 'quota')
      return [rankTeamQuotaPeers(rankingPeers, isAntigravity), 0]

    // 缺值排在有效的 0 之后，首位的用量是进度条的基准。
    const metric = effectiveTeamBoardMode === 'cost' ? 'costUsage' : 'tokenUsage'
    const ranked = [...rankingPeers].sort(
      (a, b) => (b[metric]?.[teamUsageWindow] ?? -1) - (a[metric]?.[teamUsageWindow] ?? -1)
    )
    return [ranked, Math.max(0, ranked[0]?.[metric]?.[teamUsageWindow] ?? 0)]
  }, [rankingPeers, effectiveTeamBoardMode, isAntigravity, teamUsageWindow])
  // 本机 peer 标识:供回声过滤(自己发的消息只进 panel 流,不驱动胶囊切换)
  const selfPeerId = snapshot.teamPeers?.find((peer) => peer.isSelf)?.id
  useEffect(() => {
    selfPeerIdRef.current = selfPeerId
  }, [selfPeerId])
  // 组内最高版本(含 self):排行榜"最新"基准,低于它的成员标黄点
  const maxAppVersion = useMemo(
    () =>
      snapshot.teamPeers?.reduce<string | undefined>(
        (max, peer) =>
          peer.appVersion !== undefined &&
          (max === undefined || compareSemver(peer.appVersion, max) > 0)
            ? peer.appVersion
            : max,
        undefined
      ),
    [snapshot.teamPeers]
  )
  // 点赞聚合:同一发送者对同一成员以最后一次动作生效,非今日事件不计(与 token 榜 1d 同为自然日)
  function aggregateReactions(targetPeerId: string): { count: number; selfLiked: boolean } {
    const todayKey = localDayKey(Date.now())
    const likedBy = new Map<string, boolean>()
    for (const r of reactions) {
      if (r.targetPeerId !== targetPeerId || localDayKey(r.sentAt) !== todayKey) continue
      likedBy.set(r.senderPeerId, r.action === 'add')
    }
    let count = 0
    for (const liked of likedBy.values()) {
      if (liked) count++
    }
    return { count, selfLiked: likedBy.get(selfPeerIdRef.current ?? '') === true }
  }
  // 版本角标跳转:进设置页后滚动到检查更新区(about-row),完成后清除一次性标志
  useEffect(() => {
    if (panelView === 'settings' && focusUpdatePending) {
      aboutRowRef.current?.scrollIntoView({ block: 'nearest' })
      // 这是一次性定位标志,滚动完成后必须清除;否则后续设置页打开会重复定位。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setFocusUpdatePending(false)
    }
  }, [panelView, focusUpdatePending])

  // panel 重新打开时重置更新态为 idle,打破 downloaded 死端
  // 场景:1.1.5 下载完不装、1.1.6 发布后重开 panel → 重置 → 重新检查能跳到 1.1.6
  // panel 内切 tab 不碰 panelRevealRequest,不会触发;红点进来(focusUpdatePending)不打断;
  // 下载中(downloading)不打断。依赖数组只放 reveal 计数,避免 updateState 变化误触发
  useEffect(() => {
    if (!focusUpdatePending && updateState !== 'downloading') {
      // 面板重新打开时重置更新态,保留现有生命周期时序。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setUpdateState('idle')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelRevealRequest])

  useEffect(() => {
    if (panelView !== 'team' || !focusTargetPending) {
      return
    }

    const target =
      focusTargetPending === 'announcement' ? announcementRef.current : broadcastFeedRef.current
    if (!target) {
      return
    }
    target.scrollIntoView({ block: 'nearest' })
    if (focusTargetPending === 'announcement') {
      announcementRef.current?.focus({ preventScroll: true })
    }
    setFocusTargetPending(null)
  }, [panelView, focusTargetPending, announcement?.message.id])

  // 只有当前公告卡片进入前台可视区才自动已读；按 id 上报，旧卡片不能误清新公告。
  useEffect(() => {
    if (windowRole !== 'panel' || panelView !== 'team' || !announcement) {
      return
    }

    const element = announcementRef.current
    if (!element) {
      return
    }

    const announcementId = announcement.message.id
    const markIfVisible = (): void => {
      if (
        announcementVisibleRef.current &&
        document.visibilityState === 'visible' &&
        document.hasFocus()
      ) {
        void window.codexStatus.markAnnouncementRead(announcementId)
      }
    }
    const observer = new IntersectionObserver(([entry]) => {
      announcementVisibleRef.current = entry.isIntersecting
      markIfVisible()
    })
    observer.observe(element)
    window.addEventListener('focus', markIfVisible)
    document.addEventListener('visibilitychange', markIfVisible)
    return () => {
      announcementVisibleRef.current = false
      observer.disconnect()
      window.removeEventListener('focus', markIfVisible)
      document.removeEventListener('visibilitychange', markIfVisible)
    }
  }, [windowRole, panelView, announcement?.message.id])

  // 新消息入流后把 feed 滚到底,最新可见
  useEffect(() => {
    const feed = broadcastFeedRef.current
    if (feed) {
      feed.scrollTop = feed.scrollHeight
    }
  }, [broadcastMessages.length])
  // 胶囊消息态跑马灯:文本越长滚动越慢,夹在 6s~20s
  const capsuleMarqueeDuration = capsuleMessage
    ? Math.max(
        CAPSULE_MARQUEE_MIN_MS,
        Math.min(CAPSULE_MARQUEE_MAX_MS, capsuleMessage.text.length * CAPSULE_MARQUEE_PER_CHAR_MS)
      )
    : CAPSULE_MARQUEE_MIN_MS
  const capsuleMessageLabel = capsuleMessage
    ? capsuleMessage.senderNickname || copy.teamAnonymous
    : ''
  // 测量单份文本是否超过胶囊可视区:横版比宽度,竖版比高度;超了才滚动
  useLayoutEffect(() => {
    const text = capsuleMessageTextRef.current
    const container = text?.closest<HTMLDivElement>('.capsule__message')
    if (!capsuleMessage || !text || !container) {
      setCapsuleMessageOverflow(false)
      return
    }
    const overflows =
      capsuleViewMode === 'orb'
        ? text.offsetHeight > container.clientHeight
        : text.offsetWidth > container.clientWidth
    setCapsuleMessageOverflow(overflows)
  }, [capsuleMessage, capsuleMessageLabel, capsuleViewMode])
  const hasUpdate =
    updateState === 'available' || updateState === 'downloading' || updateState === 'downloaded'
  // P2P 版本落后:组内广播的最高版本高于本地即提示;与 GitHub 红点角标不叠加
  const selfOutdated =
    appVersion !== '' && maxAppVersion !== undefined && compareSemver(appVersion, maxAppVersion) < 0
  const showOutdatedBadge = selfOutdated && !hasUpdate
  const capsuleAlert = resolveCapsuleAlert(
    hasUpdate,
    announcement?.unread === true,
    showOutdatedBadge,
    capsuleMessage !== null
  )
  const showMinimalBall = minimalStage === 'minimal' || minimalStage === 'expanding'
  const canEnterMinimal =
    settings.capsuleMinimalMode &&
    windowRole === 'capsule' &&
    snapshot.generatedAt !== undefined &&
    capsuleMessage === null &&
    minimalStage === 'full' &&
    !pointerInsideCapsule
  const minimalRemainingPercent = isApiMode
    ? undefined
    : clampProgressPercent(displayedRateLimit?.remainingPercent)
  const minimalQuotaWindows =
    isApiMode || !showMinimalBall
      ? []
      : windowsWithRemaining
          .map((window) => ({
            ...window,
            windowMinutes: quotaWindowMinutes(window, snapshot.agentId)
          }))
          .sort(
            (a, b) =>
              (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity) ||
              a.id.localeCompare(b.id)
          )
  const { size: minimalDiameter, weeklyOnly } = getMinimalQuotaLayout(
    minimalBaseSize,
    minimalQuotaWindows
  )
  const minimalValueText = isApiMode
    ? apiTokenText
    : minimalRemainingPercent === undefined
      ? '--'
      : String(Math.round(minimalRemainingPercent))
  const minimalValueColor = isApiMode
    ? undefined
    : resolveMinimalMetricColor(minimalRemainingPercent, settings.theme)
  // 外环只占新增的空间，字号仍以主题的单环直径计算。
  const minimalValueFont = fitFontSize(
    minimalValueText,
    Math.max(10, Math.round(minimalBaseSize * 0.36)),
    Math.max(16, minimalBaseSize - 8)
  )
  const adjustedMinimalValueFont =
    settings.theme === 'memphis' && !isApiMode ? Math.min(minimalValueFont, 12) : minimalValueFont
  const minimalQuotaDescription =
    minimalQuotaWindows.length > 1
      ? minimalQuotaWindows.map((w) => `${w.label} ${Math.round(w.remainingPercent)}%`).join(', ')
      : `${minimalValueText}${minimalRemainingPercent === undefined ? '' : '%'}${capsuleWindowBadge ? `, ${capsuleWindowBadge}` : ''}`
  const capsuleAriaLabel =
    showMinimalBall && !isApiMode && capsuleAlert === 'default'
      ? `${copy.remaining} ${minimalQuotaDescription}`
      : capsuleAlert === 'red' || capsuleAlert === 'yellow'
        ? copy.checkUpdate
        : capsuleAlert === 'blue'
          ? copy.announcementUnread
          : capsuleAlert === 'message'
            ? copy.capsuleMessageAria
            : copy.details
  const capsuleClassName = [
    'capsule',
    `capsule--${capsuleViewMode}`,
    capsuleAlert === 'red' ? 'has-update' : '',
    capsuleAlert === 'blue' ? 'has-announcement' : '',
    capsuleAlert === 'yellow' ? 'is-outdated' : '',
    snapshot.isRefreshing ? 'is-refreshing' : '',
    manualRefreshActive ? 'is-manual-refreshing' : '',
    canRefresh ? '' : 'is-static',
    capsulePointerActive ? 'is-dragging' : '',
    showMinimalBall ? 'capsule--minimal' : '',
    minimalStage === 'expanding' ? 'is-minimal-leaving' : '',
    minimalStage === 'collapsing' ? 'is-collapsing' : '',
    minimalReveal ? 'is-revealing' : ''
  ]
    .filter(Boolean)
    .join(' ')

  useLayoutEffect(() => {
    if (windowRole !== 'panel') return
    return window.codexStatus.onPanelVisibilityChanged((visible) => {
      if (visible) return
      panelHideGenerationRef.current++
      setPanelVisible(false)
    })
  }, [windowRole])

  // panel 窗口显示时机:原生 show 可能只为透明预绘制，等主进程确认页面揭幕后才拉取详情数据。
  useLayoutEffect(() => {
    if (!ready || windowRole !== 'panel') {
      return
    }

    let active = true
    let revealFrame = 0
    const commitFrame = window.requestAnimationFrame(() => {
      revealFrame = window.requestAnimationFrame(() => {
        const hideGeneration = panelHideGenerationRef.current
        void window.codexStatus
          .notifyPanelReady()
          .then(() => window.codexStatus.getPanelVisibility())
          .then((visible) => {
            if (active && hideGeneration === panelHideGenerationRef.current)
              setPanelVisible(visible)
          })
          .catch(() => undefined)
      })
    })

    return () => {
      active = false
      window.cancelAnimationFrame(commitFrame)
      if (revealFrame !== 0) {
        window.cancelAnimationFrame(revealFrame)
      }
    }
  }, [ready, windowRole, panelRevealRequest])

  // 胶囊显示时机:普通模式等当前 Agent 数据,多组模式可由任一组先显示。
  // 无数据不通知 → 启动空快照阶段胶囊保持隐藏,避免先大后小闪烁。
  // 双 rAF 等内容完成一帧绘制再 show,对齐 panel 的防旧帧先露做法。
  useLayoutEffect(() => {
    if (!ready || windowRole !== 'capsule') {
      return
    }
    if (!capsuleDataReady) {
      return
    }

    let revealFrame = 0
    const commitFrame = window.requestAnimationFrame(() => {
      revealFrame = window.requestAnimationFrame(() => {
        void window.codexStatus.notifyCapsuleReady()
      })
    })

    return () => {
      window.cancelAnimationFrame(commitFrame)
      if (revealFrame !== 0) {
        window.cancelAnimationFrame(revealFrame)
      }
    }
  }, [ready, windowRole, capsuleDataReady])

  useEffect(() => {
    if (!canEnterMinimal) return
    const timer = window.setTimeout(() => {
      setMinimalStage('collapsing')
      minimalStageTimerRef.current = window.setTimeout(() => {
        minimalStageTimerRef.current = undefined
        setMinimalStage('minimal')
      }, CAPSULE_MINIMAL_COLLAPSE_MS)
    }, CAPSULE_MINIMAL_TRIGGER_MS)
    return () => window.clearTimeout(timer)
  }, [canEnterMinimal])

  useEffect(() => {
    if (!ready || windowRole !== 'capsule') return
    if (!pointerInsideCapsule || capsulePointerActive || isApiMode || !hasHoverQuota) {
      void window.codexStatus.setCapsuleHoverVisible(false)
      return
    }
    const timer = window.setTimeout(() => {
      void window.codexStatus.setCapsuleHoverVisible(true)
    }, 320)
    return () => {
      window.clearTimeout(timer)
      void window.codexStatus.setCapsuleHoverVisible(false)
    }
  }, [ready, windowRole, pointerInsideCapsule, capsulePointerActive, isApiMode, hasHoverQuota])

  useEffect(() => {
    if (capsuleMessage === null) return
    if (minimalStageRef.current === 'collapsing') cancelCapsuleCollapse()
    else if (minimalStageRef.current !== 'full') startCapsuleExpand()
  }, [capsuleMessage?.id])

  useEffect(() => {
    if (settings.capsuleMinimalMode) return
    if (minimalStageRef.current === 'collapsing') cancelCapsuleCollapse()
    else if (minimalStageRef.current !== 'full') startCapsuleExpand()
  }, [settings.capsuleMinimalMode])

  function cancelCapsuleCollapse(): void {
    if (minimalStageTimerRef.current !== undefined) {
      window.clearTimeout(minimalStageTimerRef.current)
      minimalStageTimerRef.current = undefined
    }
    setMinimalStage('full')
  }

  function startCapsuleExpand(): void {
    if (minimalStageRef.current === 'full') return
    if (minimalStageTimerRef.current !== undefined) {
      window.clearTimeout(minimalStageTimerRef.current)
    }
    setMinimalStage('expanding')
    minimalStageTimerRef.current = window.setTimeout(() => {
      minimalStageTimerRef.current = undefined
      void exitCapsuleMinimal()
    }, CAPSULE_MINIMAL_LEAVE_MS)
  }

  async function exitCapsuleMinimal(): Promise<void> {
    try {
      await window.codexStatus.setCapsuleMinimal({ enabled: false })
    } catch {
      // IPC 失败时仍恢复渲染态,避免胶囊卡在过渡状态
    }
    setMinimalAnchor(undefined)
    setMinimalStage('full')
    setMinimalReveal(true)
    if (minimalRevealTimerRef.current !== undefined) {
      window.clearTimeout(minimalRevealTimerRef.current)
    }
    minimalRevealTimerRef.current = window.setTimeout(() => {
      minimalRevealTimerRef.current = undefined
      setMinimalReveal(false)
    }, CAPSULE_MINIMAL_REVEAL_MS)
  }

  function closePanel(): void {
    setPanelView('details')
    void window.codexStatus.closePanel()
  }

  // 手动检查更新:无更新(含 dev 环境)进 upToDate 态停留几秒,给用户明确反馈
  async function handleCheckUpdate(): Promise<void> {
    setUpdateState('checking')
    setUpdateError('')
    if (upToDateTimerRef.current !== undefined) {
      window.clearTimeout(upToDateTimerRef.current)
    }
    try {
      const result = await window.codexStatus.checkForUpdate()
      if (result.available) {
        setUpdateState('available')
        setUpdateVersion(result.version ?? '')
      } else {
        setUpdateState('upToDate')
        upToDateTimerRef.current = window.setTimeout(() => {
          setUpdateState('idle')
          upToDateTimerRef.current = undefined
        }, 3000)
      }
    } catch (error) {
      setUpdateState('error')
      setUpdateError(error instanceof Error ? error.message : String(error))
    }
  }

  async function handleDownloadUpdate(): Promise<void> {
    setUpdateState('downloading')
    setUpdateProgress(0)
    try {
      await window.codexStatus.downloadUpdate()
    } catch (error) {
      setUpdateState('error')
      setUpdateError(error instanceof Error ? error.message : String(error))
    }
  }

  function handleInstallUpdate(): void {
    void window.codexStatus.installUpdate()
  }

  async function retryAntigravitySidecarInstall(): Promise<void> {
    setAntigravityInstall({ pending: true })
    try {
      await window.codexStatus.installAntigravitySidecar()
      setAntigravityInstall({ pending: false })
    } catch (error) {
      setAntigravityInstall({
        pending: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  async function handleRefresh(): Promise<void> {
    if (!canRefresh) {
      return
    }

    showManualRefreshFeedback()

    try {
      const nextSnapshot = await window.codexStatus.refreshStatus()
      setSnapshot(nextSnapshot)
      triggerJustRefreshed()
    } catch (error) {
      recordSnapshotIssue(error)
    }
  }

  // 刷新成功后触发百分比弹跳反馈(680ms),与手动刷新扫光错开一点
  function triggerJustRefreshed(): void {
    if (justRefreshedTimerRef.current !== undefined) {
      window.clearTimeout(justRefreshedTimerRef.current)
    }
    setJustRefreshed(true)
    justRefreshedTimerRef.current = window.setTimeout(() => {
      setJustRefreshed(false)
      justRefreshedTimerRef.current = undefined
    }, MANUAL_REFRESH_FEEDBACK_MS)
  }

  function showManualRefreshFeedback(): void {
    setManualRefreshActive(true)
    if (manualRefreshTimerRef.current !== undefined) {
      window.clearTimeout(manualRefreshTimerRef.current)
    }

    manualRefreshTimerRef.current = window.setTimeout(() => {
      setManualRefreshActive(false)
      manualRefreshTimerRef.current = undefined
    }, MANUAL_REFRESH_FEEDBACK_MS)
  }

  function handleCapsulePointerDown(event: React.PointerEvent<HTMLElement>): void {
    void window.codexStatus.setCapsuleHoverVisible(false)
    if (event.button !== 0) {
      return
    }

    if (minimalStageRef.current !== 'full') {
      if (minimalStageRef.current === 'collapsing') cancelCapsuleCollapse()
      else startCapsuleExpand()
      return
    }

    const bounds = event.currentTarget.getBoundingClientRect()
    capsulePointerRef.current = {
      pointerId: event.pointerId,
      originScreenX: event.screenX,
      originScreenY: event.screenY,
      offsetX: event.clientX - bounds.left,
      offsetY: event.clientY - bounds.top,
      hasDragged: false
    }
    setCapsulePointerActive(true)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function handleCapsulePointerMove(event: React.PointerEvent<HTMLElement>): void {
    const pointerState = capsulePointerRef.current
    if (!pointerState || pointerState.pointerId !== event.pointerId) {
      return
    }

    const distance = Math.hypot(
      event.screenX - pointerState.originScreenX,
      event.screenY - pointerState.originScreenY
    )
    if (distance < CAPSULE_CLICK_DRAG_DISTANCE && !pointerState.hasDragged) {
      return
    }

    pointerState.hasDragged = true
    event.preventDefault()

    void window.codexStatus
      .moveCapsuleWindow({
        screenX: event.screenX,
        screenY: event.screenY,
        offsetX: pointerState.offsetX,
        offsetY: pointerState.offsetY
      })
      .then((nextWindowPreferences) => {
        setWindowPreferences(nextWindowPreferences)
      })
      .catch(recordSnapshotIssue)
  }

  function handleCapsulePointerUp(event: React.PointerEvent<HTMLElement>): void {
    void finishCapsulePointer(event, true)
  }

  function handleCapsulePointerCancel(event: React.PointerEvent<HTMLElement>): void {
    void finishCapsulePointer(event, false)
  }

  function handleCapsulePointerEnter(): void {
    setPointerInsideCapsule(true)
    if (minimalStageRef.current === 'collapsing') cancelCapsuleCollapse()
    else if (minimalStageRef.current !== 'full') startCapsuleExpand()
  }

  function handleCapsulePointerLeave(): void {
    setPointerInsideCapsule(false)
    void window.codexStatus.setCapsuleHoverVisible(false)
  }

  // 排除上一次形态,避免随机连续重复让特效库显得单调
  function spawnHeartEffect(): void {
    const availableKinds = HEART_EFFECT_KINDS.filter(
      (kind) => kind !== lastHeartEffectKindRef.current
    )
    const kind = availableKinds[Math.floor(Math.random() * availableKinds.length)]
    lastHeartEffectKindRef.current = kind
    const id = ++heartEffectIdRef.current
    setHeartEffect({ kind, id })
    if (heartEffectTimerRef.current !== undefined) {
      window.clearTimeout(heartEffectTimerRef.current)
    }
    heartEffectTimerRef.current = window.setTimeout(() => {
      heartEffectTimerRef.current = undefined
      setHeartEffect(null)
    }, HEART_EFFECT_DURATION_MS)
  }

  async function finishCapsulePointer(
    event: React.PointerEvent<HTMLElement>,
    shouldRefreshOnClick: boolean
  ): Promise<void> {
    const pointerState = capsulePointerRef.current
    if (!pointerState || pointerState.pointerId !== event.pointerId) {
      return
    }

    capsulePointerRef.current = null
    setCapsulePointerActive(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }

    if (pointerState.hasDragged) {
      try {
        const nextWindowPreferences = await window.codexStatus.finishCapsuleWindowDrag()
        setWindowPreferences(nextWindowPreferences)
      } catch (error) {
        recordSnapshotIssue(error)
      }
      return
    }

    if (shouldRefreshOnClick) {
      openCapsuleTarget()
    }
  }

  function clearCapsuleMessage(): void {
    setCapsuleMessage(null)
    if (capsuleMessageTimerRef.current !== undefined) {
      window.clearTimeout(capsuleMessageTimerRef.current)
      capsuleMessageTimerRef.current = undefined
    }
  }

  // 单一优先级同时决定角标颜色与跳转目标，避免视觉提示和点击行为分叉。
  function openCapsuleTarget(): void {
    if (capsuleAlert === 'red' || capsuleAlert === 'yellow') {
      void window.codexStatus.showPanel('settings', { focusUpdate: true, forceOpen: true })
      return
    }
    if (capsuleAlert === 'blue') {
      void window.codexStatus.showPanel('team', {
        focusTarget: 'announcement',
        forceOpen: true
      })
      return
    }
    if (capsuleAlert === 'message') {
      clearCapsuleMessage()
      void window.codexStatus.showPanel('team', { focusTarget: 'messages', forceOpen: true })
      return
    }
    void window.codexStatus.showPanel('details')
  }

  function handleCapsuleKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
    if (event.key !== 'Enter' && event.key !== ' ') {
      return
    }

    event.preventDefault()
    if (minimalStageRef.current !== 'full') {
      if (minimalStageRef.current === 'collapsing') cancelCapsuleCollapse()
      else startCapsuleExpand()
      return
    }
    openCapsuleTarget()
  }

  function handlePanelViewChange(view: PanelView): void {
    if (view === panelView) {
      return
    }
    if (view !== 'team') {
      announcementVisibleRef.current = false
      if (teamBoardMotionTimerRef.current !== undefined) {
        window.clearTimeout(teamBoardMotionTimerRef.current)
        teamBoardMotionTimerRef.current = undefined
      }
      setTeamBoardMotionActive(false)
    } else {
      startTeamBoardMotion()
    }
    if (tabMotionTimerRef.current !== undefined) {
      window.clearTimeout(tabMotionTimerRef.current)
    }
    setTabMotionView(view)
    setPanelView(view)
    tabMotionTimerRef.current = window.setTimeout(() => {
      setTabMotionView(null)
      tabMotionTimerRef.current = undefined
    }, PANEL_TAB_MOTION_CLEAR_MS)
  }

  function startTeamBoardMotion(): void {
    if (teamBoardMotionTimerRef.current !== undefined) {
      window.clearTimeout(teamBoardMotionTimerRef.current)
    }
    setTeamBoardMotionActive(true)
    teamBoardMotionTimerRef.current = window.setTimeout(() => {
      setTeamBoardMotionActive(false)
      teamBoardMotionTimerRef.current = undefined
    }, TEAM_BOARD_MOTION_CLEAR_MS)
  }

  function handleTeamBoardModeChange(value: string): void {
    const mode = value as 'quota' | 'tokens' | 'cost'
    if (mode === teamBoardMode) {
      return
    }
    startTeamBoardMotion()
    setTeamBoardMode(mode)
  }

  function handleTeamUsageWindowChange(value: string): void {
    const usageWindow = value as UsageWindow
    if (usageWindow === teamUsageWindow) {
      return
    }
    startTeamBoardMotion()
    setTeamUsageWindow(usageWindow)
  }

  function recordSnapshotIssue(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    setSnapshot((previous) => ({
      ...previous,
      isRefreshing: false,
      issues: Array.from(new Set([message, ...previous.issues])).slice(0, 6)
    }))
  }

  // 发送广播:成功清输入(自己消息经主进程回显进 feed);失败按原因提示,保留输入
  async function handleBroadcastSend(): Promise<void> {
    const text = broadcastInput.trim()
    if (!text || broadcastSending) {
      return
    }
    setBroadcastSending(true)
    setBroadcastSendError('')
    try {
      const result = await window.codexStatus.sendBroadcast(text)
      if (result.ok) {
        setBroadcastInput('')
      } else {
        setBroadcastSendError(
          result.reason === 'not-in-team'
            ? copy.broadcastNotInTeam
            : result.reason === 'too-long'
              ? copy.broadcastInvalid
              : copy.broadcastRateLimited
        )
      }
    } catch {
      // IPC 异常:静默保留输入,不误导用户
    } finally {
      setBroadcastSending(false)
    }
  }

  // 点赞 toggle:按当前聚合状态决定 add/remove;失败静默(未入组时榜单不显示入口,正常不会触发)
  async function handleReactionToggle(targetPeerId: string): Promise<void> {
    const selfLiked = aggregateReactions(targetPeerId).selfLiked
    await window.codexStatus.sendReaction(targetPeerId, selfLiked ? 'remove' : 'add')
  }

  // 消息时间戳:当天只显示 HH:mm,跨天带日期(会话内实时,消息不会太旧)
  function formatMessageTime(sentAt: number): string {
    const date = new Date(sentAt)
    const today = new Date()
    const sameDay = date.toDateString() === today.toDateString()
    const time = date.toLocaleTimeString(settings.locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })
    return sameDay ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`
  }

  async function handleSettingsPatch(patch: Partial<AppSettings>): Promise<void> {
    const previousSettings = settings
    setSettings({
      ...settings,
      ...patch
    })

    try {
      const payload = await window.codexStatus.updateSettings(patch)
      setSettings(payload.settings)
      setTeamAdminAllowed(payload.teamAdminAllowed === true)
    } catch {
      setSettings(previousSettings)
    }
  }

  function commitWindowKeeperStartTime(): void {
    if (!settings.autoKeep5hWindow || !isWindowKeeperStartTime(windowKeeperStartTimeInput)) {
      setWindowKeeperStartTimeInput(settings.autoKeep5hWindowStartTime)
      return
    }

    if (windowKeeperStartTimeInput !== settings.autoKeep5hWindowStartTime) {
      void handleSettingsPatch({ autoKeep5hWindowStartTime: windowKeeperStartTimeInput })
    }
  }

  function commitCustomRefreshInterval(): void {
    if (!canEditCustomRefresh) {
      setCustomRefreshInput(String(settings.refreshIntervalSeconds))
      return
    }

    const parsed = Number.parseInt(customRefreshInput, 10)
    if (!Number.isFinite(parsed)) {
      setCustomRefreshInput(String(settings.refreshIntervalSeconds))
      return
    }

    const normalized = normalizeCustomRefreshInterval(parsed)
    setCustomRefreshInput(String(normalized))
    if (normalized !== settings.refreshIntervalSeconds) {
      void handleSettingsPatch({ refreshIntervalSeconds: normalized })
    }
  }

  // 团队昵称:trim 后提交;空串保存为 undefined(主进程 normalizeSettings 兜底)
  function commitTeamNickname(): void {
    const trimmed = teamNicknameInput.trim()
    setTeamNicknameInput(trimmed)
    const normalized = trimmed.length > 0 ? trimmed : undefined
    if (normalized !== settings.teamNickname) {
      void handleSettingsPatch({ teamNickname: normalized })
    }
  }

  function commitTeamGroup(): void {
    const trimmed = teamGroupInput.trim()
    setTeamGroupInput(trimmed)
    const normalized = trimmed.length > 0 ? trimmed : undefined
    if (normalized !== settings.teamGroup) {
      void handleSettingsPatch({ teamGroup: normalized })
    }
  }

  function selectRefreshInterval(value: string): void {
    if (value === 'custom') {
      const parsed = Number.parseInt(customRefreshInput, 10)
      const candidate = Number.isFinite(parsed)
        ? normalizeCustomRefreshInterval(parsed)
        : DEFAULT_CUSTOM_REFRESH_INTERVAL_SECONDS
      const nextValue = isFixedRefreshInterval(candidate)
        ? DEFAULT_CUSTOM_REFRESH_INTERVAL_SECONDS
        : candidate

      setCustomRefreshInput(String(nextValue))
      void handleSettingsPatch({ refreshIntervalSeconds: nextValue })
      return
    }

    const nextValue = Number(value)
    setCustomRefreshInput(String(nextValue))
    void handleSettingsPatch({
      refreshIntervalSeconds: nextValue
    })
  }

  if (!ready) {
    return <div className="app-shell" />
  }

  if (windowRole === 'capsule') {
    return (
      <div className="app-shell app-shell--capsule" data-theme={settings.theme}>
        <main className="widget">
          <section
            ref={capsuleRef}
            aria-label={capsuleAriaLabel}
            aria-describedby={
              isMultiQuotaMode && !showMinimalBall && !capsuleMessage
                ? 'quota-codex quota-antigravity'
                : undefined
            }
            className={capsuleClassName}
            data-drawing-anchor={showMinimalBall && minimalAnchor ? true : undefined}
            style={
              showMinimalBall && minimalAnchor
                ? ({
                    ...capsuleProgressStyle,
                    '--capsule-anchor-x': `${minimalAnchor.x}px`,
                    '--capsule-anchor-y': `${minimalAnchor.y}px`,
                    '--capsule-drawing-size': `${minimalAnchor.size}px`
                  } as CSSProperties)
                : capsuleProgressStyle
            }
            onKeyDown={handleCapsuleKeyDown}
            onLostPointerCapture={handleCapsulePointerCancel}
            onPointerCancel={handleCapsulePointerCancel}
            onPointerDown={handleCapsulePointerDown}
            onPointerEnter={handleCapsulePointerEnter}
            onPointerLeave={handleCapsulePointerLeave}
            onPointerMove={handleCapsulePointerMove}
            onPointerUp={handleCapsulePointerUp}
            role="button"
            tabIndex={0}
          >
            <span className="capsule__deco" aria-hidden="true" />
            {showMinimalBall ? (
              <MinimalCapsuleViewport
                onAnchor={setMinimalAnchor}
                sourceKey={capsuleAgentId}
                anchorSize={getMinimalCapsuleSize(minimalBaseSize, 2)}
                leaving={minimalStage === 'expanding'}
                onResizeError={exitCapsuleMinimal}
                theme={settings.theme}
                valueText={minimalValueText}
                valueColor={minimalValueColor}
                valueFontSize={adjustedMinimalValueFont}
                quotaWindows={minimalQuotaWindows}
                weeklyOnly={weeklyOnly}
                size={minimalDiameter}
                isApiMode={isApiMode}
              />
            ) : (
              <>
                {heartEffect ? <HeartEffect key={heartEffect.id} kind={heartEffect.kind} /> : null}
                {capsuleMessage ? (
                  <div
                    key={capsuleMessage.id}
                    className={`capsule__message capsule__message--${capsuleViewMode}${
                      capsuleMessageOverflow ? ' is-marquee' : ''
                    }`}
                  >
                    <div
                      className={`capsule__message-track${capsuleMessageOverflow ? ' is-marquee' : ''}`}
                      style={
                        {
                          '--capsule-marquee-duration': `${capsuleMarqueeDuration}ms`
                        } as CSSProperties
                      }
                    >
                      <span className="capsule__message-copy">
                        <span ref={capsuleMessageTextRef} className="capsule__message-text">
                          {capsuleMessageLabel}: {capsuleMessage.text}
                        </span>
                      </span>
                      {capsuleMessageOverflow ? (
                        <span aria-hidden="true" className="capsule__message-copy">
                          <span className="capsule__message-text">
                            {capsuleMessageLabel}: {capsuleMessage.text}
                          </span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : isMultiQuotaMode ? (
                  <QuotaGroupsCapsule
                    quotas={snapshot.capsuleQuotas}
                    locale={settings.locale}
                    percentageMode={settings.percentageMode}
                    theme={settings.theme}
                    vertical={capsuleViewMode === 'orb'}
                  />
                ) : capsuleViewMode === 'orb' ? (
                  <div
                    className={`capsule__layout capsule__layout--v${isApiMode ? ' capsule__layout--v-api' : ''}`}
                    aria-hidden="true"
                  >
                    {capsuleWindowBadge ? (
                      <div className="capsule__pick">
                        <span>{capsuleWindowBadge}</span>
                      </div>
                    ) : null}
                    {isApiMode ? (
                      <>
                        {/* API 模式竖版:缓存命中率(含进度) → 今日 token */}
                        <ApiCapsuleStat
                          label={copy.usageCacheHit}
                          value={apiHitText}
                          fontPx={apiHitFont}
                          withProgress
                        />
                        <ApiCapsuleStat
                          label={copy.usageToday}
                          value={apiTokenText}
                          fontPx={apiTokenFont}
                        />
                      </>
                    ) : (
                      <>
                        {capsuleCreditText ? (
                          <div className="capsule__credit">
                            <TicketIcon />
                            <span>{capsuleCreditText}</span>
                          </div>
                        ) : null}
                        {capsuleWeeklyOrb}
                        {capsuleMetricBox}
                      </>
                    )}
                  </div>
                ) : (
                  <div
                    className={`capsule__layout capsule__layout--h${isApiMode ? ' capsule__layout--h-api' : ''}`}
                    aria-hidden="true"
                  >
                    {isApiMode ? (
                      <>
                        {/* API 模式横版:今日 token → 缓存命中率(含进度) */}
                        <ApiCapsuleStat
                          label={copy.usageToday}
                          value={apiTokenText}
                          fontPx={apiTokenFont}
                        />
                        <ApiCapsuleStat
                          label={copy.usageCacheHit}
                          value={apiHitText}
                          fontPx={apiHitFont}
                          withProgress
                        />
                      </>
                    ) : (
                      <>
                        <div className="capsule__col capsule__col--weekly">
                          <span className="capsule__weekly">
                            <HourglassIcon />
                            {capsuleResetText}
                          </span>
                        </div>
                        <div className="capsule__col capsule__col--metric">{capsuleMetricBox}</div>
                        <div className="capsule__col capsule__col--right">
                          {capsuleCreditText ? (
                            <div className="capsule__credit">
                              <TicketIcon />
                              <span>{capsuleCreditText}</span>
                            </div>
                          ) : null}
                          {capsuleWindowBadge ? (
                            <div className="capsule__pick">
                              <span>{capsuleWindowBadge}</span>
                            </div>
                          ) : null}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        </main>
      </div>
    )
  }

  const antigravityNotice = isAntigravity
    ? resolveAntigravitySidecarNotice(snapshot, settings.locale, antigravityInstall)
    : undefined
  const showCodexResetMonitor = isCodex && snapshot.authMode === 'chatgpt'
  const detailRows: Array<React.ComponentProps<typeof DetailRow>> = [
    // 重置卡是订阅(OAuth)专有,API Key 模式不展示
    ...(!isApiMode && snapshot.resetCredit?.expiresAt
      ? [
          {
            icon: <TicketIcon />,
            iconTone: 'var(--panel-icon-pink)',
            label: copy.resetCredit,
            value: formatCountdownShort(snapshot.resetCredit.expiresAt, settings.locale),
            hint: formatAbsoluteDate(snapshot.resetCredit.expiresAt, settings.locale)
          }
        ]
      : []),
    // AI 雷达:静态外链入口,跳转 codex-reset-radar 查看模型雷达榜
    {
      icon: <SparkleIcon />,
      iconTone: 'var(--panel-icon-violet)',
      label: settings.locale === 'zh-CN' ? 'AI 雷达' : 'AI Radar',
      labelHref: 'https://codex-reset-radar.pages.dev/'
    },
    // Codex 订阅的额度重置记录。
    ...(showCodexResetMonitor
      ? [
          {
            icon: <ResetIcon />,
            iconTone: 'var(--panel-icon-green)',
            label: settings.locale === 'zh-CN' ? '额度重置监测' : 'Usage reset monitor',
            labelHref: 'https://www.codexrunway.com/zh.html'
          }
        ]
      : [])
  ]

  const panelTabMotionClass = tabMotionView === panelView ? ' is-tab-switching' : ''
  const teamBoardMotionClass = teamBoardMotionActive ? ' is-team-switching' : ''

  return (
    <div className="app-shell app-shell--panel" data-theme={settings.theme}>
      <section className={`panel panel--${panelView}`}>
        <span className="panel__deco" aria-hidden="true" />
        {panelView === 'details' ? (
          <div className={`panel__body panel__body--details${panelTabMotionClass}`}>
            <div className="panel__content" ref={panelContentRef}>
              <PanelTabs
                current={panelView}
                labels={{ details: copy.details, team: copy.team, settings: copy.settings }}
                onChange={handlePanelViewChange}
              />
              <div className="panel__header panel__header--details">
                <div className="panel__header-title-group">
                  <h2 className="panel__title">{copy.details}</h2>
                  {isApiMode ? <span className="details-badge">{copy.apiBadge}</span> : null}
                </div>
              </div>

              {!isApiMode && cardWindows.length > 0 ? (
                <div className={`quota-grid${cardWindowCount === 1 ? ' quota-grid--single' : ''}`}>
                  {cardWindows.map((windowState, index) => (
                    <QuotaCard
                      key={windowState.id}
                      isAccent={index === 0 && (windowState.windowMinutes ?? Infinity) < 1440}
                      locale={settings.locale}
                      modeLabel={settings.percentageMode === 'used' ? copy.used : copy.remaining}
                      percentageMode={settings.percentageMode}
                      resetExpiryLabel={copy.resetExpiry}
                      theme={settings.theme}
                      windowState={windowState}
                    />
                  ))}
                </div>
              ) : null}

              <UsageCard
                key={settings.agentId}
                authMode={snapshot.authMode}
                generatedAt={isAntigravity ? snapshot.tokenUsageUpdatedAt : snapshot.generatedAt}
                locale={settings.locale}
                showCost={!isAntigravity}
                visible={panelVisible}
              />

              <div className="panel__rows">
                {antigravityNotice ? (
                  <>
                    <DetailRow
                      hint={antigravityNotice.hint}
                      icon={<SparkleIcon />}
                      iconTone="var(--panel-icon-amber, var(--panel-icon-violet))"
                      label="Antigravity Sidecar"
                      value={antigravityNotice.value}
                    />
                    {antigravityNotice.showRetry ? (
                      <button
                        className="ghost-button"
                        disabled={antigravityInstall.pending}
                        onClick={() => void retryAntigravitySidecarInstall()}
                        type="button"
                      >
                        {settings.locale === 'zh-CN' ? '重试安装' : 'Retry installation'}
                      </button>
                    ) : null}
                  </>
                ) : null}
                {detailRows.map((row) => (
                  <DetailRow
                    key={row.label}
                    badge={row.badge}
                    hint={row.hint}
                    icon={row.icon}
                    iconTone={row.iconTone}
                    label={row.label}
                    labelHref={row.labelHref}
                    value={row.value}
                    valueColor={row.valueColor}
                  />
                ))}
                <NetworkEgressCard locale={settings.locale} />
              </div>
              {isWindowKeeperAvailable ? (
                <WindowKeeperStatusCard
                  copy={copy}
                  isEligible={
                    snapshot.authMode === 'chatgpt' &&
                    rateLimitWindows.some((windowState) => windowState.windowMinutes === 300)
                  }
                  locale={settings.locale}
                  status={snapshot.windowKeeper}
                />
              ) : null}
            </div>

            <div className="panel__footer">
              <span className="panel__footer-meta">
                {sourceValue} · {copy.lastRefreshHint} ·{' '}
                {formatRelativeDate(snapshot.generatedAt, settings.locale)}
              </span>
              <button className="ghost-button" onClick={closePanel} type="button">
                <CloseIcon />
                <span>{copy.close}</span>
              </button>
            </div>
          </div>
        ) : panelView === 'team' ? (
          <div
            className={`panel__body panel__body--team${panelTabMotionClass}${teamBoardMotionClass}`}
          >
            <div className="panel__content" ref={panelContentRef}>
              <PanelTabs
                current={panelView}
                labels={{ details: copy.details, team: copy.team, settings: copy.settings }}
                onChange={handlePanelViewChange}
              />
              {isTeamAdmin ? (
                <div className="team-mode-switch activity-tabs" aria-label={copy.team}>
                  <SegmentedControl
                    value={teamView}
                    options={[
                      { label: activityLabels.ranking, value: 'rankings' },
                      { label: activityLabels.management, value: 'management' }
                    ]}
                    onChange={(value) => {
                      setTeamView(value as 'rankings' | 'management')
                      panelContentRef.current?.scrollTo(0, 0)
                    }}
                  />
                </div>
              ) : null}
              {announcement ? (
                <section
                  aria-label={announcement.unread ? copy.announcementUnread : copy.announcement}
                  aria-live="polite"
                  className={`team-announcement${announcement.unread ? ' is-unread' : ''}`}
                  ref={announcementRef}
                  tabIndex={-1}
                >
                  <div className="team-announcement__topline">
                    <span className="team-announcement__label">{copy.announcement}</span>
                    <span className="team-announcement__meta">
                      {announcement.message.senderNickname || copy.teamAnonymous} ·{' '}
                      {formatAnnouncementTime(
                        announcement.message.sentAt,
                        nowTick,
                        settings.locale
                      )}
                    </span>
                  </div>
                  <p className="team-announcement__text">{announcement.message.text}</p>
                  <button
                    className="team-announcement__acknowledge"
                    onClick={() =>
                      void window.codexStatus.acknowledgeAnnouncement(announcement.message.id)
                    }
                    type="button"
                  >
                    {copy.announcementAcknowledge}
                  </button>
                </section>
              ) : null}
              {showActivityManagement ? (
                <ActivityPanel key={teamIdentity.group} settings={settings} />
              ) : (
                <>
                  {isQuotaTeamBoardAvailable ? (
                    <div className="team-mode-switch">
                      <SegmentedControl
                        onChange={handleTeamBoardModeChange}
                        options={[
                          { label: copy.teamModeQuota, value: 'quota' },
                          { label: copy.teamModeTokens, value: 'tokens' },
                          { label: copy.teamModeCost, value: 'cost' }
                        ]}
                        value={effectiveTeamBoardMode}
                      />
                    </div>
                  ) : (
                    <div className="team-mode-switch">
                      <SegmentedControl
                        onChange={handleTeamBoardModeChange}
                        options={[
                          { label: copy.teamModeTokens, value: 'tokens' },
                          { label: copy.teamModeCost, value: 'cost' }
                        ]}
                        value={effectiveTeamBoardMode}
                      />
                    </div>
                  )}
                  <div
                    className={`panel__header panel__header--team${
                      isAntigravity && !isTeamUsageBoard ? ' panel__header--gemini' : ''
                    }`}
                  >
                    <div>
                      <h2 className="panel__title">
                        {effectiveTeamBoardMode === 'quota'
                          ? teamQuotaTitle
                          : effectiveTeamBoardMode === 'cost'
                            ? copy.teamCostBoard
                            : copy.teamTokenBoard}
                      </h2>
                    </div>
                    <button
                      className={`ghost-button ghost-button--accent team__refresh${
                        manualRefreshActive ? ' is-refreshing' : ''
                      }`}
                      disabled={manualRefreshActive || !canRefresh}
                      onClick={() => void handleRefresh()}
                      type="button"
                      aria-label={copy.refresh}
                    >
                      <RefreshIcon />
                      <span>{manualRefreshActive ? copy.refreshing : copy.refresh}</span>
                    </button>
                  </div>

                  {isTeamUsageBoard ? (
                    <>
                      <div className="team-window-switch">
                        <SegmentedControl
                          onChange={handleTeamUsageWindowChange}
                          options={[
                            { label: copy.usage1d, value: '1d' },
                            { label: copy.usage7d, value: '7d' },
                            { label: copy.usage30d, value: '30d' }
                          ]}
                          value={teamUsageWindow}
                        />
                      </div>
                      {teamBoardPeers.length > 0 ? (
                        <div
                          className="team-board"
                          key={`${effectiveTeamBoardMode}-${teamUsageWindow}`}
                        >
                          {teamBoardPeers.map((peer, index) => {
                            const showLikes =
                              effectiveTeamBoardMode === 'tokens' && teamUsageWindow === '1d'
                            const like = showLikes ? aggregateReactions(peer.id) : undefined
                            return (
                              <TeamUsageRow
                                appVersion={peer.appVersion}
                                isLatestVersion={
                                  peer.appVersion !== undefined && maxAppVersion !== undefined
                                    ? compareSemver(peer.appVersion, maxAppVersion) === 0
                                    : undefined
                                }
                                isSelf={peer.isSelf}
                                key={peer.id}
                                likeCount={like?.count}
                                locale={settings.locale}
                                maxValue={teamUsageMax}
                                nickname={peer.nickname || copy.teamAnonymous}
                                onLike={
                                  showLikes ? () => void handleReactionToggle(peer.id) : undefined
                                }
                                rank={index + 1}
                                selfLiked={like?.selfLiked}
                                valueMode={effectiveTeamBoardMode === 'cost' ? 'cost' : 'tokens'}
                                cost={peer.costUsage?.[teamUsageWindow]}
                                tokens={peer.tokenUsage?.[teamUsageWindow]}
                                tokensByAgent={peer.tokenUsageByAgent?.[teamUsageWindow]}
                              />
                            )
                          })}
                        </div>
                      ) : (
                        <p
                          className="team-empty"
                          key={`${effectiveTeamBoardMode}-empty-${teamUsageWindow}`}
                        >
                          {copy.teamEmpty}
                        </p>
                      )}
                    </>
                  ) : teamBoardPeers.length > 0 ? (
                    <div className="team-board" key={isAntigravity ? 'quota-gemini' : 'quota'}>
                      {teamBoardPeers.map((peer, index) => (
                        <TeamRow
                          key={peer.id}
                          isSelf={peer.isSelf}
                          rank={index + 1}
                          nickname={peer.nickname || copy.teamAnonymous}
                          remainingPercent={peer.remainingPercent}
                          shortWindow={peer.shortWindow}
                          longWindow={peer.longWindow}
                          resetCreditCount={peer.resetCreditCount}
                          appVersion={peer.appVersion}
                          theme={settings.theme}
                          variant={isAntigravity ? 'gemini' : 'codex'}
                          isLatestVersion={
                            peer.appVersion !== undefined && maxAppVersion !== undefined
                              ? compareSemver(peer.appVersion, maxAppVersion) === 0
                              : undefined
                          }
                        />
                      ))}
                    </div>
                  ) : (
                    <p className="team-empty" key="quota-empty">
                      {isAntigravity ? copy.teamGeminiEmpty : copy.teamEmpty}
                    </p>
                  )}

                  {/* 广播消息流:会话内仅实时,最新在底;发送经主进程校验与回显 */}
                  <div className="team-broadcast">
                    <div className="team-broadcast__feed" ref={broadcastFeedRef}>
                      {broadcastMessages.length > 0 ? (
                        broadcastMessages.map((message) => (
                          <div className="team-broadcast__item" key={message.id}>
                            <span className="team-broadcast__name">
                              {message.senderNickname || copy.teamAnonymous}
                            </span>
                            <span className="team-broadcast__time">
                              {formatMessageTime(message.sentAt)}
                            </span>
                            <span className="team-broadcast__text">{message.text}</span>
                          </div>
                        ))
                      ) : (
                        <p className="team-broadcast__empty">{copy.broadcastEmpty}</p>
                      )}
                    </div>
                    <div className="team-broadcast__composer">
                      <input
                        className="team-broadcast__input"
                        disabled={broadcastSending}
                        maxLength={200}
                        onChange={(event) => {
                          setBroadcastInput(event.target.value)
                          if (broadcastSendError) {
                            setBroadcastSendError('')
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            void handleBroadcastSend()
                          }
                        }}
                        placeholder={copy.broadcastPlaceholder}
                        type="text"
                        value={broadcastInput}
                      />
                      <button
                        className="ghost-button ghost-button--accent team-broadcast__send"
                        disabled={broadcastSending || broadcastInput.trim().length === 0}
                        onClick={() => void handleBroadcastSend()}
                        type="button"
                      >
                        {copy.broadcastSend}
                      </button>
                    </div>
                    {broadcastSendError ? (
                      <p className="team-broadcast__error">{broadcastSendError}</p>
                    ) : null}
                  </div>
                </>
              )}
            </div>

            <div className="panel__footer">
              <span className="panel__footer-meta">
                {copy.lastRefreshHint} · {formatRelativeDate(snapshot.generatedAt, settings.locale)}
              </span>
              <button className="ghost-button" onClick={closePanel} type="button">
                <CloseIcon />
                <span>{copy.close}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className={`panel__body panel__body--settings${panelTabMotionClass}`}>
            <div className="panel__content" ref={panelContentRef}>
              <PanelTabs
                current={panelView}
                labels={{ details: copy.details, team: copy.team, settings: copy.settings }}
                onChange={handlePanelViewChange}
              />
              <div className="panel__header">
                <div>
                  <h2 className="panel__title">{copy.settings}</h2>
                </div>
              </div>

              <div className="settings-list">
                <div className="settings-section">
                  <p className="settings-section__title">{copy.groupAppearance}</p>
                  <SettingField label={copy.theme}>
                    <SegmentedControl
                      scrollable
                      onChange={(value) => {
                        void handleSettingsPatch({ theme: value as ThemeId })
                      }}
                      options={THEME_OPTIONS.map((option) => ({
                        label: option.label,
                        value: option.value
                      }))}
                      value={settings.theme}
                    />
                  </SettingField>
                </div>

                <div className="settings-section">
                  <p className="settings-section__title">{copy.groupAgent}</p>
                  <SettingField label={copy.agentId}>
                    <SegmentedControl
                      onChange={(value) => {
                        void handleSettingsPatch({
                          agentId: value as AppSettings['agentId']
                        })
                      }}
                      options={[
                        { label: 'Codex', value: 'codex' },
                        { label: 'Claude Code', value: 'claude' },
                        { label: 'OpenCode', value: 'opencode' },
                        { label: 'Antigravity', value: 'antigravity' }
                      ]}
                      value={settings.agentId}
                    />
                  </SettingField>
                  <div className="setting-stack tool-settings-list">
                    {isWindowKeeperAvailable ? (
                      <div className="setting-row tool-setting-row">
                        <div className="tool-setting-copy">
                          <span className="setting-field__label">{copy.autoKeep5hWindow}</span>
                          <label
                            className={`inline-input window-keeper-start-time ${settings.autoKeep5hWindow ? '' : 'is-disabled'}`}
                          >
                            <span>{copy.windowKeeperStartTime}</span>
                            <input
                              aria-label={copy.windowKeeperStartTime}
                              disabled={!settings.autoKeep5hWindow}
                              onBlur={commitWindowKeeperStartTime}
                              onChange={(event) => {
                                setWindowKeeperStartTimeInput(event.target.value)
                              }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  event.currentTarget.blur()
                                }
                              }}
                              step={60}
                              type="time"
                              value={windowKeeperStartTimeInput}
                            />
                          </label>
                        </div>
                        <ToggleSwitch
                          checked={settings.autoKeep5hWindow}
                          offLabel={copy.disabled}
                          onChange={(checked) => {
                            void handleSettingsPatch({ autoKeep5hWindow: checked })
                          }}
                          onLabel={copy.enabled}
                        />
                      </div>
                    ) : null}
                    <IslandSettingsCard
                      locale={settings.locale}
                      onChange={(island) => void handleSettingsPatch({ island })}
                      preferences={settings.island}
                      snapshot={islandSnapshot}
                    />
                    <div className="setting-row session-cleaner-setting">
                      <span className="session-cleaner-setting__copy">
                        <span className="session-cleaner-setting__title">
                          {settings.locale === 'en-US' ? 'Session cleanup' : '会话清理'}
                        </span>
                        <small className="session-cleaner-setting__description">
                          {settings.locale === 'en-US'
                            ? 'Review local Agent sessions and storage'
                            : '管理本地 Agent 会话与存储占用'}
                        </small>
                      </span>
                      <button
                        aria-label={
                          settings.locale === 'en-US' ? 'Open session cleanup' : '打开会话清理'
                        }
                        className="ghost-button session-cleaner-setting__action"
                        onClick={() => {
                          void window.codexStatus
                            .openSessionCleaner()
                            .then(closePanel)
                            .catch(recordSnapshotIssue)
                        }}
                        title={
                          settings.locale === 'en-US' ? 'Open session cleanup' : '打开会话清理'
                        }
                        type="button"
                      >
                        <SessionCleanerIcon />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="settings-section">
                  <p className="settings-section__title">{copy.groupRefresh}</p>
                  <SettingField label={copy.refreshMode}>
                    <SegmentedControl
                      onChange={(value) => {
                        void handleSettingsPatch({
                          refreshMode: value as AppSettings['refreshMode']
                        })
                      }}
                      options={[
                        { label: copy.auto, value: 'auto' },
                        { label: copy.manual, value: 'manual' }
                      ]}
                      value={settings.refreshMode}
                    />
                  </SettingField>

                  <SettingField label={copy.refreshInterval}>
                    <div className="setting-stack">
                      <SegmentedControl
                        disabled={settings.refreshMode === 'manual'}
                        onChange={selectRefreshInterval}
                        options={[
                          ...REFRESH_INTERVAL_OPTIONS.map((option) => ({
                            label: `${option}s`,
                            value: String(option)
                          })),
                          { label: copy.custom, value: 'custom' }
                        ]}
                        value={intervalControlValue}
                      />
                      {intervalControlValue === 'custom' ? (
                        <label
                          className={`inline-input ${canEditCustomRefresh ? '' : 'is-disabled'}`}
                        >
                          <span>{copy.customInterval}</span>
                          <input
                            disabled={!canEditCustomRefresh}
                            max={MAX_REFRESH_INTERVAL_SECONDS}
                            min={MIN_REFRESH_INTERVAL_SECONDS}
                            onBlur={commitCustomRefreshInterval}
                            onChange={(event) => {
                              setCustomRefreshInput(event.target.value)
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.currentTarget.blur()
                              }
                            }}
                            step={1}
                            type="number"
                            value={customRefreshInput}
                          />
                          <em>s</em>
                        </label>
                      ) : null}
                    </div>
                  </SettingField>
                </div>

                <div className="settings-section">
                  <p className="settings-section__title">{copy.groupDisplay}</p>
                  <SettingField label={copy.capsuleContent}>
                    <SegmentedControl
                      onChange={(value) => {
                        void handleSettingsPatch({
                          capsuleContentMode: value as AppSettings['capsuleContentMode']
                        })
                      }}
                      options={[
                        { label: copy.capsuleContentSingle, value: 'single' },
                        { label: copy.capsuleContentMulti, value: 'multi' }
                      ]}
                      value={settings.capsuleContentMode}
                    />
                  </SettingField>
                  {isCodex || isMultiQuotaMode ? (
                    <SettingField label={copy.percentageMode}>
                      <SegmentedControl
                        onChange={(value) => {
                          void handleSettingsPatch({
                            percentageMode: value as PercentageMode
                          })
                        }}
                        options={[
                          { label: copy.remaining, value: 'remaining' },
                          { label: copy.used, value: 'used' }
                        ]}
                        value={settings.percentageMode}
                      />
                    </SettingField>
                  ) : null}
                </div>

                <div className="settings-section settings-section--general">
                  <p className="settings-section__title">{copy.groupGeneral}</p>
                  <div className="setting-row">
                    <span>{copy.launchAtLogin}</span>
                    <ToggleSwitch
                      checked={settings.launchAtLogin}
                      offLabel={copy.disabled}
                      onChange={(checked) => {
                        void handleSettingsPatch({ launchAtLogin: checked })
                      }}
                      onLabel={copy.enabled}
                    />
                  </div>
                  <div className="setting-row">
                    <span>{copy.minimalMode}</span>
                    <ToggleSwitch
                      checked={settings.capsuleMinimalMode}
                      offLabel={copy.disabled}
                      onChange={(checked) => {
                        void handleSettingsPatch({ capsuleMinimalMode: checked })
                      }}
                      onLabel={copy.enabled}
                    />
                  </div>
                </div>

                <div className="settings-section">
                  <p className="settings-section__title">{copy.groupRegion}</p>
                  <SettingField label={copy.language}>
                    <SegmentedControl
                      onChange={(value) => {
                        void handleSettingsPatch({
                          locale: value as LocaleCode
                        })
                      }}
                      options={[
                        { label: '简中', value: 'zh-CN' },
                        { label: 'English', value: 'en-US' }
                      ]}
                      value={settings.locale}
                    />
                  </SettingField>
                </div>

                <div className="settings-section">
                  <p className="settings-section__title">{copy.team}</p>
                  <div className="team-auth">
                    <label className="team-auth__field">
                      <span className="team-auth__label">{copy.teamNickname}</span>
                      <input
                        aria-label={copy.teamNickname}
                        onBlur={commitTeamNickname}
                        onChange={(event) => {
                          setTeamNicknameInput(event.target.value)
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.currentTarget.blur()
                          }
                        }}
                        placeholder="我"
                        type="text"
                        value={teamNicknameInput}
                      />
                    </label>
                    <label className="team-auth__field team-auth__field--group">
                      <span className="team-auth__label">{copy.teamGroup}</span>
                      <input
                        aria-label={copy.teamGroup}
                        onBlur={commitTeamGroup}
                        onChange={(event) => {
                          setTeamGroupInput(event.target.value)
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.currentTarget.blur()
                          }
                        }}
                        type="text"
                        value={teamGroupInput}
                      />
                    </label>
                  </div>
                </div>

                <div className="settings-section">
                  <p className="settings-section__title">{copy.groupAbout}</p>
                  <div ref={aboutRowRef} className="setting-row about-row">
                    <div className="about-row__info">
                      <span className="about-row__label">{copy.currentVersion}</span>
                      <span className="about-row__version">v{appVersion || '--'}</span>
                    </div>
                    <button
                      className="ghost-button about-row__log-btn"
                      onClick={() => {
                        void window.codexStatus.openDiagLogFolder()
                      }}
                      type="button"
                    >
                      {copy.openLogFolder}
                    </button>
                    {updateState === 'idle' && (
                      <button
                        className="ghost-button about-row__btn"
                        onClick={handleCheckUpdate}
                        type="button"
                      >
                        {copy.checkUpdate}
                      </button>
                    )}
                    {updateState === 'checking' && (
                      <button className="ghost-button about-row__btn" disabled type="button">
                        {copy.checking}
                      </button>
                    )}
                    {updateState === 'upToDate' && (
                      <span className="about-row__badge">{copy.upToDate}</span>
                    )}
                    {updateState === 'available' && (
                      <button
                        className="ghost-button about-row__btn"
                        onClick={handleDownloadUpdate}
                        type="button"
                      >
                        {copy.downloadNow} v{updateVersion}
                      </button>
                    )}
                    {updateState === 'downloading' && (
                      <button className="ghost-button about-row__btn" disabled type="button">
                        {copy.downloading} {updateProgress}%
                      </button>
                    )}
                    {updateState === 'downloaded' && (
                      <button
                        className="ghost-button about-row__btn"
                        onClick={handleInstallUpdate}
                        type="button"
                      >
                        {copy.installNow}
                      </button>
                    )}
                    {updateState === 'error' && (
                      <button
                        className="ghost-button about-row__btn"
                        onClick={handleCheckUpdate}
                        type="button"
                      >
                        {copy.retryUpdate}
                      </button>
                    )}
                  </div>
                  {updateState === 'available' && (
                    <p className="about-row__hint">
                      {copy.newVersionAvailable} v{updateVersion}
                    </p>
                  )}
                  {updateState === 'downloading' && (
                    <div className="update-progress">
                      <div className="update-progress__bar">
                        <span
                          className="update-progress__fill"
                          style={{ width: `${updateProgress}%` }}
                        />
                      </div>
                      <span className="update-progress__text">
                        {copy.downloading} {updateProgress}%
                      </span>
                    </div>
                  )}
                  {updateState === 'downloaded' && (
                    <p className="about-row__hint">
                      {copy.downloaded} v{updateVersion}
                    </p>
                  )}
                  {updateState === 'error' && (
                    <p className="about-row__hint about-row__hint--error">
                      {copy.updateError}: {updateError}
                    </p>
                  )}
                </div>
              </div>
            </div>

            <div className="panel__footer">
              <span className="panel__footer-meta">
                {copy.author} · libing{appVersion ? `  ·  ${copy.version} ${appVersion}` : ''}
              </span>
              <button className="ghost-button" onClick={closePanel} type="button">
                <CloseIcon />
                <span>{copy.close}</span>
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}

export default App
