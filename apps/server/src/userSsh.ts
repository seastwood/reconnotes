import { StringDecoder } from 'node:string_decoder'
import fs from 'node:fs'
import { Client, type SFTPWrapper } from 'ssh2'
import type { Config } from './config'
import { keyBlob, terminalPaths } from './terminal'

/**
 * The terminal's user, for the workspace
 * ======================================
 *
 * The Reconnotes service is sandboxed: it can't see your home folder, your
 * projects or your git. The workspace (projects.ts) reaches them the way the
 * terminal does – logged in to this machine over SSH as the user set up for
 * the terminal (terminal-setup) – to list and read files, save them, and run
 * git. One connection is kept while it's used and closed after a few idle
 * minutes.
 */

const IDLE_MS = 5 * 60_000
const EXEC_MS = 30_000
const MAX_OUTPUT = 4 * 1024 * 1024
/** SSH servers allow about 10 channels on one connection (MaxSessions): stay well under, and queue the rest */
const MAX_CHANNELS = 6

/** A word for sh, safely quoted. */
export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export interface DirEntry {
  name: string
  dir: boolean
  size: number
  mtime: number
}

export class UserSsh {
  private conn: Promise<{ client: Client; sftp: SFTPWrapper }> | null = null
  private idle: NodeJS.Timeout | null = null
  private home: string | null = null
  private open = 0
  private waiting: (() => void)[] = []

  /** One of the connection's channels, for as long as `fn` runs (the rest wait their turn). */
  private async channel<T>(fn: () => Promise<T>): Promise<T> {
    if (this.open >= MAX_CHANNELS) await new Promise<void>((r) => this.waiting.push(r))
    this.open++
    try {
      return await fn()
    } finally {
      this.open--
      this.waiting.shift()?.()
    }
  }

  constructor(private config: Pick<Config, 'dataDir' | 'terminalUser' | 'terminalHost' | 'terminalPort'>) {}

  private connect(): Promise<{ client: Client; sftp: SFTPWrapper }> {
    if (this.conn) return this.conn
    const p = terminalPaths(this.config.dataDir)
    const pinned = keyBlob(fs.readFileSync(p.hostKey, 'utf8'))
    const attempt: Promise<{ client: Client; sftp: SFTPWrapper }> = new Promise((resolve, reject) => {
      const client = new Client()
      let settled = false
      const fail = (e: Error) => {
        if (!settled) ((settled = true), reject(e))
      }
      // only this attempt is forgotten: a late "closed" from an old connection mustn't drop a newer one
      const drop = () => {
        if (this.conn === attempt) this.conn = null
      }
      const timer = setTimeout(() => (fail(new Error('The server couldn’t log in over SSH in time.')), client.end()), 20_000)
      client
        .on('ready', () =>
          client.sftp((err, sftp) => {
            clearTimeout(timer)
            if (err) {
              fail(err)
              client.end()
              return
            }
            settled = true
            resolve({ client, sftp })
          }),
        )
        .on('error', (e) => (clearTimeout(timer), drop(), fail(e)))
        // closed before it was ready (no error said why): fail, never hang
        .on('close', () => (clearTimeout(timer), drop(), fail(new Error('The SSH connection closed.'))))
        .connect({
          host: this.config.terminalHost,
          port: this.config.terminalPort,
          username: this.config.terminalUser!,
          privateKey: fs.readFileSync(p.key),
          readyTimeout: 10_000,
          keepaliveInterval: 30_000,
          algorithms: { serverHostKey: ['ssh-ed25519'] },
          hostVerifier: (key: Buffer) => Boolean(pinned && key.equals(pinned)),
        })
    })
    this.conn = attempt
    // a failed attempt isn't kept: the next call tries again
    attempt.catch(() => {
      if (this.conn === attempt) this.conn = null
    })
    return this.conn
  }

  private touch() {
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(() => this.close(), IDLE_MS)
    this.idle.unref?.()
  }

  close() {
    const c = this.conn
    this.conn = null
    void c?.then(({ client }) => client.end()).catch(() => {})
  }

