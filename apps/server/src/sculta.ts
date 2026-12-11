import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { log } from './log'

/**
 * Sculta: scripts → 3D models
 * ===========================
 *
 * Sculta (github.com/wrong-nebula/sculta) turns a short script in its
 * Sculta-Pipe language (`box | bevel | shell | cut` …) into a watertight
 * model – .glb to look at, .stl / .3mf to print, .step for CAD – and a
 * picture of it. It has no AI of its own: an AI writes the script.
 *
 * It's a separate program (GPL-3.0), run here as a command – never built
 * into Reconnotes. RECON_SCULTA names a command to use (a native binary, say);
 * otherwise the npm package is installed into the data folder the first
 * time it's needed, and kept up to date from Settings › Add-ons.
 */

export const FORMATS = { glb: 'model/gltf-binary', stl: 'model/stl', '3mf': 'model/3mf', obj: 'model/obj', step: 'model/step', png: 'image/png' } as const
export type Format = keyof typeof FORMATS

export interface Built {
  ok: boolean
  /** what Sculta said (its errors, for the AI to fix) */
  messages: string
  files: Partial<Record<Format, Buffer>>
}

/** "NOTE: --scene includes 2 consumed helper part(s) [seat, back]" → ['seat', 'back'] */
export function consumedParts(out: string): string[] {
  const m = /consumed helper part\(s\) \[([^\]]*)\]/.exec(out)
  return m ? m[1].split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z]\w*$/.test(s)) : []
}

const TIMEOUT = 90_000
const SPEC_MAX = 16_000

function exec(cmd: string, args: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: process.env })
    let out = ''
    const take = (d: Buffer) => (out = (out + d.toString('utf8')).slice(-200_000))
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const timer = setTimeout(() => (child.kill('SIGKILL'), (out += '\n(it took too long and was stopped)')), opts.timeoutMs ?? TIMEOUT)
    child.on('error', (e) => (clearTimeout(timer), resolve({ code: 127, out: e.message })))
    child.on('close', (code) => (clearTimeout(timer), resolve({ code: code ?? 1, out })))
    // a command that exits before reading its input makes the write fail (EPIPE):
    // that's already reported by 'close' – unhandled, it would take the server down
    child.stdin.on('error', () => {})
    child.stdin.end(opts.input ?? '')
  })
}

export interface ScultaStatus {
  /** RECON_SCULTA: a command of your own – not managed here */
  custom: boolean
  installed: string | null
  previous: string | null
  latest: string | null
  checkedAt: number | null
  auto: boolean
  busy: boolean
  lastError: string | null
}

interface Installed {
  version: string
  dir: string
  bin: string
  at: number
}

const PKG = 'sculta-3d'
const CHECK_EVERY = 24 * 60 * 60_000

/**
 * Kept up to date safely: each version goes in a folder of its own
 * (tools/sculta/<version>), installed without running any install scripts, as
 * the server's own unprivileged user; it's tried (`sculta spec` must work)
 * before it's used, the version before stays for rolling back, and a failed
 * update changes nothing. Updates are by hand (Settings › Add-ons) unless
 * automatic updates are switched on: then once a day.
 */
export class Sculta {
  private installing: Promise<Installed> | null = null
  private specText: string | null = null
  private latestSeen: { version: string; at: number } | null = null
  private lastError: string | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(
    private dataDir: string,
    private settings?: { get: () => { auto: boolean }; set: (v: { auto: boolean }) => void },
  ) {}

  private get root() {
    return path.join(this.dataDir, 'tools', 'sculta')
  }
  private get stateFile() {
    return path.join(this.root, 'installed.json')
  }

