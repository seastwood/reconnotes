import { useEffect, useRef, useState } from 'react'
import { unlockState } from '../lib/workspaceApi'
import { X } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { api } from '../lib/api'
import { settings } from '../lib/settings'

/**
 * A terminal on the server (server: terminal.ts), full screen: the
 * terminal's password, then a shell as the user it was set up for. On a
 * phone or iPad, a row of keys a touch keyboard lacks (Esc, Tab, Ctrl,
 * arrows) sits under it.
 */

const wsUrl = (path: string) => settings.get().serverUrl.replace(/\/$/, '').replace(/^http/, 'ws') + path

type Phase = { kind: 'password'; error: string | null } | { kind: 'connecting' } | { kind: 'open'; user: string | null } | { kind: 'ended'; error: string | null }

const KEYS: { label: string; send?: string; ctrl?: true }[] = [
  { label: 'Esc', send: '\x1b' },
  { label: 'Tab', send: '\t' },
  { label: 'Ctrl', ctrl: true },
  { label: '^C', send: '\x03' },
  { label: '←', send: '\x1b[D' },
  { label: '↑', send: '\x1b[A' },
  { label: '↓', send: '\x1b[B' },
  { label: '→', send: '\x1b[C' },
]

export function TerminalView({ onClose }: { onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'password', error: null })
  const [password, setPassword] = useState('')
  const [ctrl, setCtrl] = useState(false)
  const ctrlRef = useRef(false)
  ctrlRef.current = ctrl
  const box = useRef<HTMLDivElement | null>(null)
  const ws = useRef<WebSocket | null>(null)
  const term = useRef<Terminal | null>(null)

  const send = (d: string) => ws.current?.readyState === WebSocket.OPEN && ws.current.send(JSON.stringify({ t: 'd', d }))

  const start = async (unlock?: string) => {
    setPhase({ kind: 'connecting' })
    let ticket: string
    try {
      ticket = (await api<{ ticket: string }>('POST', '/api/terminal/open', unlock ? { unlock } : { password })).ticket
    } catch (e) {
      return setPhase({ kind: 'password', error: unlock ? null : (e as Error).message })
    } finally {
      setPassword('')
    }
    setPhase({ kind: 'open', user: null })
    // the terminal itself, once its box is on screen
    requestAnimationFrame(() => {
      if (!box.current) return
      const t = new Terminal({ cursorBlink: true, fontSize: 14, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', theme: { background: '#16181d' }, scrollback: 5000 })
      const fit = new FitAddon()
      t.loadAddon(fit)
      t.open(box.current)
      fit.fit()
      term.current = t
      const s = new WebSocket(wsUrl(`/terminal?ticket=${encodeURIComponent(ticket)}&cols=${t.cols}&rows=${t.rows}`))
      s.binaryType = 'arraybuffer'
      ws.current = s
      s.onmessage = (m) => {
        if (typeof m.data !== 'string') return t.write(new Uint8Array(m.data as ArrayBuffer))
        const msg = JSON.parse(m.data) as { t: string; user?: string; message?: string }
        if (msg.t === 'ready') setPhase({ kind: 'open', user: msg.user ?? null })
        if (msg.t === 'error') setPhase({ kind: 'ended', error: msg.message ?? null })
      }
      s.onclose = () => setPhase((p) => (p.kind === 'ended' ? p : { kind: 'ended', error: null }))
      t.onData((d) => {
        // Ctrl from the key row: the next letter as its control key
        if (ctrlRef.current && d.length === 1 && /[a-z@[\\\]^_]/i.test(d)) {
          setCtrl(false)
          return send(String.fromCharCode(d.toUpperCase().charCodeAt(0) & 0x1f))
        }
        send(d)
      })
      const resize = () => {
        fit.fit()
        if (s.readyState === WebSocket.OPEN) s.send(JSON.stringify({ t: 'r', cols: t.cols, rows: t.rows }))
      }
      const ro = new ResizeObserver(resize)
      ro.observe(box.current)
      t.focus()
      cleanup.current = () => {
        ro.disconnect()
        s.close()
        t.dispose()
      }
    })
  }

  const cleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => cleanup.current?.(), [])
  // the workspace's unlock (remembered on this device, or this visit's) opens it without the password
  useEffect(() => {
    const token = unlockState.get().token
    if (token) void start(token)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const again = () => {
    cleanup.current?.()
    cleanup.current = null
    setPhase({ kind: 'password', error: null })
  }

  return (
    <div className="terminal-overlay" role="dialog" aria-label="Terminal">
      <div className="terminal-bar">
        <span className="terminal-title">
          Terminal{phase.kind === 'open' && phase.user ? ` – ${phase.user}` : ''}
          {phase.kind === 'ended' && ' – ended'}
        </span>
        <button className="icon" onClick={onClose} aria-label="Close the terminal" title="Close (ends the session)">
          <X size={18} />
        </button>
      </div>
      {(phase.kind === 'password' || phase.kind === 'connecting') && (
        <form
          className="terminal-login"
          onSubmit={(e) => {
            e.preventDefault()
            if (password) void start()
          }}
        >
          <p>The terminal runs on your server, as the user it was set up for. Its password:</p>
          <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" disabled={phase.kind === 'connecting'} />
          {phase.kind === 'password' && phase.error && <p className="status">❌ {phase.error}</p>}
          <div className="row">
            <button className="primary" type="submit" disabled={!password || phase.kind === 'connecting'}>
              {phase.kind === 'connecting' ? 'Opening…' : 'Open'}
            </button>
          </div>
        </form>
      )}
      {(phase.kind === 'open' || phase.kind === 'ended') && <div className="terminal-box" ref={box} onClick={() => term.current?.focus()} />}
      {phase.kind === 'open' && (
        <div className="terminal-keys">
          {KEYS.map((k) => (
            <button
              key={k.label}
              className={k.ctrl && ctrl ? 'on' : undefined}
              // keep the keyboard up
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                if (k.ctrl) return setCtrl(!ctrl)
                send(k.send!)
                term.current?.focus()
              }}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}
      {phase.kind === 'ended' && (
        <div className="terminal-ended">
          {phase.error ? `❌ ${phase.error}` : 'The session ended.'}
          <button onClick={again}>Open again</button>
        </div>
      )}
    </div>
  )
}
