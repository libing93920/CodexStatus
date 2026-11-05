import { useLayoutEffect, useState } from 'react'

const DISPLAY_CLOCK_INTERVAL_MS = 1000

export function useDisplayClock(enabled: boolean, isPanel: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  // 在面板 ready 的双 rAF 之前订阅，避免首开 show 事件早于时钟观察器。
  useLayoutEffect(() => {
    if (!enabled) return
    let active = true
    let visibilityChanged = false
    let timer: number | undefined
    function stop(): void {
      window.clearInterval(timer)
      timer = undefined
    }
    function setVisible(visible: boolean): void {
      if (!active) return
      stop()
      if (!visible) return
      setNow(Date.now())
      timer = window.setInterval(() => setNow(Date.now()), DISPLAY_CLOCK_INTERVAL_MS)
    }
    const unsubscribe = isPanel
      ? window.codexStatus.onPanelVisibilityChanged((visible) => {
          visibilityChanged = true
          setVisible(visible)
        })
      : undefined
    if (isPanel) {
      void window.codexStatus
        .getPanelVisibility()
        .then((visible) => {
          if (!visibilityChanged) setVisible(visible)
        })
        // 查询失败后保留当前时间，后续原生 show/hide 事件仍会校准时钟。
        .catch(() => undefined)
    } else {
      setVisible(true)
    }
    return () => {
      active = false
      unsubscribe?.()
      stop()
    }
  }, [enabled, isPanel])
  return now
}
