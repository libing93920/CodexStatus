import { useEffect, useRef, useState } from 'react'
import type { LocaleCode } from '../../../shared/capsule'
import type { NetworkEgressResult } from '../../../shared/network-egress'

interface QueryState extends NetworkEgressResult {
  locale: LocaleCode
  loading: boolean
}

export function useNetworkEgress(locale: LocaleCode): NetworkEgressResult & {
  loading: boolean
  refresh: () => void
} {
  const [state, setState] = useState<QueryState>()
  const refreshRef = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    let active = true
    let visible = false
    let inFlight = false
    async function query(force = false): Promise<void> {
      if (!active || !visible || inFlight) return
      inFlight = true
      setState((previous) => ({
        data: previous?.locale === locale ? previous.data : undefined,
        locale,
        loading: true
      }))
      try {
        const result = await window.codexStatus.getNetworkEgress(locale, force)
        if (active) setState({ ...result, locale, loading: false })
      } catch {
        if (active) reportError()
      } finally {
        inFlight = false
      }
    }
    function reportError(): void {
      setState((previous) => ({
        data: previous?.locale === locale ? previous.data : undefined,
        locale,
        loading: false,
        error: 'unavailable'
      }))
    }
    refreshRef.current = () => void query(true)
    const unsubscribe = observePanelVisibility((value) => {
      if (visible === value) return
      visible = value
      if (visible) void query()
    }, reportError)
    return () => {
      active = false
      refreshRef.current = undefined
      unsubscribe()
    }
  }, [locale])
  const current = state?.locale === locale ? state : undefined
  return { ...current, loading: current?.loading ?? true, refresh: () => refreshRef.current?.() }
}

function observePanelVisibility(
  onChange: (visible: boolean) => void,
  onError: () => void
): () => void {
  let active = true
  let changed = false
  const unsubscribe = window.codexStatus.onPanelVisibilityChanged((visible) => {
    changed = true
    onChange(visible)
  })
  void window.codexStatus
    .getPanelVisibility()
    .then((visible) => {
      if (active && !changed) onChange(visible)
    })
    .catch(() => {
      if (active && !changed) onError()
    })
  return () => {
    active = false
    unsubscribe()
  }
}
