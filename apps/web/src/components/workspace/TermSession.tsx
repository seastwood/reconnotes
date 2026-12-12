import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { settings } from '../../lib/settings'

/**
 * One terminal tab: xterm on screen, a WebSocket to the server's terminal
 * (terminal.ts), opened with a ticket. It stays connected while hidden behind
 * another tab, and a project's tab is a tmux session on the server, so it
 * keeps running even when this closes. When the connection drops (the phone
 * slept, the network changed, the app was closed) it reconnects – straight
 * away when the app is back on screen – to the same session. Only when the
 * session itself ends (exit) does the tab end.
 */

const wsUrl = (path: string) => settings.get().serverUrl.replace(/\/$/, '').replace(/^http/, 'ws') + path

export interface TermHandle {
  /** type this, as if from the keyboard */
  send: (text: string) => void
  focus: () => void
  ready: boolean
}

const KEYS: { label: string; send?: string; ctrl?: true }[] = [
  { label: 'Esc', send: '\x1b' },
  { label: 'Tab', send: '\t' },
  { label: 'Ctrl', ctrl: true },
  { label: '^C', send: '\x03' },
  { label: '←', send: '\x1b[D' },
  { label: '↑', send: '\x1b[A' },
  { label: '↓', send: '\x1b[B' },
  { label: '→', send: '\x1b[C' },
  { label: '⏎', send: '\r' },
]

