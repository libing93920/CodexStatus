import type { Rectangle } from 'electron'

export interface CapsuleMinimalSession {
  width: number
  height: number
  centerX: number
  centerY: number
  anchorSize: number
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
