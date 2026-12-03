import { useEffectEvent, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { MinimalCapsule, type MinimalCapsuleProps } from './MinimalCapsule'

interface MinimalCapsuleViewportProps extends MinimalCapsuleProps {
  anchorSize: number
  leaving: boolean
  onResizeError: () => void
}

export function MinimalCapsuleViewport({
  size,
  anchorSize,
  leaving,
  onResizeError,
  ...content
}: MinimalCapsuleViewportProps): JSX.Element {
  const surface = useRef<HTMLDivElement>(null)
  const requested = useRef<{ size: number; anchorSize: number } | null>(null)
  const [capacity, setCapacity] = useState(() =>
    Math.min(size, window.innerWidth, window.innerHeight)
  )
  const handleError = useEffectEvent(onResizeError)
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
    const previous = requested.current
    // Electron 返回 IPC 时 Chromium 可能仍使用旧视口。取整误差由 CSS 的视口上限吸收。
    const hasRoom = (): boolean => Math.min(window.innerWidth, window.innerHeight) >= size - 1
    const reveal = (): void => {
      if (!active || !hasRoom()) return
      window.removeEventListener('resize', reveal)
      setCapacity((current) => Math.max(current, size))
    }
    const request = async (): Promise<void> => {
      requested.current = { size, anchorSize }
      try {
        await window.codexStatus.setCapsuleMinimal({
          enabled: true,
          size: { width: size, height: size },
          anchorSize
        })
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
      // 球已收好，才允许原生窗口缩小；此后反向放大须重新等视口就绪。
      setCapacity(size)
      void request()
    }

    if (previous && size < previous.size && hasRoom()) {
      reveal()
      frame = window.requestAnimationFrame(settle)
    } else if (
      !previous ||
      size !== previous.size ||
      anchorSize !== previous.anchorSize ||
      !hasRoom()
    ) {
      void request()
    } else {
      reveal()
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
      style={{ width: length, height: length }}
    >
      <MinimalCapsule {...content} size={size} />
    </div>
  )
}