  private state(): { current: Installed | null; previous: Installed | null; skip?: string | null } {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as { current: Installed | null; previous: Installed | null; skip?: string | null }
      if (s.current && !fs.existsSync(s.current.bin)) s.current = null
      if (s.previous && !fs.existsSync(s.previous.bin)) s.previous = null
      return s
    } catch {
      return { current: null, previous: null }
    }
  }

  private saveState(s: { current: Installed | null; previous: Installed | null; skip?: string | null }) {
    fs.mkdirSync(this.root, { recursive: true })
    const tmp = this.stateFile + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
    fs.renameSync(tmp, this.stateFile)
  }

  /** The sculta command: RECON_SCULTA, or the version installed here (installed now if there's none). */
  async command(): Promise<string> {
    if (process.env.RECON_SCULTA) return process.env.RECON_SCULTA
    const cur = this.state().current
    if (cur) return cur.bin
    return (await this.install('latest')).bin
  }

  /** The newest version on npm (asked at most every few hours unless `fresh`). */
  async latest(fresh = false): Promise<string | null> {
    if (!fresh && this.latestSeen && Date.now() - this.latestSeen.at < 6 * 60 * 60_000) return this.latestSeen.version
    const r = await exec('npm', ['view', PKG, 'version'], { timeoutMs: 30_000 })
    const v = r.out.trim().split('\n').pop()?.trim() ?? ''
    if (r.code !== 0 || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(v)) {
      this.lastError = `Couldn’t ask npm for the newest version: ${r.out.trim().split('\n').slice(-2).join(' ')}`
      return this.latestSeen?.version ?? null
    }
    this.latestSeen = { version: v, at: Date.now() }
    return v
  }

  async status(fresh = false): Promise<ScultaStatus> {
    const s = this.state()
    const custom = Boolean(process.env.RECON_SCULTA)
    return {
      custom,
      installed: custom ? null : (s.current?.version ?? null),
      previous: s.previous?.version ?? null,
      // never waits on npm unless asked to (Check for updates): the newest is looked up in the background
      latest: custom ? null : fresh ? await this.latest(true).catch(() => null) : this.latestSeen?.version ?? (void this.latest().catch(() => null), null),
      checkedAt: this.latestSeen?.at ?? null,
      auto: this.settings?.get().auto ?? false,
      busy: this.installing !== null,
      lastError: this.lastError,
    }
  }

  setAuto(auto: boolean) {
    this.settings?.set({ auto })
  }

  /**
   * Install a version beside the one in use, try it, then switch to it (the old one kept
   * for rolling back). If anything fails, the one in use stays.
   */
  install(version: string): Promise<Installed> {
    if (process.env.RECON_SCULTA) return Promise.reject(new Error('Sculta is your own command here (RECON_SCULTA): update it yourself.'))
    if (version !== 'latest' && !/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) return Promise.reject(new Error('Not a version.'))
    this.installing ??= (async () => {
      const staging = path.join(this.root, `staging-${Date.now()}`)
      try {
        fs.mkdirSync(staging, { recursive: true })
        log.info(`add-ons: installing Sculta ${version}`)
        // no install scripts: nothing from the package runs while installing; npm checks every file's integrity
        const r = await exec('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefix', staging, `${PKG}@${version}`], { timeoutMs: 5 * 60_000 })
        if (r.code !== 0) throw new Error(`npm couldn’t install it: ${r.out.trim().split('\n').slice(-3).join(' ')}`)
        const got = (JSON.parse(fs.readFileSync(path.join(staging, 'node_modules', PKG, 'package.json'), 'utf8')) as { version: string }).version
        const binName = ['sculta-3d', 'sculta'].find((b) => fs.existsSync(path.join(staging, 'node_modules', '.bin', b)))
        if (!binName) throw new Error('The package has no sculta command.')
        // tried before it's used
        const t = await exec(path.join(staging, 'node_modules', '.bin', binName), ['spec'], { timeoutMs: 60_000 })
        if (t.code !== 0 || !t.out.trim()) throw new Error(`The new version didn’t work (sculta spec): ${t.out.trim().split('\n').slice(-2).join(' ')}`)
        const dir = path.join(this.root, got)
        const s = this.state()
        if (s.current?.version === got) {
          fs.rmSync(staging, { recursive: true, force: true })
          return s.current
        }
        fs.rmSync(dir, { recursive: true, force: true })
        fs.renameSync(staging, dir)
        const now: Installed = { version: got, dir, bin: path.join(dir, 'node_modules', '.bin', binName), at: Date.now() }
        // the one before stays (to roll back to); older ones go
        const keep = new Set([now.dir, s.current?.dir].filter(Boolean) as string[])
        if (s.previous && !keep.has(s.previous.dir)) fs.rmSync(s.previous.dir, { recursive: true, force: true })
        this.saveState({ current: now, previous: s.current })
        this.specText = null
        this.lastError = null
        log.info(`add-ons: Sculta ${got} in use${s.current ? ` (was ${s.current.version})` : ''}`)
        return now
      } catch (e) {
        fs.rmSync(staging, { recursive: true, force: true })
        this.lastError = (e as Error).message
        log.warn(`add-ons: Sculta ${version}: ${this.lastError}`)
        throw e
      }
    })().finally(() => (this.installing = null))
    return this.installing
  }

  /** Back to the version before – and automatic updates skip the one left until a newer one comes out. */
  rollBack(): Installed {
    const s = this.state()
    if (!s.previous) throw new Error('There’s no earlier version to go back to.')
    this.saveState({ current: s.previous, previous: s.current, skip: s.current?.version ?? null })
    this.specText = null
    log.info(`add-ons: Sculta back to ${s.previous.version}`)
    return s.previous
  }

  /** Once a day: with automatic updates on, a newer version is installed (tried first, as always). */
  startAutoUpdates() {
    const tick = async () => {
      if (!this.settings?.get().auto || process.env.RECON_SCULTA || !this.state().current) return
      const latest = await this.latest(true)
      const st = this.state()
      // not the version rolled back from: only a newer one than that
      if (latest && latest !== st.current?.version && latest !== st.skip) await this.install(latest).catch(() => {})
    }
    this.timer ??= setInterval(() => void tick(), CHECK_EVERY)
    this.timer.unref?.()
    setTimeout(() => void tick(), 5 * 60_000).unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** The language, as Sculta describes it (`sculta spec`), for an AI writing a script. */
  async spec(): Promise<string> {
    if (this.specText !== null) return this.specText
    const r = await exec(await this.command(), ['spec'], { timeoutMs: 60_000 })
    const text = r.code === 0 ? r.out.trim().slice(0, SPEC_MAX) : ''
    // kept only when it worked: a slow first start mustn't leave every later prompt without it
    if (text) this.specText = text
    return text
  }

  /** Check a script without building it (fast): Sculta's verdict and messages. */
  async lint(script: string): Promise<{ ok: boolean; messages: string }> {
    const r = await exec(await this.command(), ['lint', '-'], { input: script, timeoutMs: 30_000 })
    return { ok: r.code === 0, messages: r.out.trim().slice(-6000) }
  }

  /** Build a script: the formats asked for, and Sculta's messages (strict, with its critique: what to fix). */
  async build(script: string, formats: Format[] = ['glb', 'png']): Promise<Built> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-sculta-'))
    try {
      // --scene: every part (seat, back, legs…) – without it only the last one comes out
      const args = ['eval', '--strict', '--scene']
      for (const f of formats) args.push(...(f === 'png' ? ['--render', 'model.png'] : ['--out', `model.${f}`]))
      args.push('model.sculta')
      fs.writeFileSync(path.join(dir, 'model.sculta'), script)
      let r = await exec(await this.command(), args, { cwd: dir })
      // parts that were added into another part would come out twice: left out
      const used = consumedParts(r.out)
      if (r.code === 0 && used.length) {
        fs.writeFileSync(path.join(dir, 'model.sculta'), `${script}\n${used.map((p) => `del(${JSON.stringify(p)})`).join('\n')}\n`)
        r = await exec(await this.command(), args, { cwd: dir })
      }
      const files: Built['files'] = {}
      for (const f of formats) {
        const p = path.join(dir, `model.${f}`)
        if (fs.existsSync(p)) files[f] = fs.readFileSync(p)
      }
      const main = formats.find((f) => f !== 'png') ?? 'png'
      return { ok: r.code === 0 && Boolean(files[main]), messages: r.out.trim().slice(-6000), files }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}
