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
}

const TICKET_MS = 30_000
const MAX_TRIES = 5
const LOCK_MS = 15 * 60_000
const MAX_SESSIONS = 3
const MAX_LOG = 50

/** Where setup leaves what the terminal needs, in the server's data folder. */
export function terminalPaths(dataDir: string) {
  const dir = path.join(dataDir, 'terminal')
  return { dir, key: path.join(dir, 'id_ed25519'), hostKey: path.join(dir, 'host_key.pub'), password: path.join(dir, 'password'), log: path.join(dir, 'sessions.json') }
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

export class Terminal {
  private tickets = new Map<string, { at: number; device: string; ip: string }>()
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
    return { enabled: this.config.terminal, ready: this.config.terminal && this.ready(), user: this.config.terminal ? this.config.terminalUser : null, secure: isSecure(req), lockedUntil: locked, log: this.config.terminal ? this.history().slice(0, 20) : [] }
  }

  /** The password, for a ticket to open one session within 30 seconds. Throws with what's wrong. */
  open(req: http.IncomingMessage, caller: Caller | undefined, password: string): string {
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
    for (const [t, v] of this.tickets) if (v.at < now - TICKET_MS) this.tickets.delete(t)
    const ticket = crypto.randomBytes(24).toString('base64url')
    this.tickets.set(ticket, { at: now, device, ip })
    return ticket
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

  private run(ws: WebSocket, t: { device: string; ip: string }, cols: number, rows: number) {
    this.sessions.add(ws)
    const entry = this.record({ at: Date.now(), device: t.device, ip: t.ip, ended: null, error: null })
    log.info(`terminal: opened by ${t.device} (${t.ip}) as ${this.config.terminalUser}`)
    this.onOpen?.(t.device)
    const ssh = new Client()
    let shell: ClientChannel | null = null
    let ended = false
    const end = (error: string | null) => {
      if (ended) return
      ended = true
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
        ssh.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
          if (err) return end(`couldn’t start a shell: ${err.message}`)
          shell = stream
          stream.on('data', (d: Buffer) => ws.readyState === ws.OPEN && ws.send(d))
          stream.stderr.on('data', (d: Buffer) => ws.readyState === ws.OPEN && ws.send(d))
          stream.on('close', () => end(null))
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'ready', user: this.config.terminalUser }))
        })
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
        else if (m.t === 'r') shell.setWindow(Math.max(5, Math.min(200, Number(m.rows) || 24)), Math.max(20, Math.min(500, Number(m.cols) || 80)), 0, 0)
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
