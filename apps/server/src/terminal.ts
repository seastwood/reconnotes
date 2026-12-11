import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type http from 'node:http'
import type { Duplex } from 'node:stream'
import { Client, type ClientChannel } from 'ssh2'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Config } from './config'
import type { Caller } from './devices'
import { log } from './log'

/**
 * A terminal on the server, in the app
 * ====================================
 *
 * Settings › Sync › Terminal opens a shell on the server – to run `claude`,
 * `reconnotes-update` or anything else – from any device signed in to it.
 * A shell is the whole machine, so it is guarded more than anything else:
 *
 *   - Off unless switched on in the server's configuration (RECON_TERMINAL),
 *     set up on the server itself by `reconnotes-server terminal-setup <user>`.
 *     Nothing in the app can switch it on.
 *   - A password of its own, asked each time, on top of the device's key.
 *     Five wrong tries lock it for 15 minutes.
 *   - Only over HTTPS: the password and the session never cross the network
 *     in the clear.
 *   - It runs as the user chosen at setup, never as the server's own user:
 *     the server logs in to this machine over SSH with a key that works only
 *     from the machine itself, and checks the machine's host key. So the
 *     shell is a real login (sudo, your home folder, `claude`), while the
 *     Reconnotes service itself stays locked down.
 *   - Every session is logged: which device, from where, when, how long.
 *
 * The app asks for a ticket with the password (POST /api/terminal/open),
 * then opens a WebSocket at /terminal with it: output comes back as binary
 * frames, and the app sends {"t":"d","d":text} for keys and
 * {"t":"r","cols","rows"} when the window changes size.
 */

export interface TerminalLogEntry {
  at: number
  device: string
  ip: string
  ended: number | null
  /** why it ended badly, or a refused attempt */
  error: string | null
}

export interface TerminalStatus {
  /** switched on in the configuration */
  enabled: boolean
  /** set up: a key, the machine's host key and a password */
  ready: boolean
  user: string | null
  /** this request came over HTTPS (needed to open it) */
  secure: boolean
  lockedUntil: number | null
  log: TerminalLogEntry[]
  /** devices that stay unlocked (Remember this device) */
  remembered: { id: string; device: string; at: number; used: number }[]
}

/** an unlock a device keeps (Remember this device): only from that device's key, and only while the password is the same */
interface Remembered {
  id: string
  /** sha256 of the token: the token itself is only on the device */
  hash: string
  /** whose key may use it: device:<id>, or main */
  caller: string
  device: string
  at: number
  used: number
  /** a fingerprint of the password it was given with: a new password ends it */
  pw: string
}
const REMEMBER_IDLE_MS = 30 * 86_400_000
const REMEMBER_MAX_MS = 90 * 86_400_000
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const callerKey = (c: Caller | undefined) => (c?.kind === 'device' ? `device:${c.id}` : 'main')

const TICKET_MS = 30_000
const MAX_TRIES = 5
const LOCK_MS = 15 * 60_000
/** open terminal tabs, on all devices together (each open tab – shown or not – keeps one) */
const MAX_SESSIONS = 32
/** an unlock (the workspace: files, git and terminal tabs without the password each time) lasts while it's used, up to a working day */
const UNLOCK_IDLE_MS = 2 * 60 * 60_000
const UNLOCK_MAX_MS = 12 * 60 * 60_000
const MAX_LOG = 50

/** Where setup leaves what the terminal needs, in the server's data folder. */
export function terminalPaths(dataDir: string) {
  const dir = path.join(dataDir, 'terminal')
  return { dir, key: path.join(dir, 'id_ed25519'), hostKey: path.join(dir, 'host_key.pub'), password: path.join(dir, 'password'), log: path.join(dir, 'sessions.json'), remembered: path.join(dir, 'remembered.json') }
}

/** scrypt$salt$hash, for the terminal's password. */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16)
  return `scrypt$${salt.toString('base64')}$${crypto.scryptSync(password, salt, 32).toString('base64')}`
}

export function checkPassword(password: string, stored: string): boolean {
  const [kind, salt, hash] = stored.trim().split('$')
  if (kind !== 'scrypt' || !salt || !hash) return false
  const want = Buffer.from(hash, 'base64')
  const got = crypto.scryptSync(password, Buffer.from(salt, 'base64'), want.length)
  return crypto.timingSafeEqual(got, want)
}

/** The key blob of an OpenSSH public key line ("ssh-ed25519 AAAA… comment"). */
export function keyBlob(line: string): Buffer | null {
  const b64 = line.trim().split(/\s+/)[1]
  return b64 ? Buffer.from(b64, 'base64') : null
}

/** Did this request reach us over HTTPS (directly, or through a proxy that says so)? */
export function isSecure(req: http.IncomingMessage): boolean {
  return Boolean((req.socket as { encrypted?: boolean }).encrypted) || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https'
}

