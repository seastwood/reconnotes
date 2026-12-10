import crypto from 'node:crypto'
import { findAiTasks, noteDocName } from '@reconnotes/core'
import type { AgentKeys } from './agentKeys'
import type { Notifier } from './notify'
import type { Projects } from './projects'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import { viewFor } from './mcp'
import { sh, type UserSsh } from './userSsh'
import { log } from './log'

/**
 * Automations: Claude Code, run on the server for a project, by itself
 * =====================================================================
 *
 * Each is a prompt for Claude in a project's folder (`claude -p`, as the
 * terminal's user), run
 *  - when a to-do in the project's notes is marked Ready for AI (the server
 *    looks every minute, which costs nothing: Claude runs only when there's
 *    something new), and/or
 *  - every so many minutes.
 * What Claude may do without asking is chosen per automation: only the
 * notes (Reconnotes' tools), also edit the project's files, or anything.
 * Every run is kept (its output, how it ended), and the devices are told
 * when one finishes. Switch one off and it never runs.
 */

export type Permission = 'notes' | 'edit' | 'all'

/** your own model for Claude Code (an Ollama agent): Claude Code talks to it instead of Anthropic */
export interface Engine {
  id: string
  name: string
  model: string
  baseUrl: string
}

/** What sends Claude Code to your own model: Ollama's Anthropic-compatible API. */
export function engineEnv(e: Engine): string {
  return `ANTHROPIC_BASE_URL=${sh(e.baseUrl)} ANTHROPIC_AUTH_TOKEN=ollama ANTHROPIC_API_KEY= `
}

export interface Automation {
  id: string
  projectId: string
  name: string
  prompt: string
  /** run when a to-do in the project's notes is marked Ready for AI */
  onReady: boolean
  /** and/or every so many minutes (null: not on a timer) */
  everyMinutes: number | null
  permission: Permission
  /** 'claude' (Anthropic), or the id of one of your own AI agents (Ollama) that Claude Code runs on */
  engine: string
  enabled: boolean
  createdAt: number
  lastRun: number | null
}

export interface AutomationRun {
  id: string
  automationId: string
  at: number
  ended: number | null
  why: string
  /** null while running */
  ok: boolean | null
  output: string
}

const SETTING = 'automations'
const RUNS = 'automationRuns'
const MAX_RUNS = 60
const MAX_OUTPUT = 12_000
const RUN_TIMEOUT = 30 * 60_000
const MIN_EVERY = 5
/** Claude runs at once, at most (the rest start at a later look) */
const MAX_RUNNING = 2

export const DEFAULT_PROMPT =
  'Work on the to-dos marked Ready for AI in this project’s Reconnotes notes: list_tasks, then for each one claim_task, do it, and complete_task (or ask_user if it needs my decision). If nothing is ready, stop.'

export class AutomationError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The claude command for a prompt and what it may do without asking (headless: anything not allowed is refused). */
export function claudeCommand(prompt: string, permission: Permission, engine: Engine | null = null): string {
  const flags =
    permission === 'all'
      ? '--dangerously-skip-permissions'
      : permission === 'edit'
        ? "--permission-mode acceptEdits --allowedTools 'mcp__reconnotes'"
        : "--allowedTools 'mcp__reconnotes'"
  return engine ? `${engineEnv(engine)}claude --model ${sh(engine.model)} -p ${sh(prompt)} ${flags}` : `claude -p ${sh(prompt)} ${flags}`
}

export class Automations {
  private running = new Map<string, AutomationRun>()
  /** to-dos each automation was already started for */
  private seen = new Map<string, Set<string>>()
  private timer: NodeJS.Timeout | null = null

  constructor(
    private ctx: {
      store: Store
      sync: SyncEngine
      keys: AgentKeys
      ssh: UserSsh
      projects: Projects
      notifier: Notifier
      /** is the terminal (its user) set up? */
      ready: () => boolean
      /** your own AI agents Claude Code can run on */
      engines?: () => Engine[]
    },
  ) {}

