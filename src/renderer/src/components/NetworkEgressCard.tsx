import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { LocaleCode } from '../../../shared/capsule'
import type { NetworkEgressResult } from '../../../shared/network-egress'
import { GlobeIcon } from './icons'
import { useNetworkEgress } from './useNetworkEgress'

const NETWORK_EGRESS_COPY = {
  'zh-CN': {
    title: '网络出口',
    ip: 'IP 地址',
    location: '归属地',
    unknown: '未知',
    refresh: '刷新出口',
    loading: '查询中…',
    previous: '上次查询',
    failed: '查询失败'
  },
  'en-US': {
    title: 'Network egress',
    ip: 'IP address',
    location: 'Location',
    unknown: 'Unknown',
    refresh: 'Refresh IP',
    loading: 'Looking up…',
    previous: 'Last result',
    failed: 'Lookup failed'
  }
} as const

export function NetworkEgressCard({ locale }: { locale: LocaleCode }): React.JSX.Element {
  const { data, error, loading, refresh } = useNetworkEgress(locale)
  const copy = NETWORK_EGRESS_COPY[locale]
  const tooltipId = useId()
  const locationRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useEgressTooltip({ open, anchorRef: locationRef, tooltipRef, close: () => setOpen(false) })
  const fullLocation = data
    ? [...new Set([data.country, data.region, data.city].filter(Boolean))].join(' · ')
    : ''
  const displayedLocation = data
    ? fullLocation || copy.unknown
    : loading
      ? copy.loading
      : copy.failed
  return (
    <div className="detail-row network-egress" aria-label={copy.title} aria-busy={loading}>
      <div className="detail-row__label-group">
        <span className="detail-row__icon" aria-hidden="true">
          <GlobeIcon />
        </span>
        <button
          className="detail-row__link network-egress__refresh"
          type="button"
          disabled={loading}
          onClick={refresh}
          aria-label={`${copy.title} · ${copy.refresh}`}
        >
          {copy.title}
        </button>
      </div>
      <div className="detail-row__value-group" role="status" aria-live="polite">
        <span
          ref={locationRef}
          className={`detail-row__value network-egress__country${!data && error ? ' network-egress__failed' : ''}`}
          tabIndex={0}
          aria-describedby={open ? tooltipId : undefined}
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false)
          }}
        >
          {displayedLocation}
        </span>
        {data && (error || loading) ? (
          <span className="network-egress__previous">{copy.previous}</span>
        ) : null}
        <div
          id={tooltipId}
          ref={tooltipRef}
          role="tooltip"
          popover="manual"
          className="model-board__tooltip model-board__tooltip--right network-egress__tooltip"
        >
          <EgressTooltipContent locale={locale} data={data} location={fullLocation} />
        </div>
      </div>
    </div>
  )
}

function EgressTooltipContent({
  locale,
  data,
  location
}: Pick<NetworkEgressResult, 'data'> & {
  locale: LocaleCode
  location: string
}): React.JSX.Element {
  const copy = NETWORK_EGRESS_COPY[locale]
  return (
    <dl className="network-egress__metadata">
      <dt>{copy.location}</dt>
      <dd>{location || copy.unknown}</dd>
      <dt>{copy.ip}</dt>
      <dd>{data?.ip || copy.unknown}</dd>
    </dl>
  )
}

const TOOLTIP_EDGE_PX = 12
const TOOLTIP_GAP_PX = 8

function useEgressTooltip({
  open,
  anchorRef,
  tooltipRef,
  close
}: {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  tooltipRef: RefObject<HTMLDivElement | null>
  close: () => void
}): void {
  useLayoutEffect(() => {
    const target = anchorRef.current
    const tooltip = tooltipRef.current
    if (!open || !target || !tooltip) return
    // 顶层浮层保留主题继承，同时避开详情滚动区和赛博主题切角的裁剪。
    tooltip.showPopover()
    const anchor = target.getBoundingClientRect()
    const bounds = tooltip.getBoundingClientRect()
    const maxLeft = window.innerWidth - bounds.width - TOOLTIP_EDGE_PX
    const below = anchor.bottom + TOOLTIP_GAP_PX
    const top =
      below + bounds.height <= window.innerHeight - TOOLTIP_EDGE_PX
        ? below
        : anchor.top - bounds.height - TOOLTIP_GAP_PX
    tooltip.style.left = `${Math.max(TOOLTIP_EDGE_PX, Math.min(anchor.right - bounds.width, maxLeft))}px`
    tooltip.style.top = `${Math.max(TOOLTIP_EDGE_PX, top)}px`
    document.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      tooltip.hidePopover()
      document.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open, anchorRef, tooltipRef, close])
}