interface Ticket {
  at: number
  device: string
  ip: string
  /** run this (a project's tmux session) instead of a plain login shell */
  command: string | null
  label: string | null
}

export class Terminal {
  private tickets = new Map<string, Ticket>()
  private unlocks = new Map<string, { at: number; used: number; device: string; ip: string }>()
  private fails: number[] = []
  private lockedUntil = 0
  private sessions = new Set<WebSocket>()
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  private paths: ReturnType<typeof terminalPaths>

  constructor(
    private config: Pick<Config, 'dataDir' | 'terminal' | 'terminalUser' | 'terminalHost' | 'terminalPort'>,
    /** a device's name, for the log */
    private deviceName: (c: Caller | undefined) => string,
    /** told when a session opens (a notification to every device) */
    private onOpen?: (device: string) => void,
  ) {
    this.paths = terminalPaths(config.dataDir)
  }

  private read(f: string): string | null {
    try {
      return fs.readFileSync(f, 'utf8')
    } catch {
      return null
    }
  }

  private ready(): boolean {
    return Boolean(this.config.terminalUser && this.read(this.paths.key) && this.read(this.paths.hostKey) && this.read(this.paths.password))
  }

  history(): TerminalLogEntry[] {
    try {
      return JSON.parse(this.read(this.paths.log) ?? '[]') as TerminalLogEntry[]
    } catch {
      return []
    }
  }

  private record(entry: TerminalLogEntry): TerminalLogEntry {
    const all = [entry, ...this.history()].slice(0, MAX_LOG)
    try {
      fs.mkdirSync(this.paths.dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(this.paths.log, JSON.stringify(all), { mode: 0o600 })
    } catch (e) {
      log.warn(`terminal log: ${(e as Error).message}`)
    }
    return entry
  }

  private update(at: number, patch: Partial<TerminalLogEntry>) {
    const all = this.history().map((e) => (e.at === at ? { ...e, ...patch } : e))
    try {
      fs.writeFileSync(this.paths.log, JSON.stringify(all), { mode: 0o600 })
    } catch {
      /* logged when it was written */
    }
  }

  status(req: http.IncomingMessage): TerminalStatus {
    const locked = this.lockedUntil > Date.now() ? this.lockedUntil : null
    return {
      enabled: this.config.terminal,
      ready: this.config.terminal && this.ready(),
      user: this.config.terminal ? this.config.terminalUser : null,
      secure: isSecure(req),
      lockedUntil: locked,
      log: this.config.terminal ? this.history().slice(0, 20) : [],
      remembered: this.config.terminal ? this.rememberedList().map(({ id, device, at, used }) => ({ id, device, at, used })) : [],
    }
  }

  /** Who it is, once the password (or an unlock from it) is right. Throws with what's wrong. */
  private gate(req: http.IncomingMessage, caller: Caller | undefined, cred: { password?: string; unlock?: string }): { device: string; ip: string } {
    if (cred.unlock) {
      const u = this.checkUnlock(req, cred.unlock, caller)
      if (!u) throw new TerminalError(401, 'Locked: enter the terminal’s password again.')
      return u
    }
    return this.checkPasswordFor(req, caller, cred.password ?? '')
  }

  private checkPasswordFor(req: http.IncomingMessage, caller: Caller | undefined, password: string): { device: string; ip: string } {
    if (!this.config.terminal) throw new TerminalError(403, 'The terminal is switched off on the server (RECON_TERMINAL).')
    if (!this.ready()) throw new TerminalError(409, 'The terminal isn’t set up yet: on the server run sudo reconnotes-server terminal-setup <user>.')
    if (!isSecure(req)) throw new TerminalError(403, 'The terminal opens only over HTTPS. Connect to the server with https:// (Settings › Sync).')
    const now = Date.now()
    if (this.lockedUntil > now) throw new TerminalError(429, `Too many wrong passwords: try again after ${new Date(this.lockedUntil).toLocaleTimeString()}.`)
    const device = this.deviceName(caller)
    const ip = req.socket.remoteAddress ?? ''
    if (!checkPassword(String(password ?? ''), this.read(this.paths.password) ?? '')) {
      this.fails = [...this.fails.filter((t) => t > now - LOCK_MS), now]
      this.record({ at: now, device, ip, ended: now, error: 'wrong password' })
      log.warn(`terminal: wrong password from ${device} (${ip})`)
      if (this.fails.length >= MAX_TRIES) {
        this.lockedUntil = now + LOCK_MS
        this.fails = []
        log.warn('terminal: locked for 15 minutes after 5 wrong passwords')
      }
      throw new TerminalError(401, 'Wrong password.')
    }
    this.fails = []
    return { device, ip }
  }

