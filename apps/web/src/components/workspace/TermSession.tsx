import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { settings } from '../../lib/settings'

/**
 * One terminal tab: xterm on screen, a WebSocket to the server's terminal
 * (terminal.ts), opened with a ticket. It stays connected while hidden behind
 * another tab, and a project's tab is a tmux session on the server, so it
 * keeps running even when this closes.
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
  touch,
  onReady,
  onEnded,
  handle,
}: {
  getTicket: (cols: number, rows: number) => Promise<string>
  visible: boolean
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
  const [state, setState] = useState<'connecting' | 'open' | 'ended'>('connecting')
  const [error, setError] = useState<string | null>(null)
  const [ctrl, setCtrl] = useState(false)
  const ctrlRef = useRef(false)
  ctrlRef.current = ctrl
  const queued = useRef<string[]>([])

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
    getTicket(t.cols || 80, t.rows || 24)
      .then((ticket) => {
        if (closed) return
        socket = new WebSocket(wsUrl(`/terminal?ticket=${encodeURIComponent(ticket)}&cols=${t.cols || 80}&rows=${t.rows || 24}`))
        socket.binaryType = 'arraybuffer'
        ws.current = socket
        socket.onmessage = (m) => {
          if (typeof m.data !== 'string') return t.write(new Uint8Array(m.data as ArrayBuffer))
          const msg = JSON.parse(m.data) as { t: string; message?: string }
          if (msg.t === 'ready') {
            setState('open')
            for (const d of queued.current.splice(0)) socket!.send(JSON.stringify({ t: 'd', d }))
            onReady?.()
          }
          if (msg.t === 'error') setError(msg.message ?? null)
        }
        socket.onclose = () => {
          setState('ended')
          onEnded?.(null)
        }
      })
      .catch((e: Error) => {
        setError(e.message)
        setState('ended')
        onEnded?.(e.message)
      })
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
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'r', cols: t.cols, rows: t.rows }))
    })
    ro.observe(box.current)
    return () => {
      closed = true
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
      if (!touch) term.current?.focus()
    })
  }, [visible, touch])

  return (
    <div className="ws-term" style={{ display: visible ? undefined : 'none' }}>
      <div className="ws-term-box" ref={box} onClick={() => term.current?.focus()} />
      {state === 'connecting' && <div className="ws-term-note">Connecting…</div>}
      {state === 'ended' && <div className="ws-term-note">{error ? `❌ ${error}` : 'This tab’s connection ended. A project’s session keeps running on the server: open it again from +.'}</div>}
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
