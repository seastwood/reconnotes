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

  constructor(private config: Pick<Config, 'dataDir' | 'terminalUser' | 'terminalHost' | 'terminalPort'>) {}

  private connect(): Promise<{ client: Client; sftp: SFTPWrapper }> {
    if (this.conn) return this.conn
    const p = terminalPaths(this.config.dataDir)
    const pinned = keyBlob(fs.readFileSync(p.hostKey, 'utf8'))
    this.conn = new Promise((resolve, reject) => {
      const client = new Client()
      const drop = () => {
        this.conn = null
      }
      client
        .on('ready', () =>
          client.sftp((err, sftp) => {
            if (err) {
              client.end()
              return reject(err)
            }
            resolve({ client, sftp })
          }),
        )
        .on('error', (e) => (drop(), reject(e)))
        .on('close', drop)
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
  async exec(command: string, opts: { input?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    const { client } = await this.connect()
    this.touch()
    return new Promise((resolve, reject) => {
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
        stream.stderr.on('data', (d: Buffer) => errs.push(d))
        stream.on('close', (code: number | null) => {
          clearTimeout(timer)
          resolve({ code: code ?? 0, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errs).toString('utf8') })
        })
        if (opts.input !== undefined) stream.end(opts.input)
        else stream.end()
      })
    })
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

  async write(file: string, data: Buffer): Promise<void> {
    const { sftp } = await this.connect()
    this.touch()
    return new Promise((resolve, reject) => sftp.writeFile(file, data, (err) => (err ? reject(err) : resolve())))
  }
}