  /** A ticket to open one session within 30 seconds: with the password, or an unlock. `command`: what to run instead of a login shell. */
  open(req: http.IncomingMessage, caller: Caller | undefined, cred: { password?: string; unlock?: string }, command: string | null = null, label: string | null = null): string {
    const who = this.gate(req, caller, cred)
    // say so now, while the app can still show it (a refused WebSocket only says it closed)
    if (this.sessions.size >= MAX_SESSIONS) throw new TerminalError(429, `${MAX_SESSIONS} terminal tabs are already open on your devices. Close some (on this device or another one) and try again.`)
    const now = Date.now()
    for (const [t, v] of this.tickets) if (v.at < now - TICKET_MS) this.tickets.delete(t)
    const ticket = crypto.randomBytes(24).toString('base64url')
    this.tickets.set(ticket, { at: now, ...who, command, label })
    return ticket
  }

  private pwPrint(): string {
    return sha(this.read(this.paths.password) ?? '').slice(0, 16)
  }

  /** the remembered devices still good (the rest dropped) */
  private rememberedList(): Remembered[] {
    let all: Remembered[] = []
    try {
      all = JSON.parse(this.read(this.paths.remembered) ?? '[]') as Remembered[]
    } catch {
      all = []
    }
    const now = Date.now()
    const pw = this.pwPrint()
    const live = all.filter((r) => r.pw === pw && r.used > now - REMEMBER_IDLE_MS && r.at > now - REMEMBER_MAX_MS)
    if (live.length !== all.length) this.saveRemembered(live)
    return live
  }

  private saveRemembered(list: Remembered[]) {
    try {
      fs.mkdirSync(this.paths.dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(this.paths.remembered, JSON.stringify(list), { mode: 0o600 })
    } catch (e) {
      log.warn(`terminal: couldn't save the remembered devices: ${(e as Error).message}`)
    }
  }

  /**
   * The password, for an unlock: the workspace works without asking again while it's used
   * (2 hours idle, 12 at most) – or, remembered, on this device for 30 days unused (90 at most),
   * usable only with this device's own key, and ended by a new terminal password or Forget.
   */
  unlock(req: http.IncomingMessage, caller: Caller | undefined, password: string, remember = false): { token: string; until: number; remembered: boolean } {
    const who = this.checkPasswordFor(req, caller, password)
    const now = Date.now()
    const token = crypto.randomBytes(32).toString('base64url')
    if (remember) {
      const id = crypto.randomBytes(6).toString('hex')
      this.saveRemembered([...this.rememberedList(), { id, hash: sha(token), caller: callerKey(caller), device: who.device, at: now, used: now, pw: this.pwPrint() }])
    } else this.unlocks.set(token, { at: now, used: now, ...who })
    this.record({ at: now, device: who.device, ip: who.ip, ended: now, error: remember ? 'remembered this device for the workspace' : 'unlocked the workspace' })
    log.info(`terminal: workspace unlocked by ${who.device} (${who.ip})${remember ? ', remembered' : ''}`)
    this.onOpen?.(who.device)
    return { token, until: remember ? now + REMEMBER_IDLE_MS : now + UNLOCK_MAX_MS, remembered: remember }
  }

  /** Is this unlock still good (over HTTPS, and a remembered one from its own device)? Using it keeps it alive. */
  checkUnlock(req: http.IncomingMessage, token: string, caller?: Caller): { device: string; ip: string } | null {
    if (!this.config.terminal || !token || !isSecure(req)) return null
    const now = Date.now()
    const u = this.unlocks.get(token)
    if (u) {
      if (u.used < now - UNLOCK_IDLE_MS || u.at < now - UNLOCK_MAX_MS) {
        this.unlocks.delete(token)
        return null
      }
      u.used = now
      return { device: u.device, ip: u.ip }
    }
    const h = sha(token)
    const list = this.rememberedList()
    const r = list.find((x) => crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)))
    if (!r || r.caller !== callerKey(caller)) return null
    // written now and then, not on every request
    if (r.used < now - 10 * 60_000) {
      r.used = now
      this.saveRemembered(list)
    }
    return { device: r.device, ip: req.socket.remoteAddress ?? '' }
  }

  lock(token: string) {
    this.unlocks.delete(token)
    const h = sha(token)
    const list = this.rememberedList()
    if (list.some((r) => r.hash === h)) this.saveRemembered(list.filter((r) => r.hash !== h))
  }

  /** Forget a remembered device (Settings › Sync › Terminal): it asks for the password again. */
  forget(id: string) {
    this.saveRemembered(this.rememberedList().filter((r) => r.id !== id))
  }

  /** the user the terminal logs in as (and the workspace works as) */
  get user(): string | null {
    return this.config.terminal && this.ready() ? this.config.terminalUser : null
  }