  /** Run a command as the user (through their login shell, so their PATH: git, gh, claude). */
  async exec(command: string, opts: { input?: string; timeoutMs?: number; onStderr?: (chunk: string) => void } = {}): Promise<ExecResult> {
    const { client } = await this.connect()
    this.touch()
    return this.channel(() => new Promise<ExecResult>((resolve, reject) => {
      client.exec(`bash -lc ${sh(command)}`, (err, stream) => {
        if (err) return reject(err)
        const out: Buffer[] = []
        const errs: Buffer[] = []
        let size = 0
        const timer = setTimeout(() => {
          stream.close()
          reject(new Error(`took longer than ${Math.round((opts.timeoutMs ?? EXEC_MS) / 1000)} seconds`))
        }, opts.timeoutMs ?? EXEC_MS)
        stream.on('data', (d: Buffer) => {
          size += d.length
          if (size <= MAX_OUTPUT) out.push(d)
        })
        let errSize = 0
        const dec = new StringDecoder('utf8')
        stream.stderr.on('data', (d: Buffer) => {
          if (opts.onStderr) opts.onStderr(dec.write(d))
          errSize += d.length
          if (errSize <= MAX_OUTPUT) errs.push(d)
        })
        // killed by a signal: no exit code – that's a failure, not a success
        stream.on('close', (code: number | null) => {
          clearTimeout(timer)
          resolve({ code: typeof code === 'number' ? code : 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errs).toString('utf8') })
        })
        if (opts.input !== undefined) stream.end(opts.input)
        else stream.end()
      })
    }))
  }

  /** The user's home folder. */
  async homeDir(): Promise<string> {
    if (this.home) return this.home
    const r = await this.exec('printf %s "$HOME"')
    this.home = r.stdout.trim() || `/home/${this.config.terminalUser}`
    return this.home
  }

  async list(dir: string): Promise<DirEntry[]> {
    const { sftp } = await this.connect()
    this.touch()
    return new Promise((resolve, reject) =>
      sftp.readdir(dir, (err, list) => {
        if (err) return reject(new Error(err.message === 'No such file' ? 'That folder doesn’t exist.' : err.message))
        resolve(list.map((e) => ({ name: e.filename, dir: e.attrs.isDirectory(), size: e.attrs.size, mtime: e.attrs.mtime * 1000 })))
      }),
    )
  }

  async stat(file: string): Promise<{ dir: boolean; size: number; mtime: number } | null> {
    const { sftp } = await this.connect()
    this.touch()
    return new Promise((resolve) => sftp.stat(file, (err, a) => resolve(err ? null : { dir: a.isDirectory(), size: a.size, mtime: a.mtime * 1000 })))
  }

  async read(file: string, max: number): Promise<Buffer> {
    const { sftp } = await this.connect()
    this.touch()
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      const s = sftp.createReadStream(file, { start: 0, end: max - 1 })
      s.on('data', (d: Buffer) => {
        size += d.length
        chunks.push(d)
      })
      s.on('error', (e: Error) => reject(e))
      s.on('close', () => resolve(Buffer.concat(chunks, size)))
    })
  }

  /**
   * Save a file safely: written beside it first, with its permissions, then put in its place in one
   * step – a dropped connection never leaves half a file. A link is followed (the file it points at is
   * saved). Where that can't be done – a folder you can't add files to, an SFTP server without
   * OpenSSH's one-step rename – it's written in place, as an editor would; the file is never deleted first.
   */
  async write(file: string, data: Buffer): Promise<void> {
    const { sftp } = await this.connect()
    this.touch()
    const call = (fn: (cb: (err: Error | null | undefined) => void) => void) => new Promise<void>((resolve, reject) => fn((err) => (err ? reject(err) : resolve())))
    const target = await new Promise<string>((r) => sftp.realpath(file, (err, p) => r(err || !p ? file : p)))
    const mode = await new Promise<number | null>((r) => sftp.stat(target, (err, a) => r(err ? null : a.mode & 0o7777)))
    const inPlace = () => call((cb) => sftp.writeFile(target, data, mode === null ? {} : { mode }, cb))
    const tmp = `${target}.reconnotes-${Date.now().toString(36)}.tmp`
    try {
      await call((cb) => sftp.writeFile(tmp, data, { mode: mode ?? 0o644 }, cb))
    } catch {
      return inPlace()
    }
    try {
      if (mode !== null) await call((cb) => sftp.chmod(tmp, mode, cb))
      await call((cb) => sftp.ext_openssh_rename(tmp, target, cb))
    } catch {
      try {
        await inPlace()
      } finally {
        sftp.unlink(tmp, () => {})
      }
    }
  }
}
