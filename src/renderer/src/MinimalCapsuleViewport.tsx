import { useEffectEvent, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { CapsuleMinimalDrawingAnchor } from '../../shared/capsule'
import { MinimalCapsule, type MinimalCapsuleProps } from './MinimalCapsule'

interface MinimalCapsuleViewportProps extends MinimalCapsuleProps {
  anchorSize: number
  leaving: boolean
  onResizeError: () => void
  onAnchor: (anchor: CapsuleMinimalDrawingAnchor) => void
}

export function MinimalCapsuleViewport({
  size,
  anchorSize,
  leaving,
  onResizeError,
  onAnchor,
  ...content
}: MinimalCapsuleViewportProps): JSX.Element {
  const surface = useRef<HTMLDivElement>(null)
  const requested = useRef<{
    size: number
    anchorSize: number
    result: Promise<CapsuleMinimalDrawingAnchor | void>
  } | null>(null)
  const [ready, setReady] = useState(false)
  const [capacity, setCapacity] = useState(() =>
    Math.min(size, window.innerWidth, window.innerHeight)
  )
  const handleError = useEffectEvent(onResizeError)
  const place = useEffectEvent(onAnchor)
  const diameter = Math.min(size, capacity)

  useLayoutEffect(() => {
    const element = surface.current
    if (!element) return
    if (leaving) {
      for (const animation of element.getAnimations({ subtree: true })) {
        if (animation instanceof CSSTransition) animation.pause()
      }
      return
    }
    let active = true
    let frame = 0
    let anchor: CapsuleMinimalDrawingAnchor | void
    const previous = requested.current
    // Electron 返回 IPC 时 Chromium 可能仍使用旧视口。取整误差由 CSS 的视口上限吸收。
    const hasRoom = (): boolean => Math.min(window.innerWidth, window.innerHeight) >= size - 1
    const reveal = (): void => {
      if (!active || !hasRoom()) return
      // 首次切换时旧胶囊也可能足够大，必须等 Chromium 切到固定绘图窗的视口。
      if (anchor) {
        const widthDelta = Math.abs(window.innerWidth - anchor.size)
        const heightDelta = Math.abs(window.innerHeight - anchor.size)
        if (Math.max(widthDelta, heightDelta) > 2) return
        place(anchor)
      }
      window.removeEventListener('resize', reveal)
      setCapacity((current) => Math.max(current, size))
      setReady(true)
    }
    const request = async (): Promise<void> => {
      try {
        // StrictMode 会先清理再运行同一个 effect，第二次仍须接收原请求的定位回执。
        const cached = requested.current
        const result =
          cached?.size === size && cached.anchorSize === anchorSize
            ? cached.result
            : window.codexStatus.setCapsuleMinimal({
                enabled: true,
                size: { width: size, height: size },
                anchorSize
              })
        requested.current = { size, anchorSize, result }
        anchor = await result
        if (!active) return
        window.addEventListener('resize', reveal)
        reveal()
      } catch {
        if (active) handleError()
      }
    }
    const settle = (): void => {
      if (!active) return
      const style = getComputedStyle(element)
      if (
        Number.parseFloat(style.width) > size + 0.01 ||
        Number.parseFloat(style.height) > size + 0.01 ||
        element.getAnimations().some((animation) => animation.playState === 'running')
      ) {
        frame = window.requestAnimationFrame(settle)
        return
      }
      // 球收好后再缩小命中区域，下次反向放大时重新等待原生端就绪。
      setCapacity(size)
      void request()
    }

    if (previous && size < previous.size && hasRoom()) {
      frame = window.requestAnimationFrame(settle)
    } else {
      void request()
    }
    return () => {
      active = false
      window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', reveal)
    }
  }, [size, anchorSize, leaving])

  const length = `min(${diameter}px, 100vw, 100vh)`
  return (
    <div
      ref={surface}
      className="capsule__minimal-viewport"
      data-awaiting-placement={ready ? undefined : true}
      style={{ width: length, height: length }}
    >
      {ready && <MinimalCapsule {...content} size={size} />}
    </div>
  )
}