  /** A WebSocket at /terminal: open the session its ticket was given for. */
  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
    const ticket = url.searchParams.get('ticket') ?? ''
    const t = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    const refuse = (code: number, why: string) => {
      socket.write(`HTTP/1.1 ${code} ${why}\r\nConnection: close\r\n\r\n`)
      socket.destroy()
    }
    if (!this.config.terminal || !t || t.at < Date.now() - TICKET_MS) return refuse(401, 'Unauthorized')
    if (!isSecure(req)) return refuse(403, 'Forbidden')
    if (this.sessions.size >= MAX_SESSIONS) return refuse(429, 'Too Many Requests')
    const cols = Math.max(20, Math.min(500, Number(url.searchParams.get('cols')) || 80))
    const rows = Math.max(5, Math.min(200, Number(url.searchParams.get('rows')) || 24))
    this.wss.handleUpgrade(req, socket, head, (ws) => this.run(ws, t, cols, rows))
  }

  private run(ws: WebSocket, t: Ticket, cols: number, rows: number) {
    this.sessions.add(ws)
    const entry = this.record({ at: Date.now(), device: t.device, ip: t.ip, ended: null, error: null })
    log.info(`terminal: opened by ${t.device} (${t.ip}) as ${this.config.terminalUser}${t.label ? ` – ${t.label}` : ''}`)
    if (!t.command) this.onOpen?.(t.device)
    const ssh = new Client()
    let shell: ClientChannel | null = null
    let size = { cols, rows }
    let nudge: ReturnType<typeof setTimeout> | null = null
    let ended = false
    const end = (error: string | null) => {
      if (ended) return
      ended = true
      if (nudge) clearTimeout(nudge)
      this.sessions.delete(ws)
      this.update(entry.at, { ended: Date.now(), error })
      log.info(`terminal: closed (${t.device})${error ? `: ${error}` : ''}`)
      if (error && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'error', message: error }))
      ws.close()
      ssh.end()
    }
    const pinned = keyBlob(this.read(this.paths.hostKey) ?? '')
    ssh
      .on('ready', () => {
        const started = (err: Error | undefined, stream: ClientChannel) => {
          if (err) return end(`couldn’t start a shell: ${err.message}`)
          shell = stream
          stream.on('data', (d: Buffer) => ws.readyState === ws.OPEN && ws.send(d))
          stream.stderr.on('data', (d: Buffer) => ws.readyState === ws.OPEN && ws.send(d))
          // the shell (or tmux session) itself ended: the app shouldn't reconnect
          stream.on('close', () => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'exit' }))
            end(null)
          })
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'ready', user: this.config.terminalUser }))
        }
        const pty = { term: 'xterm-256color', cols, rows }
        if (t.command) ssh.exec(t.command, { pty }, started)
        else ssh.shell(pty, started)
      })
      .on('error', (err) => end(/authentication/i.test(err.message) ? `the server couldn’t log in as ${this.config.terminalUser} – run terminal-setup again` : err.message))
      .connect({
        host: this.config.terminalHost,
        port: this.config.terminalPort,
        username: this.config.terminalUser!,
        privateKey: fs.readFileSync(this.paths.key),
        readyTimeout: 10_000,
        // the key type setup pinned
        algorithms: { serverHostKey: ['ssh-ed25519'] },
        keepaliveInterval: 30_000,
        // this machine, and no other: its host key as setup found it
        hostVerifier: (key: Buffer) => Boolean(pinned && key.equals(pinned)),
      })
    ws.on('message', (data, binary) => {
      if (!shell) return
      if (binary) return void shell.write(data as Buffer)
      try {
        const m = JSON.parse(String(data)) as { t: string; d?: string; cols?: number; rows?: number }
        if (m.t === 'd' && typeof m.d === 'string') shell.write(m.d)
        else if (m.t === 'r') {
          size = { cols: Math.max(20, Math.min(500, Number(m.cols) || 80)), rows: Math.max(5, Math.min(200, Number(m.rows) || 24)) }
          shell.setWindow(size.rows, size.cols, 0, 0)
        } else if (m.t === 'look' && !nudge) {
          // this device is the one being looked at: a tmux tab open on several devices takes the size of the one
          // that last typed or resized (window-size latest), and the same size again doesn't count – so one row
          // less, then back, and the window fits this screen (and the others show it cut down)
          const s = size
          shell.setWindow(Math.max(5, s.rows - 1), s.cols, 0, 0)
          nudge = setTimeout(() => {
            nudge = null
            if (shell && !ended) shell.setWindow(size.rows, size.cols, 0, 0)
          }, 120)
        }
      } catch {
        /* not ours */
      }
    })
    ws.on('close', () => end(null))
    ws.on('error', () => end(null))
  }

  close() {
    for (const ws of this.sessions) ws.terminate()
    this.wss.close()
  }
}

export class TerminalError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