export function TermSession({
  getTicket,
  visible,
  focus = true,
  touch,
  onReady,
  onEnded,
  handle,
}: {
  getTicket: (cols: number, rows: number) => Promise<string>
  visible: boolean
  /** the tab in use (in a split view, several are visible but one has the keyboard) */
  focus?: boolean
  /** a touch screen: show the row of keys a touch keyboard lacks */
  touch: boolean
  onReady?: () => void
  onEnded?: (error: string | null) => void
  handle?: (h: TermHandle) => void
}) {
  const box = useRef<HTMLDivElement | null>(null)
  const term = useRef<Terminal | null>(null)
  const fit = useRef<FitAddon | null>(null)
  const ws = useRef<WebSocket | null>(null)
  const [state, setState] = useState<'connecting' | 'open' | 'reconnecting' | 'ended'>('connecting')
  const [error, setError] = useState<string | null>(null)
  const [ctrl, setCtrl] = useState(false)
  const ctrlRef = useRef(false)
  ctrlRef.current = ctrl
  const queued = useRef<string[]>([])

  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const lookedAt = useRef(0)
  /**
   * This screen is the one being looked at. A project's tab is a tmux session that other devices may have open
   * too, and tmux sizes it for the one used last: without this, a phone showed only the top corner of a window
   * sized for the Mac (the newest lines below it, out of view). The server makes this device's size count.
   */
  const look = () => {
    const s = ws.current
    if (!visibleRef.current || document.visibilityState !== 'visible' || s?.readyState !== WebSocket.OPEN) return
    const now = Date.now()
    if (now - lookedAt.current < 1500) return
    lookedAt.current = now
    s.send(JSON.stringify({ t: 'look' }))
  }

  const send = (d: string) => {
    const s = ws.current
    if (s?.readyState === WebSocket.OPEN && term.current) s.send(JSON.stringify({ t: 'd', d }))
    else queued.current.push(d)
  }

  useEffect(() => {
    if (!box.current) return
    const t = new Terminal({ cursorBlink: true, fontSize: touch ? 13 : 14, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', theme: { background: '#16181d' }, scrollback: 5000, allowProposedApi: false })
    const f = new FitAddon()
    t.loadAddon(f)
    t.open(box.current)
    try {
      f.fit()
    } catch {
      /* hidden: fitted when shown */
    }
    term.current = t
    fit.current = f
    let closed = false
    let socket: WebSocket | null = null
    let tries = 0
    let retry: ReturnType<typeof setTimeout> | null = null
    const finish = (message: string | null) => {
      setError(message)
      setState('ended')
      onEnded?.(message)
    }
    const again = (now = false) => {
      if (closed || retry === undefined) return
      if (retry) clearTimeout(retry)
      // 1s, 2s, 4s… up to 30s; at once when the app is back on screen
      retry = setTimeout(connect, now ? 0 : Math.min(30_000, 1000 * 2 ** Math.min(tries, 5)))
    }
    const connect = () => {
      retry = null
      if (closed) return
      tries++
      getTicket(t.cols || 80, t.rows || 24)
        .then((ticket) => {
          if (closed) return
          let exited = false
          let opened = false
          socket = new WebSocket(wsUrl(`/terminal?ticket=${encodeURIComponent(ticket)}&cols=${t.cols || 80}&rows=${t.rows || 24}`))
          socket.binaryType = 'arraybuffer'
          ws.current = socket
          socket.onmessage = (m) => {
            if (typeof m.data !== 'string') return t.write(new Uint8Array(m.data as ArrayBuffer))
            const msg = JSON.parse(m.data) as { t: string; message?: string }
            if (msg.t === 'ready') {
              opened = true
              tries = 0
              setState('open')
              setError(null)
              for (const d of queued.current.splice(0)) socket!.send(JSON.stringify({ t: 'd', d }))
              onReady?.()
            }
            if (msg.t === 'exit') exited = true
            if (msg.t === 'error') setError(msg.message ?? null)
          }
          socket.onclose = () => {
            if (closed) return
            // the session ended (exit), or it never got going: the tab ends; otherwise the connection dropped: back to it
            if (exited || (!opened && tries >= 4)) return finish(null)
            setState('reconnecting')
            again()
          }
        })
        .catch((e: Error & { status?: number }) => {
          if (closed) return
          // locked, or no such project any more: nothing to retry
          if (e.status && e.status < 500 && e.status !== 408) return finish(e.message)
          setState('reconnecting')
          again()
        })
    }
    connect()
    const back = () => {
      if (document.visibilityState === 'visible' && socket?.readyState !== WebSocket.OPEN && socket?.readyState !== WebSocket.CONNECTING) again(true)
      else look()
    }
    document.addEventListener('visibilitychange', back)
    window.addEventListener('online', back)
    window.addEventListener('focus', look)
    const el = box.current
    el.addEventListener('pointerdown', look, true)
    // A finger swipe in a full-screen program that takes the mouse (tmux, with its mouse mode on): sent as mouse
    // wheel turns, so tmux scrolls its history. (Its screen has no scrollback of its own for the swipe to scroll.)
    let swipeY: number | null = null
    const takesWheel = () => t.buffer.active.type === 'alternate' && t.modes.mouseTrackingMode !== 'none'
    const touchStart = (e: TouchEvent) => {
      swipeY = e.touches.length === 1 && takesWheel() ? e.touches[0].clientY : null
    }
    const touchMove = (e: TouchEvent) => {
      if (swipeY === null || e.touches.length !== 1 || !takesWheel()) return
      const row = el.clientHeight / (t.rows || 24)
      const y = e.touches[0].clientY
      const turns = Math.trunc((y - swipeY) / row)
      e.preventDefault()
      e.stopPropagation()
      if (!turns) return
      swipeY += turns * row
      const r = el.getBoundingClientRect()
      const col = Math.min(t.cols, Math.max(1, Math.ceil(((e.touches[0].clientX - r.left) / r.width) * t.cols)))
      const line = Math.min(t.rows, Math.max(1, Math.ceil(((y - r.top) / r.height) * t.rows)))
      // finger down: back through the history (wheel up, 64); finger up: wheel down (65)
      send(`\x1b[<${turns > 0 ? 64 : 65};${col};${line}M`.repeat(Math.abs(turns)))
    }
    el.addEventListener('touchstart', touchStart, { capture: true, passive: true })
    el.addEventListener('touchmove', touchMove, { capture: true, passive: false })
    t.onData((d) => {
      // Ctrl from the key row: the next letter as its control key
      if (ctrlRef.current && d.length === 1 && /[a-z@[\\\]^_]/i.test(d)) {
        setCtrl(false)
        return send(String.fromCharCode(d.toUpperCase().charCodeAt(0) & 0x1f))
      }
      send(d)
    })
    const ro = new ResizeObserver(() => {
      if (!box.current?.offsetWidth) return
      try {
        f.fit()
      } catch {
        return
      }
      // typing (the keyboard just came up and the box shrank above it): keep the prompt in view
      if (box.current?.contains(document.activeElement)) t.scrollToBottom()
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'r', cols: t.cols, rows: t.rows }))
    })
    ro.observe(box.current)
    return () => {
      closed = true
      if (retry) clearTimeout(retry)
      document.removeEventListener('visibilitychange', back)
      window.removeEventListener('online', back)
      window.removeEventListener('focus', look)
      el.removeEventListener('pointerdown', look, true)
      el.removeEventListener('touchstart', touchStart, true)
      el.removeEventListener('touchmove', touchMove, true)
      ro.disconnect()
      socket?.close()
      t.dispose()
    }
    // a tab's session is made once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    handle?.({ send, focus: () => term.current?.focus(), ready: state === 'open' })
  })

  useEffect(() => {
    if (!visible) return
    requestAnimationFrame(() => {
      try {
        fit.current?.fit()
      } catch {
        /* not laid out yet */
      }
      look()
      if (!touch && focus) term.current?.focus()
    })
  }, [visible, focus, touch])

  return (
    <div className="ws-term" style={{ display: visible ? undefined : 'none' }}>
      <div className="ws-term-box" ref={box} onClick={() => term.current?.focus()} />
      {state === 'connecting' && <div className="ws-term-note">Connecting…</div>}
      {state === 'reconnecting' && <div className="ws-term-note">Reconnecting to the session…</div>}
      {state === 'ended' && <div className="ws-term-note">{error ? `❌ ${error}` : 'This session ended. Close the tab, or start another from +.'}</div>}
      {touch && state === 'open' && (
        <div className="terminal-keys">
          {KEYS.map((k) => (
            <button
              key={k.label}
              className={k.ctrl && ctrl ? 'on' : undefined}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                if (k.ctrl) return setCtrl(!ctrl)
                send(k.send!)
              }}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
