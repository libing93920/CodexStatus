import type { BrowserWindow, Rectangle } from 'electron'
import { CAPSULE_MINIMAL_MAX_SIZE, type CapsuleMinimalDrawingAnchor } from '../../shared/capsule.ts'

export interface CapsuleMinimalSession {
  width: number
  height: number
  centerX: number
  centerY: number
  anchorSize: number
  drawing?: { bounds: Rectangle; region: Rectangle; anchor: CapsuleMinimalDrawingAnchor }
}

function sameRect(a: Rectangle | undefined, b: Rectangle): boolean {
  return a?.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

// 移动 HWND 时，DWM 可能先显示旧画面。固定窗口，只调整可绘制、可命中的区域。
export function applyCapsuleMinimalWindow(
  window: BrowserWindow,
  session: CapsuleMinimalSession,
  workArea: Rectangle,
  refresh = false
): { session: CapsuleMinimalSession; anchor: CapsuleMinimalDrawingAnchor } {
  const size = CAPSULE_MINIMAL_MAX_SIZE
  const previous = session.drawing
  const host = resolveCapsuleMinimalBounds(
    {
      ...session,
      width: size,
      height: size,
      centerX: previous ? previous.bounds.x + size / 2 : session.centerX,
      centerY: previous ? previous.bounds.y + size / 2 : session.centerY
    },
    workArea
  )
  const bounds = { x: host.x, y: host.y, width: size, height: size }
  let anchor = previous?.anchor
  if (!anchor) {
    // 靠屏幕边缘时仍给常用双环预留 50 DIP；额外的透明空间朝屏幕内侧延伸。
    const initial = resolveCapsuleMinimalBounds(session, workArea)
    anchor = { x: initial.centerX - bounds.x, y: initial.centerY - bounds.y, size }
  }
  // 贴边的三、四环超过双环预留时，只向内让出防止裁切所需的距离。
  const left = Math.max(0, Math.min(anchor.x - session.width / 2, size - session.width))
  const top = Math.max(0, Math.min(anchor.y - session.height / 2, size - session.height))
  const region = {
    x: Math.floor(left),
    y: Math.floor(top),
    width: Math.ceil(left + session.width) - Math.floor(left),
    height: Math.ceil(top + session.height) - Math.floor(top)
  }
  // Windows 在分数缩放时会把读回的边界取整，比较上次请求值才能避免重复移动。
  if (refresh || !sameRect(previous?.bounds, bounds)) window.setBounds(bounds)
  if (refresh || !sameRect(previous?.region, region)) window.setShape([region])
  return {
    anchor,
    session: {
      ...session,
      centerX: bounds.x + anchor.x,
      centerY: bounds.y + anchor.y,
      drawing: { bounds, region, anchor }
    }
  }
}

export function resolveCapsuleMinimalBounds(
  session: CapsuleMinimalSession,
  workArea: Rectangle
): Rectangle & CapsuleMinimalSession {
  const { width, height } = session
  // 在进入极简态时给双环留足空间，小球贴边放大也能沿用同一圆心。
  const anchorSize = Math.max(session.anchorSize, width, height)
  const marginX = Math.min(anchorSize, workArea.width) / 2
  const marginY = Math.min(anchorSize, workArea.height) / 2
  const centerX = Math.min(
    Math.max(session.centerX, workArea.x + marginX),
    workArea.x + workArea.width - marginX
  )
  const centerY = Math.min(
    Math.max(session.centerY, workArea.y + marginY),
    workArea.y + workArea.height - marginY
  )
  return {
    x: Math.round(centerX - width / 2),
    y: Math.round(centerY - height / 2),
    width,
    height,
    centerX,
    centerY,
    anchorSize
  }
}
