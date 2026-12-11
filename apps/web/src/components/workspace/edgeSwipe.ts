import { useEffect, useRef } from 'react'

/**
 * Touch screens: swipe right from the left edge and the workspace (over the notes, not docked
 * beside them) follows the finger, showing the notes underneath, like the screens in App.tsx
 * (usePaneSwipe). Let go far enough along (or with a flick) and it slides away and closes; else it
 * slides back. Capture listeners, so a terminal under the finger can't keep the touch to itself.
 */
export function useEdgeSwipeClose(enabled: boolean, onClose: () => void) {
  const ref = useRef({ enabled, onClose })
  ref.current = { enabled, onClose }
  useEffect(() => {
    const EDGE = 24
    type Drag = { el: HTMLElement; id: number; x0: number; y0: number; locked: boolean; last: { x: number; t: number }[] }
    let d: Drag | null = null
    // The element we moved and haven't put back yet, and the timer that finishes a release.
    let moved: HTMLElement | null = null
    let settling: ReturnType<typeof setTimeout> | null = null
    const paint = (el: HTMLElement, x: number, animate: boolean) => {
      moved = el
      el.style.transition = animate ? 'transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none'
      el.style.transform = `translateX(${x}px)`
      el.style.boxShadow = '-8px 0 24px rgba(0,0,0,0.25)'
    }
    const clear = (el: HTMLElement) => {
      el.style.transition = el.style.transform = el.style.boxShadow = ''
      if (moved === el) moved = null
    }
    /** Let go: slide away and close, or back into place; either way no transform is left after. */
    const settle = (el: HTMLElement, go: boolean) => {
      if (settling) clearTimeout(settling)
      paint(el, go ? innerWidth : 0, true)
      settling = setTimeout(() => {
        settling = null
        if (go) ref.current.onClose()
        // once it's hidden (closing) or back in place: no leftover transform for next time
        requestAnimationFrame(() => requestAnimationFrame(() => { if (moved === el && !d) clear(el) }))
      }, 230)
    }
    /** iOS can take a touch for itself (its edge gesture, the app switcher, a call) without a
     * touchend or touchcancel. Then the drag never ends and the workspace stayed shifted, with its
     * × off screen: put it back. */
    const recover = () => {
      const drag = d
      d = null
      if (drag?.locked) settle(drag.el, false)
      else if (moved && !settling) settle(moved, false)
    }
    const down = (e: TouchEvent) => {
      if (d && ![...e.touches].some((t) => t.identifier === d!.id)) recover() // lost its end
      else if (!d && moved && !settling) recover() // left shifted somehow: any touch fixes it
      d = null
      const t = e.touches[0]
      if (!ref.current.enabled || e.touches.length !== 1 || !t || t.clientX > EDGE) return
      if ((t as Touch & { touchType?: string }).touchType === 'stylus') return
      const el = (e.target as Element).closest?.<HTMLElement>('.ws-overlay:not(.ws-docked)')
      if (!el) return
      d = { el, id: t.identifier, x0: t.clientX, y0: t.clientY, locked: false, last: [] }
    }
    const move = (e: TouchEvent) => {
      if (!d) return
      const t = [...e.touches].find((x) => x.identifier === d!.id)
      if (!t) return
      const dx = t.clientX - d.x0
      const dy = t.clientY - d.y0
      if (!d.locked) {
        if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) return void (d = null) // scrolling
        if (dx < 10 || dx < Math.abs(dy) * 1.2) return
        d.locked = true
      }
      if (e.cancelable) e.preventDefault()
      e.stopPropagation()
      if (settling) clearTimeout(settling), (settling = null)
      d.last = [...d.last.slice(-4), { x: t.clientX, t: performance.now() }]
      paint(d.el, Math.max(0, dx), false)
    }
    const up = (e: TouchEvent) => {
      if (!d) return
      const end = [...e.changedTouches].find((x) => x.identifier === d!.id)
      if (!end) return // another finger lifted
      const drag = d
      d = null
      if (!drag.locked) return
      if (e.type === 'touchcancel') return settle(drag.el, false)
      const W = innerWidth
      const dx = end.clientX - drag.x0
      const a = drag.last[0]
      const b = drag.last[drag.last.length - 1]
      const v = a && b && b.t > a.t ? (b.x - a.x) / (b.t - a.t) : 0
      settle(drag.el, dx > W * 0.35 || v > 0.45)
    }
    const away = () => { if (d || (moved && !settling)) recover() }
    const onVis = () => { if (document.visibilityState === 'hidden') away() }
    const opts = { capture: true, passive: true }
    window.addEventListener('touchstart', down, opts)
    window.addEventListener('touchmove', move, { capture: true, passive: false })
    window.addEventListener('touchend', up, opts)
    window.addEventListener('touchcancel', up, opts)
    window.addEventListener('blur', away)
    window.addEventListener('pagehide', away)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('blur', away)
      window.removeEventListener('pagehide', away)
      document.removeEventListener('visibilitychange', onVis)
      if (settling) clearTimeout(settling)
      if (moved) clear(moved)
      window.removeEventListener('touchstart', down, opts)
      window.removeEventListener('touchmove', move, { capture: true })
      window.removeEventListener('touchend', up, opts)
      window.removeEventListener('touchcancel', up, opts)
    }
  }, [])
}