  start() {
    this.timer ??= setInterval(() => void this.tick().catch((e) => log.warn(`automations: ${(e as Error).message}`)), 60_000)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  list(projectId?: string): (Automation & { running: boolean })[] {
    const all = this.ctx.store.getSetting<Automation[]>(SETTING) ?? []
    return all.filter((a) => !projectId || a.projectId === projectId).map((a) => ({ ...a, running: this.running.has(a.id) }))
  }

  private save(list: Automation[]) {
    this.ctx.store.setSetting(SETTING, list.map(({ running: _r, ...a }: Automation & { running?: boolean }) => a))
  }

  get(id: string): Automation {
    const a = this.list().find((x) => x.id === id)
    if (!a) throw new AutomationError(404, 'No such automation.')
    return a
  }

  runs(automationId?: string): AutomationRun[] {
    const done = this.ctx.store.getSetting<AutomationRun[]>(RUNS) ?? []
    return [...this.running.values(), ...done].filter((r) => !automationId || r.automationId === automationId)
  }

  private clean(o: Partial<Automation>, base?: Automation): Omit<Automation, 'id' | 'createdAt' | 'lastRun'> {
    const projectId = String(o.projectId ?? base?.projectId ?? '')
    this.ctx.projects.get(projectId)
    const every = o.everyMinutes === undefined ? (base?.everyMinutes ?? null) : o.everyMinutes
    const everyMinutes = every === null || every === 0 ? null : Math.max(MIN_EVERY, Math.round(Number(every)) || MIN_EVERY)
    const onReady = o.onReady ?? base?.onReady ?? true
    if (!onReady && !everyMinutes) throw new AutomationError(400, 'Say when it runs: when a to-do is marked Ready for AI, every so many minutes, or both.')
    const permission = (['notes', 'edit', 'all'] as const).includes(o.permission as Permission) ? (o.permission as Permission) : (base?.permission ?? 'edit')
    const prompt = String(o.prompt ?? base?.prompt ?? DEFAULT_PROMPT).trim().slice(0, 4000)
    if (!prompt) throw new AutomationError(400, 'Give it something to do.')
    const engine = String(o.engine ?? base?.engine ?? 'claude')
    // checked when it's chosen – never when switching off or editing something else (its agent may be gone)
    if (o.engine !== undefined && engine !== 'claude' && !this.ctx.engines?.().some((e) => e.id === engine)) throw new AutomationError(400, 'That AI agent isn’t one of yours that Claude Code can run on (an Ollama agent).')
    return { projectId, name: String(o.name ?? base?.name ?? '').trim().slice(0, 80) || 'Work on Ready for AI to-dos', prompt, onReady, everyMinutes, permission, engine, enabled: o.enabled ?? base?.enabled ?? true }
  }

  create(o: Partial<Automation>): Automation {
    const a: Automation = { id: crypto.randomBytes(8).toString('hex'), createdAt: Date.now(), lastRun: null, ...this.clean(o) }
    this.save([...this.list(), a])
    // what's ready now is what it's for: picked up at the next look
    return a
  }

  update(id: string, o: Partial<Automation>): Automation {
    const base = this.get(id)
    const next = { ...base, ...this.clean(o, base) }
    this.save(this.list().map((a) => (a.id === id ? next : a)))
    return next
  }

  /** Off needs no unlock (the app's Settings can switch any off); on, edits and new ones do. */
  setEnabled(id: string, enabled: boolean): Automation {
    return this.update(id, { enabled })
  }

  remove(id: string) {
    this.save(this.list().filter((a) => a.id !== id))
    this.seen.delete(id)
  }

  /** Forget a project's automations along with it. */
  removeProject(projectId: string) {
    this.save(this.list().filter((a) => a.projectId !== projectId))
  }

  /** The to-dos marked Ready for AI that the project's Claude can see. */
  readyTasks(projectId: string): string[] {
    const p = this.ctx.projects.get(projectId)
    const key = p.keyId ? this.ctx.keys.get(p.keyId) : null
    if (!key) return []
    const v = viewFor(this.ctx.sync, key)
    const out: string[] = []
    for (const n of v.meta.values()) {
      if (!v.canRead(n)) continue
      const doc = this.ctx.sync.getDoc(noteDocName(n.id))
      if (!doc) continue
      for (const t of findAiTasks(doc)) if ((t.status === 'ready' || t.stale) && !t.for) out.push(`${n.id}:${t.id}`)
    }
    return out
  }

  /** Every minute: start what's due. */
  async tick(now = Date.now()) {
    if (!this.ctx.ready()) return
    for (const a of this.list()) {
      if (!a.enabled || this.running.has(a.id)) continue
      // its AI agent is gone or off: it waits (and its to-dos stay unseen) until one is chosen again
      if (a.engine && a.engine !== 'claude' && !this.ctx.engines?.().some((e) => e.id === a.engine)) continue
      let why: string | null = null
      let fresh: string[] = []
      try {
        if (a.onReady) {
          const ready = this.readyTasks(a.projectId)
          const seen = this.seen.get(a.id) ?? new Set<string>()
          fresh = ready.filter((t) => !seen.has(t))
          // forget what's no longer ready, so marking it again starts a run again
          this.seen.set(a.id, new Set(ready.filter((t) => seen.has(t))))
          if (fresh.length) why = `${fresh.length} to-do${fresh.length > 1 ? 's' : ''} marked Ready for AI`
        }
      } catch (e) {
        // its project is gone, say: the others still run
        log.warn(`automation “${a.name}”: ${(e as Error).message}`)
        continue
      }
      if (!why && a.everyMinutes && (!a.lastRun || now - a.lastRun >= a.everyMinutes * 60_000)) why = `every ${a.everyMinutes} minutes`
      // busy: it waits for a later look (its to-dos aren't marked seen, so they still start it)
      if (why && this.running.size >= MAX_RUNNING) continue
      if (why && fresh.length) for (const t of fresh) this.seen.get(a.id)!.add(t)
      if (why) void this.run(a.id, why).catch((e: Error) => log.warn(`automation “${a.name}”: ${e.message}`))
    }
  }

  /** Run it now (or because it's due). */
  async run(id: string, why = 'run by hand'): Promise<AutomationRun> {
    const a = this.get(id)
    if (this.running.has(id)) throw new AutomationError(409, 'It’s running already.')
    const p = this.ctx.projects.get(a.projectId)
    const engine = a.engine && a.engine !== 'claude' ? (this.ctx.engines?.().find((e) => e.id === a.engine) ?? null) : null
    if (a.engine && a.engine !== 'claude' && !engine) throw new AutomationError(409, 'Its AI agent is gone or switched off: choose another in the automation.')
    const run: AutomationRun = { id: crypto.randomBytes(6).toString('hex'), automationId: id, at: Date.now(), ended: null, why, ok: null, output: '' }
    this.running.set(id, run)
    this.save(this.list().map((x) => (x.id === id ? { ...x, lastRun: run.at } : x)))
    log.info(`automation “${a.name}” (${p.name}): ${why}`)
    try {
      const r = await this.ctx.ssh.exec(`cd ${sh(p.dir)} && command -v claude >/dev/null || { echo 'Claude Code isn’t installed for this user.' >&2; exit 127; }; ${claudeCommand(a.prompt, a.permission, engine)} </dev/null`, {
        timeoutMs: RUN_TIMEOUT,
      })
      run.ok = r.code === 0
      run.output = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim()
    } catch (e) {
      run.ok = false
      run.output = (e as Error).message
    }
    run.ended = Date.now()
    if (run.output.length > MAX_OUTPUT) run.output = '…' + run.output.slice(-MAX_OUTPUT)
    this.running.delete(id)
    this.ctx.store.setSetting(RUNS, [run, ...(this.ctx.store.getSetting<AutomationRun[]>(RUNS) ?? [])].slice(0, MAX_RUNS))
    this.ctx.notifier.alert({
      title: run.ok ? `Claude finished: ${a.name}` : `Claude couldn’t finish: ${a.name}`,
      message: `${p.name}: ${run.output.split('\n').filter(Boolean).pop()?.slice(0, 200) ?? (run.ok ? 'done' : 'failed')}`,
      link: null,
      failed: !run.ok,
    })
    return run
  }
}
