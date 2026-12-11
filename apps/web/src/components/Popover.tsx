import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

/**
 * A dropdown menu rendered on top of everything (in a portal on <body>), so
 * it is never clipped by scrolling containers like the editor toolbar or the
 * folder list. Positioned under its anchor button, flipped above it when
 * there isn't room below, and kept inside the viewport.
 */
/** The safe-area insets (status bar / notch, home indicator) in pixels. */
let probe: HTMLDivElement | null = null
function safeInsets(): { top: number; bottom: number } {
  if (!probe) {
    probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)'
    document.body.appendChild(probe)
  }
  const cs = getComputedStyle(probe)
  return { top: parseFloat(cs.paddingTop) || 0, bottom: parseFloat(cs.paddingBottom) || 0 }
}

export function Popover({
  anchorRef,
  onClose,
  align = 'left',
  keepFocus = false,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>
  onClose: () => void
  align?: 'left' | 'right'
  /** don't steal focus from the editor when tapping menu items */
  keepFocus?: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null)
  /** places the menu at its anchor again (set by the layout effect below) */
  const placeRef = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const place = () => {
      const a = anchorRef.current?.getBoundingClientRect()
      const m = ref.current
      if (!a || !m) return
      const margin = 8
      // keep clear of the status bar / notch and the home indicator
      const { top: insetTop, bottom: insetBottom } = safeInsets()
      const minTop = insetTop + margin
      const maxBottom = innerHeight - insetBottom - margin
      const w = m.offsetWidth
      const h = m.scrollHeight
      const below = maxBottom - a.bottom - 4
      const above = a.top - 4 - minTop
      const openUp = h > below && above > below
      // taller than the room there: it scrolls inside
      const maxHeight = Math.max(120, openUp ? above : below)
      const top = openUp ? Math.max(minTop, a.top - 4 - Math.min(h, maxHeight)) : a.bottom + 4
      let left = align === 'right' ? a.right - w : a.left
      // inside the screen; the left edge wins if it's somehow still too wide
      left = Math.max(margin, Math.min(left, innerWidth - w - margin))
      setPos((p) => (p && p.top === top && p.left === left && p.maxHeight === maxHeight ? p : { top, left, maxHeight }))
    }
    placeRef.current = place
    place()
    window.addEventListener('resize', place)
    // placed again when it changes size (a submenu opening in it: MenuGroup.tsx)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    if (ref.current) ro?.observe(ref.current)
    return () => {
      window.removeEventListener('resize', place)
      ro?.disconnect()
    }
  }, [anchorRef, align])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchorRef.current?.contains(t)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    // Scrolling elsewhere moves the menu with its anchor; it closes only once the anchor is off
    // screen. Closing on any scroll shut menus as soon as they opened on phones: the keyboard
    // closing (or opening) scrolls the page, which main.tsx's pinToViewport scrolls straight
    // back, and the toolbar's sideways strip can scroll the tapped button into view.
    let frame = 0
    const onScroll = (e: Event) => {
      if (ref.current?.contains(e.target as Node)) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const a = anchorRef.current
        const r = a?.getBoundingClientRect()
        const gone = !a?.isConnected || !r || (!r.width && !r.height)
        const cx = r ? r.left + r.width / 2 : 0
        const cy = r ? r.top + r.height / 2 : 0
        if (gone || cx < 0 || cx > innerWidth || cy < 0 || cy > innerHeight) onClose()
        else placeRef.current()
      })
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey)
    document.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('scroll', onScroll, true)
      cancelAnimationFrame(frame)
    }
  }, [anchorRef, onClose])

  return createPortal(
    <div
      ref={ref}
      className="menu floating"
      role="menu"
      style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { top: -9999, left: -9999 }}
      onPointerDown={(e) => {
        if (keepFocus) e.preventDefault()
      }}
      onClick={(e) => {
        // React portals bubble through the component tree; don't let menu
        // clicks reach the row or toolbar the menu was opened from.
        e.stopPropagation()
        // choosing an item closes the menu (labels and inputs don't, nor a choice that stays open to be chosen again)
        const b = (e.target as HTMLElement).closest('button')
        if (b && !b.hasAttribute('data-keep-open')) onClose()
      }}
    >
      {children}
    </div>,
    document.body,
  )
}
