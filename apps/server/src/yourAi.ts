import * as Y from 'yjs'
import { FROM_NOTES, WORKSPACE_DOC, YOUR_AI, YOUR_AI_NAME, asksFor3dModel, effectiveFolderId, findAiTasks, folderRules, listFolders, noteDocName, noteToMarkdown, setAiAttrs, taskNodes, type AiTask } from '@reconnotes/core'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import type { Notifier } from './notify'
import type { Ai } from './ai'
import { RETRY_AFTER, UNREACHABLE, type Job, type Jobs } from './jobs'
import { askGeneral, askNotes } from './ask'
import { DEFAULT_URLS, NoAgentError, stripThinking, withAgentLimit, type AgentConfig } from './agents'
import { isPrivateHost } from './netGuard'
import { TaskError, changeTask, writeOutcome } from './aiTaskWrite'
import { todayLabel } from './timeRange'
import { log } from './log'
import { TaskGraph } from './taskGraph'
import { ownView, taskBrief } from './taskBrief'

/**
 * Your AI, working for you and for your AI apps
 * =============================================
 *
 * The AI models set up on your server (Settings › AI agents – usually your
 * own, on your own hardware) can take work off a paid AI app's hands:
 *
 * - **To-dos.** A to-do marked *Ready for your AI* (aiFor = your-ai) is
 *   picked up here as soon as the note is saved: claimed, worked on through
 *   the job queue (so it waits its turn behind what you asked for, and never
 *   runs beside another AI job), and finished in the note – done with a
 *   summary and a result note, a question for you, or dropped – just as an AI
 *   app would.
 * - **For AI apps (MCP).** Claude can ask your AI about your notes (it reads
 *   them itself and answers with its sources: a paragraph comes back instead
 *   of ten notes, which saves Claude's tokens), hand it a text job
 *   (summarise, extract, draft…), or pass it a task to do on its own.
 */

/** a claim by your AI holds this long (it may wait behind other jobs once started) */
const LEASE_MS = 60 * 60_000
/** how much of the to-do's own note goes in */
const NOTE_CHARS = 12_000
const RELATED_NOTES = 3
/** the to-do's brief (taskBrief.ts): where it sits, its links, your context, linked and related notes */
const BRIEF_CHARS = 10_000

/** What AI apps may do with your AI, for every app (Settings › AI agents › AI apps). */
export interface AppsSettings {
  /** only agents on your own network – never a cloud or paid API */
  ownOnly: boolean
  /** requests an hour, per app (asks, jobs and to-dos passed on) */
  perHour: number
}
const APPS_KEY = 'yourAi.apps'
export const APPS_DEFAULTS: AppsSettings = { ownOnly: true, perHour: 30 }
/** an app's requests waiting in the queue at once */
const MAX_WAITING = 3

export class AppLimitError extends TaskError {}

export interface McpAiInput {
  tool: 'ask' | 'work'
  /** the AI app (its key) that asked */
  keyId: string
  keyName: string
  question?: string
  /** ask: from the notes, or anything (no notes) */
  mode?: 'notes' | 'anything'
  /** ask: only these folders (and their subfolders); null = everything the app may see */
  folders?: string[] | null
  /** work: what to do, and the text to do it with */
  instructions?: string
  text?: string
}

/**
 * Your AI here only writes text, yet small models often say they ran something
 * ("Committed and pushed.") when nothing ran. Such a reply is flagged, so it
 * isn't taken for done work.
 */
