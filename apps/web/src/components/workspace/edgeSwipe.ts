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
    type Drag = { el: HTMLElement; x0: number; y0: number; locked: boolean; last: { x: number; t: number }[] }
    let d: Drag | null = null
    const paint = (el: HTMLElement, x: number, animate: boolean) => {
      el.style.transition = animate ? 'transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none'
      el.style.transform = `translateX(${x}px)`
      el.style.boxShadow = '-8px 0 24px rgba(0,0,0,0.25)'
    }
    const clear = (el: HTMLElement) => {
      el.style.transition = el.style.transform = el.style.boxShadow = ''
    }
    const down = (e: TouchEvent) => {
      d = null
      const t = e.touches[0]
      if (!ref.current.enabled || e.touches.length !== 1 || !t || t.clientX > EDGE) return
      if ((t as Touch & { touchType?: string }).touchType === 'stylus') return
      const el = (e.target as Element).closest?.<HTMLElement>('.ws-overlay:not(.ws-docked)')
      if (!el) return
      d = { el, x0: t.clientX, y0: t.clientY, locked: false, last: [] }
    }
    const move = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!d || !t) return
      const dx = t.clientX - d.x0
      const dy = t.clientY - d.y0
      if (!d.locked) {
        if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) return void (d = null) // scrolling
        if (dx < 10 || dx < Math.abs(dy) * 1.2) return
        d.locked = true
      }
      if (e.cancelable) e.preventDefault()
      e.stopPropagation()
      d.last = [...d.last.slice(-4), { x: t.clientX, t: performance.now() }]
      paint(d.el, Math.max(0, dx), false)
    }
    const up = (e: TouchEvent) => {
      const drag = d
      d = null
      if (!drag?.locked) return
      const W = innerWidth
      const dx = (e.changedTouches[0]?.clientX ?? drag.x0) - drag.x0
      const a = drag.last[0]
      const b = drag.last[drag.last.length - 1]
      const v = a && b && b.t > a.t ? (b.x - a.x) / (b.t - a.t) : 0
      const go = dx > W * 0.35 || v > 0.45
      paint(drag.el, go ? W : 0, true)
      setTimeout(() => {
        if (go) ref.current.onClose()
        // once it's hidden (closing) or back in place: no leftover transform for next time
        requestAnimationFrame(() => requestAnimationFrame(() => clear(drag.el)))
      }, 230)
    }
    const opts = { capture: true, passive: true }
    window.addEventListener('touchstart', down, opts)
    window.addEventListener('touchmove', move, { capture: true, passive: false })
    window.addEventListener('touchend', up, opts)
    window.addEventListener('touchcancel', up, opts)
    return () => {
      window.removeEventListener('touchstart', down, opts)
      window.removeEventListener('touchmove', move, { capture: true })
      window.removeEventListener('touchend', up, opts)
      window.removeEventListener('touchcancel', up, opts)
    }
  }, [])
}