const FIRST_PERSON_DONE = /\b(?:I(?:'ve| have)?|I’ve)\s+(?:\w+\s+){0,2}(?:committed|pushed|merged|deployed|installed|restarted|executed|ran|rebased|uploaded|sent|emailed)\b|\b(?:changes|code|it|everything|branch|commit)\s+(?:has|have|was|were|is|are)\s+(?:now\s+|been\s+|successfully\s+)*(?:committed|pushed|merged|deployed)\b|^\W*(?:done[.!]?\s*)?(?:committed|pushed|merged|deployed)\b/im
export const NOTHING_RAN = '⚠ Your AI can’t run commands, so nothing was run:'
export function claimsAction(text: string): boolean {
  return FIRST_PERSON_DONE.test(text)
}

/** What your AI's reply to a to-do comes to. */
export function parseTaskReply(raw: string): { status: 'done' | 'dropped' | 'question'; words: string; details: string } {
  const out = readTaskReply(raw)
  if (out.status === 'done' && claimsAction(`${out.words}\n${out.details}`)) return { ...out, words: `${NOTHING_RAN} ${out.words}`.slice(0, 600) }
  return out
}
function readTaskReply(raw: string): { status: 'done' | 'dropped' | 'question'; words: string; details: string } {
  const text = stripThinking(raw)
    .replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, '$1')
    .trim()
  const q = /^\W*question\**\s*:\**\s*([\s\S]+)$/i.exec(text)
  if (q) return { status: 'question', words: q[1].trim().slice(0, 600), details: '' }
  const c = /^\W*cannot\**\s*:\**\s*([\s\S]+)$/i.exec(text)
  if (c) return { status: 'dropped', words: c[1].trim().slice(0, 600), details: '' }
  const s = /^\W*summary\**\s*:\**\s*(.+)$/im.exec(text)
  let words: string
  let rest: string
  if (s) {
    words = s[1].replace(/\*+$/, '').trim()
    rest = (text.slice(0, s.index) + text.slice(s.index + s[0].length)).trim()
  } else {
    // no summary line: the first sentence (or line) stands for it
    const first = /^[^\n]*?[.!?](?=\s|$)|^[^\n]+/.exec(text)?.[0] ?? text
    words = first.replace(/^#+\s*/, '').trim().slice(0, 300)
    rest = text
  }
  if (!words) words = 'Done.'
  // a short one-liner needs no note of its own: it goes with the summary
  if (rest && !rest.includes('\n') && rest.length <= 280 && rest !== words) return { status: 'done', words: `${words} ${rest}`.trim(), details: '' }
  if (rest === words) rest = ''
  return { status: 'done', words, details: rest }
}

export class YourAi {
  /** a 3D model asked for in a to-do: built in its note by the 3D builder (models3d.ts sets this), not answered in text */
  makeModel: ((noteId: string, request: string, fromNotes: boolean) => Promise<{ jobId: string }>) | null = null

  constructor(
    private store: Store,
    private sync: SyncEngine,
    private ai: Ai,
    private jobs: Jobs,
    private notifier?: Notifier,
  ) {
    jobs.register('ai-task', (job) => this.runTask(job))
    jobs.register('mcp-ai', (job) => this.runForApp(job))
    sync.onStored.push((noteId, doc) => this.noticeTasks(noteId, doc))
  }

  /** Is there an AI on the server that can write (Settings › AI agents)? */
  get available(): boolean {
    return this.ai.agents.available('ask') || this.ai.agents.available('compile')
  }

  appsSettings(): AppsSettings {
    const s = this.store.getSetting<Partial<AppsSettings>>(APPS_KEY) ?? {}
    return {
      ownOnly: s.ownOnly ?? APPS_DEFAULTS.ownOnly,
      perHour: Number.isFinite(s.perHour) ? Math.max(0, Math.min(1000, Math.round(s.perHour!))) : APPS_DEFAULTS.perHour,
    }
  }
  setAppsSettings(patch: Partial<AppsSettings>): AppsSettings {
    const cur = this.appsSettings()
    const next = {
      ownOnly: typeof patch.ownOnly === 'boolean' ? patch.ownOnly : cur.ownOnly,
      perHour: patch.perHour !== undefined && Number.isFinite(Number(patch.perHour)) ? Math.max(0, Math.min(1000, Math.round(Number(patch.perHour)))) : cur.perHour,
    }
    this.store.setSetting(APPS_KEY, next)
    return next
  }

  /** whether each host is on your own network (looked up now and then) */
  private hostOwn = new Map<string, { own: boolean; at: number }>()
  /** Does this agent run on your own network (not a cloud or paid API)? */
  async isOwn(a: AgentConfig): Promise<boolean> {
    if (a.kind === 'anthropic') return false
    let host = ''
    try {
      host = new URL(a.baseUrl || DEFAULT_URLS[a.kind]).hostname
    } catch {
      return false
    }
    const hit = this.hostOwn.get(host)
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.own
    const own = await isPrivateHost(host)
    this.hostOwn.set(host, { own, at: Date.now() })
    return own
  }

  /** The agents that answer for AI apps (Ask your notes, then Compile notes), and which are on your own network. */
  async agentsForApps(): Promise<{ id: string; name: string; own: boolean }[]> {
    const seen = new Set<string>()
    const out: { id: string; name: string; own: boolean }[] = []
    for (const a of [...this.ai.agents.chain('ask'), ...this.ai.agents.chain('compile')]) {
      if (seen.has(a.id)) continue
      seen.add(a.id)
      out.push({ id: a.id, name: a.model ? `${a.name} (${a.model})` : a.name, own: await this.isOwn(a) })
    }
    return out
  }

  /** Can AI apps use your AI at all (an agent they're allowed)? */
  async availableForApps(): Promise<boolean> {
    if (!this.available) return false
    if (!this.appsSettings().ownOnly) return true
    return (await this.agentsForApps()).some((a) => a.own)
  }

  /** Run work for an AI app on the agents it may use (also 3D models an app asked your AI for: models3d.ts). */
  async asApp<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.appsSettings().ownOnly) return fn()
    const own = new Set((await this.agentsForApps()).filter((a) => a.own).map((a) => a.id))
    // embedding models (search by meaning) too
    for (const a of this.ai.agents.chain('embed')) if (await this.isOwn(a)) own.add(a.id)
    try {
      return await withAgentLimit((a) => own.has(a.id), fn)
    } catch (e) {
      if (e instanceof NoAgentError)
        throw new Error('None of your AI agents for this runs on your own network, and AI apps may only use those (Settings › AI agents › AI apps).')
      throw e
    }
  }

  /** May this app start another request now? (throws why not) */
  checkApp(keyId: string) {
    const { perHour } = this.appsSettings()
    const mine = "kind IN ('mcp-ai', 'ai-task', 'model3d') AND json_extract(input, '$.keyId') = ?"
    const hour = this.store.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE ${mine} AND created_at > ?`).get(keyId, Date.now() - 3600_000) as { n: number }
    if (hour.n >= perHour)
      throw new AppLimitError(
        perHour === 0
          ? 'The user hasn’t allowed AI apps any requests to their AI.'
          : `This app has used its ${perHour} requests to the user’s AI for this hour. Do it yourself, or try again later.`,
      )
    const waiting = this.store.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE ${mine} AND status IN ('queued', 'running', 'paused')`).get(keyId) as { n: number }
    if (waiting.n >= MAX_WAITING) throw new AppLimitError(`This app already has ${waiting.n} requests waiting for the user’s AI: collect those first (home_ai_result).`)
  }

  /** A note was saved: queue the to-dos in it that wait for your AI. */
  noticeTasks(noteId: string, doc: Y.Doc) {
    const now = Date.now()
    // one finished here may free to-dos (here or in other notes) that waited for it
    if (taskNodes(doc).some((t) => t.done)) this.releaseSoon()
    const waiting = findAiTasks(doc, now).filter((t) => t.for === YOUR_AI && (t.status === 'ready' || t.stale))
    if (!waiting.length || this.locked(noteId)) return
    // those that come after unfinished to-dos wait (releaseSoon queues them when they're free)
    const graph = waiting.some((t) => t.after.length) ? TaskGraph.build(this.sync) : null
    // one an AI app passed on carries its key (while it waits): it runs as that app's work
    for (const t of waiting) if (!graph?.blocked(`${noteId}:${t.id}`)) this.queue(noteId, t, t.status === 'ready' ? t.key : null)
  }

  private releaseTimer: NodeJS.Timeout | null = null
  /** In a moment: queue the to-dos for your AI that waited for others, now finished. */
  private releaseSoon() {
    if (this.releaseTimer) return
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null
      try {
        this.release()
      } catch (e) {
        log.warn(`your AI: looking for freed to-dos failed: ${(e as Error).message}`)
      }
    }, 3000)
    this.releaseTimer.unref?.()
  }

  release() {
    const graph = TaskGraph.build(this.sync)
    const notes = new Set<string>()
    for (const g of graph.all()) if (g.after.length && g.status === 'ready' && !g.done && !graph.blocked(g.ref)) notes.add(g.noteId)
    for (const noteId of notes) {
      const doc = this.sync.getDoc(noteDocName(noteId))
      if (!doc || this.locked(noteId)) continue
      for (const t of findAiTasks(doc)) if (t.for === YOUR_AI && t.status === 'ready' && t.after.length && !graph.blocked(`${noteId}:${t.id}`)) this.queue(noteId, t, t.key)
    }
  }

  /** Queue a to-do for your AI (once: a second call finds the job already waiting). `keyId`: the AI app that passed it on. */
  queue(noteId: string, t: Pick<AiTask, 'id' | 'text'>, keyId: string | null = null) {
    return this.jobs.submit({
      kind: 'ai-task',
      title: t.text.slice(0, 120) || 'A to-do',
      noteId,
      input: { noteId, aiId: t.id, ...(keyId ? { keyId } : {}) },
      dedupeKey: `ai-task:${noteId}:${t.id}`,
    })
  }

  /** Notes in a password-protected folder are left alone. */
  private locked(noteId: string): boolean {
    const n = this.sync.noteMeta().get(noteId)
    if (!n) return true
    const ws = this.sync.getDoc(WORKSPACE_DOC)
    const rules = folderRules(ws ? listFolders(ws) : [])
    const f = effectiveFolderId(n, new Set(rules.keys()))
    return Boolean(f && rules.get(f)?.lockedBy)
  }

  private ctx() {
    return { store: this.store, sync: this.sync, notifier: this.notifier }
  }

  /** The job: claim the to-do, work on it, write the outcome. */
  private async runTask(job: Job) {
    const noteId = String(job.input.noteId ?? '')
    const aiId = String(job.input.aiId ?? '')
    const note = this.sync.noteMeta().get(noteId)
    if (!note || note.trashedAt) return { result: { skipped: 'The note is gone.' } }
    if (this.locked(noteId)) return { result: { skipped: 'The note is in a password-protected folder.' } }
    const now = Date.now()
    const waitsFor = TaskGraph.build(this.sync).blockers(`${noteId}:${aiId}`)
    if (waitsFor.length) return { result: { skipped: `It comes after ${waitsFor.length === 1 ? 'a to-do' : `${waitsFor.length} to-dos`} not finished yet: “${waitsFor[0].text.slice(0, 80)}”` } }
    let task: { text: string; details: string[] } | null
    try {
      task = await changeTask(this.ctx(), noteId, aiId, (t) => {
        if (t.for !== YOUR_AI) return null
        const free = t.status === 'ready' || t.stale || (t.status === 'working' && t.key === YOUR_AI)
        if (!free) return null
        setAiAttrs(t.el, { status: 'working', by: YOUR_AI_NAME, key: YOUR_AI, at: now, lease: now + LEASE_MS, note: null })
        return { text: t.text, details: t.details }
      })
    } catch (e) {
      if (e instanceof TaskError) return { result: { skipped: e.message } }
      throw e
    }
    if (!task) return { result: { skipped: 'It’s no longer waiting for your AI.' } }
    const ours = (t: AiTask) => {
      if (!(t.status === 'working' && t.key === YOUR_AI)) throw new TaskError('Taken back while your AI worked on it.')
    }
    const fromApp = typeof job.input.keyId === 'string' ? job.input.keyId : null
    try {
      // "build a 3D model of a robot based on the game manual": your AI can only write text, so the 3D builder
      // (which plans the parts, checks them and writes the script with your AI) makes it in this note
      const asked = [task.text, ...task.details].join('\n').trim()
      if (this.makeModel && asksFor3dModel(task.text)) {
        const { jobId } = await this.makeModel(noteId, asked, FROM_NOTES.test(asked))
        const words = 'Building the 3D model in this note – it appears at the end of the note when it’s ready.'
        await writeOutcome(this.ctx(), note, aiId, { status: 'done', words, details: '', by: YOUR_AI_NAME, key: YOUR_AI, guard: ours })
        log.info(`your AI passed a to-do in “${note.title}” to the 3D builder (job ${jobId})`)
        return { result: { status: 'done', summary: words, model3dJob: jobId } }
      }
      const prompt = await this.taskPrompt(noteId, aiId, task)
      const { text, agent } = await (fromApp ? this.asApp(() => this.ai.chat(prompt)) : this.ai.chat(prompt))
      const out = parseTaskReply(text)
      const { link } = await writeOutcome(this.ctx(), note, aiId, { ...out, by: YOUR_AI_NAME, key: YOUR_AI, guard: ours })
      log.info(`your AI (${agent}) ${out.status} a to-do in “${note.title}”`)
      return { result: { status: out.status, summary: out.words, ...(link ? { resultNote: link.id } : {}) }, agent }
    } catch (e) {
      if (e instanceof TaskError) return { result: { skipped: e.message } }
      const msg = (e as Error).message
      const retrying = UNREACHABLE.test(msg) && (job.attempts ?? 0) < RETRY_AFTER.length
      await (
        retrying
          ? // the job tries again by itself: the to-do waits, saying why
            changeTask(this.ctx(), noteId, aiId, (t) => {
              if (t.status === 'working' && t.key === YOUR_AI) setAiAttrs(t.el, { status: 'ready', by: null, key: fromApp, lease: null, note: `Your AI couldn’t be reached – trying again soon` })
            })
          : writeOutcome(this.ctx(), note, aiId, { status: 'dropped', words: `Your AI couldn’t do it: ${msg.slice(0, 300)}`, by: YOUR_AI_NAME, key: YOUR_AI, guard: ours })
      ).catch(() => {})
      throw e
    }
  }

  private async taskPrompt(noteId: string, aiId: string, task: { text: string; details: string[] }): Promise<string> {
    const meta = this.sync.noteMeta()
    const note = meta.get(noteId)!
    const doc = this.sync.getDoc(noteDocName(noteId))
    let md = doc ? noteToMarkdown(doc, { attachmentText: true }) : ''
    if (md.length > NOTE_CHARS) md = md.slice(0, NOTE_CHARS) + '\n…'
    const item = [`- [ ] ${task.text}`, ...task.details.map((d) => `  ${d}`)].join('\n')
    // the same frame of reference an agent gets when it claims a to-do (taskBrief.ts), smaller
    const el = doc ? findAiTasks(doc).find((t) => t.id === aiId)?.el : undefined
    const v = ownView(this.sync)
    const folder = (() => {
      const f = effectiveFolderId(note, v.liveFolders)
      return f ? (v.folders.get(f)?.path ?? 'a folder') : 'no folder'
    })()
    const brief = doc && el ? await taskBrief({ sync: this.sync, store: this.store }, v, TaskGraph.build(this.sync), { note, doc, el, aiId, item, folder }, { budget: BRIEF_CHARS, context: true, related: RELATED_NOTES }) : item
    return `You are the user's own AI assistant, built into their notes app. They handed you this to-do from their note “${note.title || 'Untitled'}”:

${brief}

(Lines under the to-do may hold earlier questions, marked ❓, with the user's answers below them.)

Do it now, as well as you can, in this one reply. You can't browse the web, run code or commands, or do anything outside this reply: produce the result as text – an answer, a draft, a list, a plan, a summary. Be practical and complete, without filler.

Never say you did something you can't do here: you haven't run, committed, pushed, merged, installed, deployed or sent anything. If the to-do asks for that (git, a server, a terminal, an email), write the exact steps or commands for the user to run, and start the summary with "Steps for you:".

The whole note it's in:
<<<
${md}
>>>

Today is ${todayLabel(Date.now(), new Date().getTimezoneOffset())}.

Reply in exactly this format:
SUMMARY: one sentence saying what you did or found.

Then the full result in Markdown (leave it out when the summary says it all).

If you can't do it without more information from the user, reply only with:
QUESTION: what you need to know.

If it can't be done in text at all (someone has to act in the world, or it needs tools you don't have), reply only with:
CANNOT: why, in one sentence.`
  }

  /** Work an AI app (MCP) handed to your AI. */
  private async runForApp(job: Job) {
    return this.asApp(() => this.workForApp(job))
  }
  private async workForApp(job: Job) {
    const i = job.input as unknown as McpAiInput
    if (i.tool === 'ask') {
      const q = String(i.question ?? '').slice(0, 2000)
      if (i.mode === 'anything') {
        const r = await askGeneral(this.ai, q)
        return { result: { answer: r.answer, sources: [] }, agent: r.agent }
      }
      const r = await askNotes(this.store, this.sync, this.ai, q, this.sync.meaning, { tzOffset: new Date().getTimezoneOffset() }, { folders: i.folders ?? null })
      return { result: { answer: r.answer, sources: r.sources.map((s) => ({ n: s.n, noteId: s.noteId, title: s.title, ...(s.section ? { section: s.section } : {}) })) }, agent: r.agent }
    }
    const prompt = `${String(i.instructions ?? '').slice(0, 4000)}

- Do exactly what is asked, with no preamble or closing remark.
- Stay with what the text says: don't add facts that aren't in it.
- Answer in the language of the text unless asked otherwise.
${i.text ? `\nThe text:\n<<<\n${String(i.text).slice(0, 60_000)}\n>>>` : ''}`
    const r = await this.ai.chat(prompt)
    return { result: { answer: r.text, sources: [] }, agent: r.agent }
  }

  /** Queue a job for an AI app and wait for it (up to `waitMs`): its result, or null while it still waits its turn. */
  async forApp(input: McpAiInput, title: string, waitMs: number): Promise<{ job: Job; done: boolean }> {
    this.checkApp(input.keyId)
    const job = this.jobs.submit({ kind: 'mcp-ai', title: title.slice(0, 200), input: input as unknown as Record<string, unknown> })
    return this.waitFor(job.id, input.keyId, waitMs)
  }

  /** A job an AI app started, once it's finished (or after `waitMs`). */
  async waitFor(id: string, keyId: string, waitMs: number): Promise<{ job: Job; done: boolean }> {
    const job = this.jobs.get(id)
    if (!job || job.kind !== 'mcp-ai' || job.input.keyId !== keyId) throw new TaskError('No such job from this app.')
    const end = Date.now() + waitMs
    let cur = job
    while (cur.status === 'queued' || cur.status === 'running' || cur.status === 'paused') {
      const left = end - Date.now()
      if (left <= 0) return { job: cur, done: false }
      let timer: NodeJS.Timeout | undefined
      cur = await Promise.race([
        this.jobs.wait(id),
        new Promise<Job>((r) => (timer = setTimeout(() => r(this.jobs.get(id)!), Math.min(left, 30_000)))),
      ]).finally(() => clearTimeout(timer))
      // waiting to try again (the AI couldn't be reached): no use holding on
      if (cur.status === 'queued' && cur.retryAt) return { job: cur, done: false }
    }
    return { job: cur, done: true }
  }
}
