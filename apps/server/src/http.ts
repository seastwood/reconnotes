import crypto from 'node:crypto'
import { PROMPTS, listPrompts, setPrompt } from './prompts'
import { fixTranscripts } from './transcriptFix'
import { forgetVoice, knownVoices } from './voices'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { WORKSPACE_DOC, createNote, getContent, folderRules, noteReadOnly, getFolders, getNotes, noteGroup, readFolder, readNote, noteDocName, noteToMarkdown, getStrokes, extractNote, restoreNoteContent, listFolders } from '@reconnotes/core'
import type { Config } from './config'
import type { Store } from './store'
import { loadVersion, snapshotNow } from './versions'
import { askNotes, citeFinds } from './ask'
import { EmptyDrawingError, SyncEngine, safeEqual } from './sync'
import { Ai, compileMarker, isAiImage, keepCompileExtras, renderDrawingPng, sampleHandwritingPng, type CompilePart } from './ai'
import {
  AI_TASKS,
  AgentValidationError,
  AllAgentsFailedError,
  NoAgentError,
  TASK_LABELS,
  makeBackend,
  probeAgent,
  listModels,
  validateAgent,
  type AgentConfig,
  type AiSettings,
  warmOllama,
} from './agents'
import { initialTextStatus, queueAttachment, retryAttachments, attendeesFor, groupOfAttachment } from './attachments'
import { checkBackup, lastBackupCheck } from './backupCheck'
import { listBackups, runBackup } from './backup'
import { copyOffsite, offsiteSettings, testOffsite, type OffsiteSettings, type OffsiteStatus } from './offsite'
import { exportZip } from './exportZip'
import type { Caller, Devices } from './devices'
import { Shares, type PersonRow, type ShareRow } from './shares'
import { serveShare } from './shareServer'
import { AgentKeys, KEY_PERMISSIONS } from './agentKeys'
import { BUILD, UpdateCheck } from './updates'
import { Terminal, TerminalError } from './terminal'
import { UserSsh, sh } from './userSsh'
import { ProjectError, Projects } from './projects'
import { GithubLoginFlow } from './githubLogin'
import { checkWorkspace } from './workspaceCheck'
import { AutomationError, Automations, DEFAULT_PROMPT, engineEnv, type Engine } from './automations'
import { CLAUDE_CODE, Models3d, aboutOf } from './models3d'
import { refreshMeta } from './aiTaskWrite'
import { markdownToNodes } from './importNotes'
import { FORMATS, type Format } from './sculta'
import { serveMcp } from './mcp'
import type { YourAi } from './yourAi'
import { importNotes, unpack } from './importNotes'
import type { Jobs } from './jobs'
import type { Notifier } from './notify'
import { JOB_KINDS, compileMarkdown, removeJobResult, flipEditJob } from './jobHandlers'
import { backupNotes, describeBackups, restoreFromBackup } from './restoreBackup'
import { log } from './log'
import { aiHealth } from './health'
import { aiSkips, noteFilter, scopeFromQuery } from './access'
import { definesRule, ruleIds } from './sections'
import { findReferences, setIgnoredRef } from './references'
import { askRefs, chatModel, markModelPlaced, deleteConversation, listAllChats, markChatSeen, listConversations, scopeKey, setAskRefs } from './askHistory'
import { Tasks } from './tasks'
import { caCertificate, loadTls } from './tls'
import { digestSettings, type DigestSettings } from './digest'
import { notePieces, whereMatched } from './notePieces'
import type { Samples } from './bench'

export const VERSION = '0.1.0'

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, params: string[], url: URL) => Promise<void> | void

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  // live answers: never kept by the browser or a proxy (Cloudflare…) and shown again later
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new HttpError(413, 'upload too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

async function readJson<T>(req: http.IncomingMessage): Promise<T> {
  const body = await readBody(req, 1024 * 1024)
  try {
    return JSON.parse(body.toString('utf8')) as T
  } catch {
    throw new HttpError(400, 'invalid JSON')
  }
}

const ID = '([a-z0-9]{8,64})'
const HAS_LABELS = { handwriting: 1, picture: 1, recording: 1, file: 1, checklist: 1, link: 1, table: 1 }
const HAS_KINDS = new Set(Object.keys(HAS_LABELS))

export function createHttpServer(config: Config, store: Store, sync: SyncEngine, ai: Ai, devices: Devices, jobs: Jobs, notifier: Notifier, samples?: Samples, yourAi?: YourAi) {
  const callers = new WeakMap<http.IncomingMessage, Caller>()
  const shares = new Shares(store)
  const tasks = new Tasks(store, sync)
  const agentKeys = new AgentKeys(store)
  const updates = new UpdateCheck(config.updateCheck)
  // the terminal's user, for the workspace's files, git and Claude (userSsh.ts, projects.ts)
  const userSsh = new UserSsh(config)
  const localHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host
  const githubLogin = new GithubLoginFlow(userSsh)
  const projects: Projects = new Projects({ store, sync, keys: agentKeys, ssh: userSsh, mcpUrl: `http://${localHost.includes(':') ? `[${localHost}]` : localHost}:${config.port}/mcp` })
  // your own AI for Claude Code: Ollama (0.14+) speaks the API Claude Code uses, so Claude Code runs on your models
  const engines = (): Engine[] =>
    ai.agents
      .agents()
      .filter((a) => a.enabled && a.kind === 'ollama' && a.model)
      // the address as the terminal's user reaches it: a Docker-only name means this machine
      .map((a) => ({ id: a.id, name: a.name, model: a.model, apiUrl: a.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, ''), baseUrl: a.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '').replace(/\/\/(host\.docker\.internal|gateway\.docker\.internal)(?=[:/]|$)/, '//127.0.0.1') }))
  const automations = new Automations({ store, sync, keys: agentKeys, ssh: userSsh, projects, notifier, ready: () => Boolean(terminal.user), engines, onChange: () => jobs.poke() })
  automations.start()
  // 3D models in notes (models3d.ts): your AI writes Sculta scripts, Sculta builds them
  const models3d = new Models3d({
    store,
    sync,
    ai,
    jobs,
    dataDir: config.dataDir,
    yourAi,
    // "Made by: Claude": Claude Code on your plan, as the terminal's user – one answer, no tools, the prompt on stdin
    claudeCode: async (prompt) => {
      if (!terminal.user) throw new Error('Claude needs the terminal set up on the server (Settings › Sync › Terminal).')
      const r = await userSsh.exec(
        `cd && command -v claude >/dev/null || { echo 'Claude Code isn’t installed for the terminal’s user.' >&2; exit 127; }; claude -p --max-turns 1 --tools '' --output-format text`,
        { input: prompt, timeoutMs: 5 * 60_000 },
      )
      if (r.code !== 0 || !r.stdout.trim()) throw new Error(`Claude Code: ${(r.stderr || r.stdout).trim().slice(0, 300) || 'no answer'}`)
      return r.stdout
    },
    // "based on this game manual, make a robot…": the notes read the way Ask reads them, for what the model must be
    brief: async (request, about, history) => {
      const r = await askNotes(
        store,
        sync,
        ai,
        `I'm about to design this as a 3D model: “${request}”. From these notes, write what the designer needs, as a plain list of facts (no introduction), in three parts:
1. THE OBJECT: its size limits (with units), weight or other limits, and the rules it must keep to.
2. WHAT IT WORKS WITH (not part of it – don't design these): the objects it must pick up, carry or score, with their sizes; the places it must reach, fit under or into, with their heights and sizes.
3. ITS PARTS: in 4–8 lines, the parts a good real one is built from (as teams or makers really build it) – each part's shape, size and where it sits on the object – and which job each part does.`,
        sync.meaning,
        {},
        { notes: about.notes, unlocked: about.unlocked, folders: about.search?.folders ?? [] },
        history,
        // no notes named: found from what was asked for ("…based on the game manual"), not from the instructions above
        about.search ? request : undefined,
      )
      return { text: r.answer, agent: r.agent }
    },
  })
  models3d.register()
  // a to-do for your AI that asks for a 3D model: built in its note (from the notes it names, found by search)
  if (yourAi) yourAi.makeModel = (noteId, request, fromNotes) =>
    models3d.add(noteId, { request, about: fromNotes ? { notes: [], unlocked: [], search: { folders: [] } } : { notes: [noteId], unlocked: [] } })
  // a shell on the server in the app: off unless the server's configuration switches it on (terminal.ts)
  const terminal = new Terminal(
    config,
    (c) => (c?.kind === 'device' ? (devices.list().find((d) => d.id === c.id)?.name ?? 'a device') : 'the main key'),
    (device) => notifier.alert({ title: 'Terminal opened', message: `A terminal on your Reconnotes server was opened from ${device}.`, link: null, failed: false }),
  )
  /** the address people reach this server at (for links in the calendar feed) */
  const origin = (req: http.IncomingMessage) => `${(req.headers['x-forwarded-proto'] as string | undefined) ?? 'http'}://${req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost'}`
  const routes: [string, RegExp, Handler][] = []
  const route = (method: string, pattern: string, handler: Handler) =>
    routes.push([method, new RegExp(`^${pattern}$`), handler])

  route('GET', '/api/health', (_req, res) =>
    json(res, 200, {
      ok: true,
      version: VERSION,
      ai: { handwriting: ai.canHandwriting, images: ai.canImages, pdf: ai.canPdf, compile: ai.canCompile, audio: ai.canAudio },
      // to-dos can be handed to the AI on this server
      yourAi: Boolean(yourAi?.available),
      autoHandwriting: ai.autoHandwriting,
      transcription: ai.canAudio,
    }),
  )

  // which version this server runs, and how far behind GitHub it is
  route('GET', '/api/server/update', async (_req, res, _p, url) => json(res, 200, await updates.status(url.searchParams.has('refresh'))))
  route('GET', '/api/terminal', (req, res) => json(res, 200, terminal.status(req)))
  // a ticket for one terminal session: with the password, or the workspace's unlock (then it may be a project's tab)
  route('POST', '/api/terminal/open', async (req, res) => {
    const b = (await readJson(req)) as { password?: string; unlock?: string; project?: string; session?: string }
    const unlock = String(req.headers['x-terminal-unlock'] ?? b.unlock ?? '')
    const tab = b.project ? projects.terminalCommand(String(b.project), b.session) : null
    json(res, 200, { ticket: terminal.open(req, callers.get(req), unlock ? { unlock } : { password: String(b.password ?? '') }, tab?.command ?? null, tab?.name ?? null), session: tab?.name ?? null })
  })
  route('POST', '/api/terminal/unlock', async (req, res) => {
    const b = await readJson<{ password?: string; remember?: boolean }>(req)
    json(res, 200, terminal.unlock(req, callers.get(req), String(b.password ?? ''), b.remember === true))
  })
  route('POST', '/api/terminal/forget', async (req, res) => {
    const b = await readJson<{ id?: string }>(req)
    terminal.forget(String(b.id ?? ''))
    json(res, 200, { ok: true })
  })
  route('POST', '/api/terminal/lock', (req, res) => {
    terminal.lock(String(req.headers['x-terminal-unlock'] ?? ''))
    json(res, 200, { ok: true })
  })

  // what the workspace needs and what's there (a checklist in the app); no unlock needed, it only says what's installed
  route('GET', '/api/workspace/check', async (req, res) => json(res, 200, await checkWorkspace(terminal.status(req), userSsh)))
  // --- the workspace: projects, their files, git and terminal tabs (projects.ts), all behind the terminal's unlock
  const unlocked = (req: http.IncomingMessage) => {
    if (!terminal.user) throw new HttpError(409, 'The terminal isn’t set up on the server: the workspace works through it (Settings › Sync › Terminal).')
    if (!terminal.checkUnlock(req, String(req.headers['x-terminal-unlock'] ?? ''), callers.get(req))) throw new HttpError(423, 'Locked: enter the terminal’s password.')
  }
  const path_ = (url: URL) => url.searchParams.get('path') ?? ''
  route('GET', '/api/projects', async (req, res) => {
    unlocked(req)
    await projects.fileOldFolders()
    json(res, 200, { projects: projects.list(), user: terminal.user, tmux: await projects.hasTmux(), engines: engines().map((e) => ({ id: e.id, name: e.name, model: e.model, command: `${engineEnv(e)}claude --model ${sh(e.model)}` })), ...(await projects.suggestions()) })
  })
  route('POST', '/api/projects', async (req, res) => {
    unlocked(req)
    const b = await readJson<{ name?: string; dir?: string; clone?: string; folderId?: string | null }>(req)
    json(res, 201, await projects.create(b))
  })
  route('PATCH', `/api/projects/${ID}`, async (req, res, [id]) => {
    unlocked(req)
    json(res, 200, { project: projects.update(id, await readJson(req)) })
  })
  route('DELETE', `/api/projects/${ID}`, (req, res, [id]) => {
    unlocked(req)
    projects.remove(id)
    automations.removeProject(id)
    json(res, 200, { ok: true })
  })
  route('POST', `/api/projects/${ID}/claude`, async (req, res, [id]) => {
    unlocked(req)
    json(res, 200, { messages: await projects.connectClaude(id) })
  })
  route('GET', `/api/projects/${ID}/files`, async (req, res, [id], url) => {
    unlocked(req)
    json(res, 200, { entries: await projects.files(id, path_(url)) })
  })
  route('GET', `/api/projects/${ID}/all-files`, async (req, res, [id]) => {
    unlocked(req)
    json(res, 200, { paths: await projects.allFiles(id) })
  })
  route('GET', `/api/projects/${ID}/file`, async (req, res, [id], url) => {
    unlocked(req)
    json(res, 200, await projects.read(id, path_(url)))
  })
  route('PUT', `/api/projects/${ID}/file`, async (req, res, [id], url) => {
    unlocked(req)
    const b = await readJson<{ content?: string; mtime?: number | null }>(req)
    if (typeof b.content !== 'string') throw new HttpError(400, 'Send the file’s content.')
    json(res, 200, await projects.write(id, path_(url), b.content, typeof b.mtime === 'number' ? b.mtime : null))
  })
  route('GET', `/api/projects/${ID}/git`, async (req, res, [id]) => {
    unlocked(req)
    json(res, 200, await projects.git(id))
  })
  route('POST', `/api/projects/${ID}/pull`, async (req, res, [id]) => {
    unlocked(req)
    json(res, 200, { said: await projects.pull(id) })
  })
  route('POST', `/api/projects/${ID}/commit`, async (req, res, [id]) => {
    unlocked(req)
    const b = await readJson<{ message?: string }>(req)
    json(res, 200, { said: await projects.commit(id, String(b.message ?? '').slice(0, 10_000)) })
  })
  route('POST', `/api/projects/${ID}/identity`, async (req, res, [id]) => {
    unlocked(req)
    projects.get(id)
    const b = await readJson<{ name?: string; email?: string }>(req)
    json(res, 200, { said: await projects.setIdentity(String(b.name ?? '').slice(0, 200), String(b.email ?? '').slice(0, 200)) })
  })
  // Connect GitHub in the app: a one-time code to enter at github.com/login/device, then gh is signed in as the terminal's user (githubLogin.ts)
  route('GET', '/api/github/login', async (req, res) => {
    unlocked(req)
    json(res, 200, githubLogin.status())
  })
  route('POST', '/api/github/login', async (req, res) => {
    unlocked(req)
    try {
      json(res, 200, await githubLogin.start())
    } catch (e) {
      throw new HttpError(502, (e as Error).message)
    }
  })
  route('DELETE', '/api/github/login', async (req, res) => {
    unlocked(req)
    githubLogin.cancel()
    json(res, 200, githubLogin.status())
  })
  route('POST', `/api/projects/${ID}/push`, async (req, res, [id]) => {
    unlocked(req)
    const b = await readJson<{ noreply?: boolean }>(req).catch(() => ({}) as { noreply?: boolean })
    json(res, 200, { said: await projects.push(id, { noreply: b.noreply === true }) })
  })
  route('POST', `/api/projects/${ID}/branch`, async (req, res, [id]) => {
    unlocked(req)
    const b = await readJson<{ name?: string; create?: boolean }>(req)
    json(res, 200, { said: await projects.switchBranch(id, String(b.name ?? '').slice(0, 200), b.create === true) })
  })
  route('GET', `/api/projects/${ID}/diff`, async (req, res, [id], url) => {
    unlocked(req)
    json(res, 200, { diff: await projects.diff(id, path_(url)) })
  })
  // 3D models: made and changed by a job (the model in the note shows how it goes)
  // add-ons the server uses (Settings › Add-ons): their versions, updating (tried first; the one before kept), rolling back, automatic updates
  route('GET', '/api/addons', async (req, res, _p, url) => {
    json(res, 200, { sculta: await models3d.sculta.status(url.searchParams.has('refresh')), claude: await claudeCodeStatus() })
  })
  route('POST', '/api/addons/sculta', async (req, res) => {
    const b = await readJson<{ action?: string; auto?: boolean; version?: string }>(req)
    if (b.action === 'auto') models3d.sculta.setAuto(b.auto === true)
    // only ever the newest (tried first): no going to an older, maybe vulnerable, version on request – roll back for that
    else if (b.action === 'update') await models3d.sculta.install('latest').catch((e: Error) => {
      throw new HttpError(502, e.message)
    })
    else if (b.action === 'rollback') {
      try {
        models3d.sculta.rollBack()
      } catch (e) {
        throw new HttpError(409, (e as Error).message)
      }
    } else throw new HttpError(400, 'update, rollback or auto')
    json(res, 200, await models3d.sculta.status())
  })
  // Claude Code for the terminal's user: its version, and updating it (it runs as that user, so it needs the unlock)
  const claudeCodeStatus = async () => {
    if (!terminal.user) return null
    const r = await userSsh.exec('command -v claude >/dev/null || exit 42; claude --version 2>/dev/null | head -n 1', { timeoutMs: 20_000 }).catch(() => null)
    return { installed: r?.code === 0 ? r.stdout.trim() || 'installed' : null }
  }
  route('POST', '/api/addons/claude', async (req, res) => {
    unlocked(req)
    const r = await userSsh.exec('command -v claude >/dev/null || exit 42; claude update 2>&1 | tail -n 5', { timeoutMs: 5 * 60_000 })
    if (r.code === 42) throw new HttpError(409, 'Claude Code isn’t installed for the terminal’s user: curl -fsSL https://claude.ai/install.sh | bash')
    json(res, r.code === 0 ? 200 : 502, { output: (r.stdout + r.stderr).trim(), claude: await claudeCodeStatus() })
  })
  // a new model, described: at the end of a note, or in a new note of its own (in a folder, or none) – "Make it in 3D" in Ask
  // who can make a model ("Made by"): your AI agents that write text, and Claude on your plan when the terminal is set up
  route('GET', '/api/models3d/makers', async (_req, res) => {
    json(res, 200, {
      makers: [
        ...ai.agents.writers().map((a) => ({ id: a.id, name: a.name, model: a.model })),
        ...(terminal.user ? [{ id: CLAUDE_CODE, name: 'Claude', model: 'your Claude plan' }] : []),
      ],
    })
  })
  const makerOf = (v: unknown): string => {
    const m = typeof v === 'string' ? v : ''
    if (m && m !== CLAUDE_CODE && !/^[a-z0-9]{8,64}$/.test(m)) throw new HttpError(400, 'Say who makes it.')
    return m
  }
  /** The note a model goes in: the one named (not read only), or a new one in the folder named (or none). */
  const noteForModel = async (b: { noteId?: string; folderId?: string | null }, title: string): Promise<string> => {
    const rules = folderRules(listFolders(sync.getDoc(WORKSPACE_DOC)!))
    let noteId = String(b.noteId ?? '')
    if (noteId) {
      if (!/^[a-z0-9]{8,64}$/.test(noteId)) throw new HttpError(400, 'Say which note.')
      const meta = sync.noteMeta().get(noteId)
      if (!meta) throw new HttpError(404, 'No such note.')
      if (noteReadOnly(meta, rules).readOnly) throw new HttpError(409, 'This note is read only.')
      return noteId
    }
    const folderId = typeof b.folderId === 'string' && b.folderId ? b.folderId : null
    if (folderId && !rules.has(folderId)) throw new HttpError(404, 'No such folder.')
    if (folderId && rules.get(folderId)?.readOnlyBy) throw new HttpError(409, 'That folder is read only.')
    await sync.change(WORKSPACE_DOC, (ws) => void (noteId = createNote(ws, { title, folderId })))
    await sync.change(noteDocName(noteId), (doc) => void getContent(doc).insert(0, markdownToNodes(`# ${title}`, { attach: () => null, noteFor: () => null })))
    return noteId
  }
  const idList = (v: unknown, max: number): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^[a-z0-9]{8,64}$/.test(x)).slice(0, max) : [])
  route('POST', '/api/models3d/add', async (req, res) => {
    const b = await readJson<{ noteId?: string; folderId?: string | null; request?: string; title?: string; maker?: string; refs?: string[]; about?: unknown; chat?: { question?: string; thread?: string; history?: unknown; notes?: unknown; folders?: unknown; unlocked?: unknown } }>(req)
    const maker = makerOf(b.maker)
    const request = String(b.request ?? '').trim().slice(0, 4000)
    if (!request) throw new HttpError(400, 'Say what to make.')
    // asked in a chat: made and shown there, to add to a note if you want it
    if (b.chat && typeof b.chat === 'object') {
      const c = b.chat
      const thread = typeof c.thread === 'string' && /^[a-z0-9_-]{8,64}$/i.test(c.thread) ? c.thread : undefined
      const scope = { notes: idList(c.notes, 8), folders: idList(c.folders, 50), unlocked: idList(c.unlocked, 50) }
      const jobId = models3d.makeInChat({ request, question: String(c.question ?? request).slice(0, 4000), scope, thread, history: thread ? c.history : undefined, maker, about: aboutOf(b.about) }, { device: deviceName(req) })
      return json(res, 202, { jobId })
    }
    const noteId = await noteForModel(b, (String(b.title ?? '').trim() || `3D model: ${request.replace(/\s+/g, ' ')}`).slice(0, 80))
    const r = await models3d.add(noteId, { request, title: String(b.title ?? '').slice(0, 80), maker, refs: b.refs, about: aboutOf(b.about) }, { device: deviceName(req) })
    await refreshMeta({ sync }, noteId, true)
    json(res, 202, { ...r, noteId })
  })
  // a model made in a chat, added to a note (or a new note) as it is
  route('POST', '/api/models3d/place', async (req, res) => {
    const b = await readJson<{ chat?: string; job?: string; noteId?: string; folderId?: string | null }>(req)
    const chat = String(b.chat ?? '')
    const job = String(b.job ?? '')
    const m = /^[a-z0-9_-]{8,64}$/i.test(chat) && /^[a-z0-9_-]{8,64}$/i.test(job) ? chatModel(store, chat, job) : null
    if (!m) throw new HttpError(404, 'That 3D model isn’t in the chat any more.')
    const noteId = await noteForModel(b, `3D model: ${m.title}`.slice(0, 80))
    const modelId = await models3d.place(noteId, m)
    markModelPlaced(store, chat, job, noteId)
    await refreshMeta({ sync }, noteId, true)
    json(res, 200, { noteId, modelId })
  })
  route('POST', '/api/models3d/change', async (req, res) => {
    const b = await readJson<{ noteId?: string; modelId?: string; request?: string; script?: string; title?: string; maker?: string; refs?: string[] }>(req)
    const maker = makerOf(b.maker)
    const noteId = String(b.noteId ?? '')
    const modelId = String(b.modelId ?? '')
    if (!/^[a-z0-9]{8,64}$/.test(noteId) || !/^[a-z0-9]{8,64}$/.test(modelId)) throw new HttpError(400, 'Say which note and model.')
    if (!String(b.request ?? '').trim() && typeof b.script !== 'string') throw new HttpError(400, 'Say what to make or change, or send a script.')
    // a read-only note (or one in a read-only folder) isn't changed
    const meta = sync.noteMeta().get(noteId)
    if (!meta) throw new HttpError(404, 'No such note.')
    if (noteReadOnly(meta, folderRules(listFolders(sync.getDoc(WORKSPACE_DOC)!))).readOnly) throw new HttpError(409, 'This note is read only.')
    json(res, 202, { jobId: models3d.change(noteId, modelId, { request: b.request, script: b.script, title: b.title, maker, refs: b.refs }, { device: deviceName(req) }) })
  })
  route('POST', '/api/models3d/export', async (req, res) => {
    const b = await readJson<{ script?: string; format?: string; name?: string }>(req)
    const format = String(b.format ?? '') as Format
    if (!(format in FORMATS) || format === 'png') throw new HttpError(400, 'Choose glb, stl, 3mf, obj or step.')
    const data = await models3d.export(String(b.script ?? ''), format).catch((e: Error) => {
      throw new HttpError(422, e.message)
    })
    const name = `${String(b.name ?? 'model').replace(/[^\w -]+/g, '').trim() || 'model'}.${format}`
    res.writeHead(200, { 'Content-Type': FORMATS[format], 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': data.length })
    res.end(data)
  })

  // automations: Claude run by itself for a project (automations.ts). Seeing them, switching one off and deleting one need no unlock; the rest does.
  route('GET', '/api/automations', (_req, res) =>
    json(res, 200, {
      automations: automations.list(),
      runs: automations.runs(),
      limits: automations.limits(),
      projects: projects.list().map((p) => ({ id: p.id, name: p.name })),
      engines: engines().map(({ id, name, model }) => ({ id, name, model })),
      defaultPrompt: DEFAULT_PROMPT,
    }),
  )
  route('POST', '/api/automations', async (req, res) => {
    unlocked(req)
    json(res, 201, { automation: automations.create(await readJson(req)) })
  })
  route('PATCH', `/api/automations/${ID}`, async (req, res, [id]) => {
    const b = await readJson<Record<string, unknown>>(req)
    if (!(Object.keys(b).length === 1 && b.enabled === false)) unlocked(req)
    json(res, 200, { automation: automations.update(id, b) })
  })
  route('DELETE', `/api/automations/${ID}`, (_req, res, [id]) => {
    automations.remove(id)
    json(res, 200, { ok: true })
  })
  // a to-do just marked Ready for AI: look now instead of at the next minute. No unlock: it starts only what would start by itself a moment later.
  route('POST', '/api/automations/check', async (_req, res) => {
    const started = await automations.tick()
    json(res, 200, { started, running: automations.busyOnReady() })
  })
  // how much of the Claude plan is used, now (a tiny Haiku call: Claude Code says only along with an answer)
  route('POST', '/api/automations/limits', async (req, res) => {
    unlocked(req)
    json(res, 200, { limits: await automations.checkLimits() })
  })
  route('POST', `/api/automations/${ID}/run`, async (req, res, [id]) => {
    unlocked(req)
    automations.get(id)
    void automations.run(id).catch(() => {})
    json(res, 202, { ok: true })
  })
  route('GET', `/api/projects/${ID}/sessions`, async (req, res, [id]) => {
    unlocked(req)
    json(res, 200, { sessions: await projects.sessions(id) })
  })
  route('DELETE', `/api/projects/${ID}/sessions/([a-z0-9-]{1,80})`, async (req, res, [id, name]) => {
    unlocked(req)
    await projects.killSession(id, name)
    json(res, 200, { ok: true })
  })
  route('GET', '/api/auth/check', (req, res) => json(res, 200, { ok: true, caller: callers.get(req) }))

  // --- Devices (a key per device, switched off on its own when lost) ------
  route('GET', '/api/devices', (req, res) => json(res, 200, { devices: devices.list(), caller: callers.get(req) }))
  route('POST', '/api/devices', async (req, res) => {
    const { name } = await readJson<{ name?: string }>(req)
    json(res, 201, devices.add(String(name ?? '')))
  })
  route('PUT', '/api/devices/([a-f0-9]{8,32})', async (req, res, [id]) => {
    const { name } = await readJson<{ name?: string }>(req)
    if (!devices.rename(id, String(name ?? ''))) throw new HttpError(404, 'device not found')
    json(res, 200, { devices: devices.list() })
  })
  route('POST', '/api/devices/([a-f0-9]{8,32})/revoke', (_req, res, [id]) => {
    if (!devices.revoke(id)) throw new HttpError(404, 'device not found')
    sync.disconnectDevice(id)
    json(res, 200, { devices: devices.list() })
  })
  route('DELETE', '/api/devices/([a-f0-9]{8,32})', (_req, res, [id]) => {
    if (!devices.remove(id)) throw new HttpError(409, 'Switch the device off first')
    json(res, 200, { devices: devices.list() })
  })

  // --- Keys for AI apps (MCP, see mcp.ts) --------------------------------
  const agentKeysPayload = () => {
    const ws = sync.getDoc(WORKSPACE_DOC)
    const folders = ws ? listFolders(ws).filter((f) => !f.trashedAt) : []
    return { keys: agentKeys.list(), folders: folders.map((f) => ({ id: f.id, name: f.name, parentId: f.parentId, locked: Boolean(f.lock) })) }
  }
  const accessIn = (b: Record<string, unknown>) => ({
    all: b.all === undefined ? undefined : b.all === true,
    folders: Array.isArray(b.folders) ? b.folders.map(String) : undefined,
    ...Object.fromEntries(KEY_PERMISSIONS.map((p) => [p, b[p] === undefined ? undefined : b[p] === true])),
  })
  /** what AI apps may do with your AI: the settings, and which of your agents they'd run on */
  const yourAiInfo = async () =>
    yourAi ? { available: yourAi.available, settings: yourAi.appsSettings(), agents: await yourAi.agentsForApps() } : { available: false, settings: null, agents: [] }
  route('GET', '/api/agent-keys', async (_req, res) => json(res, 200, { ...agentKeysPayload(), yourAi: await yourAiInfo() }))
  route('PUT', '/api/ai-apps/settings', async (req, res) => {
    if (!yourAi) throw new HttpError(404, 'not available')
    const b = await readJson<{ ownOnly?: boolean; perHour?: number }>(req)
    yourAi.setAppsSettings({ ownOnly: b.ownOnly, perHour: b.perHour })
    json(res, 200, await yourAiInfo())
  })
  route('POST', '/api/agent-keys', async (req, res) => {
    const b = await readJson<Record<string, unknown>>(req)
    const a = accessIn(b)
    if (!a.all && !a.folders?.length) throw new HttpError(400, 'Choose the folders it may see, or all notes')
    const made = agentKeys.add(String(b.name ?? ''), a)
    json(res, 201, { ...agentKeysPayload(), key: made.key, token: made.token })
  })
  route('PUT', '/api/agent-keys/([a-f0-9]{8,32})', async (req, res, [id]) => {
    const b = await readJson<Record<string, unknown>>(req)
    if (!agentKeys.update(id, { name: b.name === undefined ? undefined : String(b.name), ...accessIn(b) })) throw new HttpError(404, 'key not found')
    json(res, 200, agentKeysPayload())
  })
  route('POST', '/api/agent-keys/([a-f0-9]{8,32})/revoke', (_req, res, [id]) => {
    if (!agentKeys.revoke(id)) throw new HttpError(404, 'key not found')
    json(res, 200, agentKeysPayload())
  })
  route('DELETE', '/api/agent-keys/([a-f0-9]{8,32})', (_req, res, [id]) => {
    if (!agentKeys.remove(id)) throw new HttpError(409, 'Switch the key off first')
    json(res, 200, agentKeysPayload())
  })

  // --- Attachments (images, audio, files) ---------------------------------
  route('HEAD', `/api/attachments/${ID}`, (_req, res, [id]) => {
    res.writeHead(store.hasBlob(id) ? 200 : 404)
    res.end()
  })

  route('PUT', `/api/attachments/${ID}`, async (req, res, [id]) => {
    if (store.hasBlob(id)) {
      // Attachments are immutable; a retry after a dropped connection is fine.
      req.resume()
      return json(res, 200, { id, existed: true })
    }
    const data = await readBody(req, config.maxUploadBytes)
    const mime = (req.headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim()
    const name = decodeURIComponent((req.headers['x-file-name'] as string | undefined) ?? '')
    store.putAttachment(
      { id, mime, name, size: data.length, created_at: Date.now() },
      data,
      initialTextStatus(config, ai, mime, name),
    )
    queueAttachment(config, store, ai, sync, id)
    json(res, 201, { id })
  })

  route('GET', `/api/attachments/${ID}`, (req, res, [id]) => {
    const att = store.getAttachment(id)
    if (!att || !store.hasBlob(id)) throw new HttpError(404, 'not found')
    res.writeHead(200, {
      'Content-Type': att.mime,
      'Content-Length': att.size,
      'Cache-Control': 'private, max-age=31536000, immutable',
      // an uploaded HTML/SVG file must never run as a page on this address
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      'X-Content-Type-Options': 'nosniff',
    })
    fs.createReadStream(store.blobPath(id)).pipe(res)
  })

  route('GET', `/api/attachments/${ID}/text`, (_req, res, [id]) => {
    const att = store.getAttachment(id)
    if (!att) throw new HttpError(404, 'not found')
    json(res, 200, { status: att.text_status, text: att.text })
  })

  // --- Search ---------------------------------------------------------------
  route('GET', '/api/search', async (_req, res, _p, url) => {
    const q = url.searchParams.get('q') ?? ''
    const meta = sync.noteMeta()
    // not locked folders (unless unlocked on the asking device), not folders left out of search
    const allowed = noteFilter(sync, scopeFromQuery(url.searchParams))
    // has:handwriting / picture / recording / file / checklist / link / table
    const has = (url.searchParams.get('has') ?? '').split(',').filter((k) => HAS_KINDS.has(k)) as (keyof typeof HAS_LABELS)[]
    const pieces = new Map<string, ReturnType<typeof notePieces> | null>()
    const piecesOf = (id: string) => {
      if (!pieces.has(id)) {
        const doc = sync.getDoc(noteDocName(id))
        pieces.set(id, doc ? notePieces(doc, store) : null)
      }
      return pieces.get(id)!
    }
    const hasAll = (id: string) => !has.length || has.every((k) => piecesOf(id)?.has.has(k))
    type Hit = { noteId: string; title: string; snippet: string; rank: number; meaning?: boolean; where?: { kind: string; line: string } }
    let hits: Hit[]
    if (!q.trim() && has.length) {
      // only has: – every note that has it, newest first
      hits = [...meta.values()]
        .filter((m) => !m.trashedAt && !m.template && allowed(m.id) && hasAll(m.id))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 100)
        .map((m) => ({ noteId: m.id, title: m.title, snippet: m.snippet, rank: 0 }))
    } else {
      const words: Hit[] = store
        .search(q, 500)
        .filter((h) => meta.has(h.noteId) && allowed(h.noteId) && hasAll(h.noteId))
        .slice(0, 50)
      // notes about the same thing in other words (when an embedding model is set up)
      const seen = new Set(words.map((h) => h.noteId))
      const related = sync.meaning?.available && q.trim().length >= 3 ? await sync.meaning.search(q, 200) : []
      hits = [
        ...words,
        ...related
          .filter((h) => meta.has(h.noteId) && !seen.has(h.noteId) && allowed(h.noteId) && hasAll(h.noteId))
          .slice(0, 12)
          .map((h) => ({ noteId: h.noteId, title: meta.get(h.noteId)!.title, snippet: h.passage.replace(/\s+/g, ' ').slice(0, 180), rank: -h.score, meaning: true })),
      ]
      // a rule number on its own ("G301"): the note that defines it first, showing the rule
      const rule = /^\s*[a-z]{1,3}[- ]?\d{2,4}\s*$/i.test(q) ? ruleIds(q)[0] : undefined
      if (rule) {
        const defines = new Map<string, string>()
        for (const h of hits) {
          const doc = sync.getDoc(noteDocName(h.noteId))
          const line = doc
            ? noteToMarkdown(doc)
                .split('\n')
                .find((l) => definesRule(l, rule))
            : undefined
          if (line) defines.set(h.noteId, line.replace(/^[\s#>*-]+/, '').replace(/\*\*/g, '').trim().slice(0, 200))
        }
        hits.sort((a, b) => Number(defines.has(b.noteId)) - Number(defines.has(a.noteId)))
        for (const h of hits) if (defines.has(h.noteId)) h.where = { kind: 'text', line: defines.get(h.noteId)! }
      }
      // where each matched: typed text, handwriting, a picture, a recording, a file
      const terms = q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []
      for (const h of hits.slice(0, 50)) {
        if (h.meaning || h.where) continue
        const p = piecesOf(h.noteId)
        const w = p && whereMatched(p.pieces, terms)
        if (w) h.where = w
      }
    }
    json(res, 200, { hits: hits.map((h) => ({ ...h, trashed: Boolean(meta.get(h.noteId)!.trashedAt) })) })
  })

  // --- AI -----------------------------------------------------------------
  route('POST', '/api/ai/handwriting', async (req, res) => {
    const { noteId, drawingId } = await readJson<{ noteId: string; drawingId: string }>(req)
    if (!/^[a-z0-9]{8,64}$/.test(noteId ?? '') || !/^[a-z0-9]{8,64}$/.test(drawingId ?? ''))
      throw new HttpError(400, 'noteId and drawingId required')
    const title = sync.noteMeta().get(noteId)?.title || 'Untitled'
    const { text, agent } = await jobs.run(
      { kind: 'convert-drawing', title, noteId, input: { noteId, drawingId }, device: deviceName(req) },
      () => sync.recogniseDrawing(noteId, drawingId, { requireText: true }),
      (r) => ({ result: { text: r.text.slice(0, 1500) }, agent: r.agent }),
    )
    json(res, 200, { text, agent })
  })

  /**
   * Convert a picture (photo of notes, screenshot, whiteboard…) to text. The
   * app sends the image itself, already downscaled, so this works even before
   * the attachment has finished uploading.
   */
  route('POST', '/api/ai/image-to-text', async (req, res) => {
    const mime = (req.headers['content-type'] ?? '').split(';')[0].trim()
    if (!isAiImage(mime)) throw new HttpError(415, 'Send a PNG, JPEG, GIF or WebP image')
    const data = await readBody(req, 25 * 1024 * 1024)
    const { text, agent } = await jobs.run(
      { kind: 'convert-picture', title: 'Picture', device: deviceName(req) },
      () => ai.transcribePhoto(data, mime),
      (r) => ({ result: { text: r.text.slice(0, 1500) }, agent: r.agent }),
    )
    json(res, 200, { text, agent })
  })

  // conversations kept from Ask (about a note: ?noteId=; a folder: ?folderId=)
  route('GET', '/api/ask/history', (_req, res, _p, url) => {
    const noteId = url.searchParams.get('noteId')
    const folderId = url.searchParams.get('folderId')
    const scope = noteId ? scopeKey({ notes: [noteId] }) : folderId ? scopeKey({ folders: [folderId] }) : ''
    const conversations = listConversations(store, scope)
    // answers kept before citations had their own links: worked out now, from the notes as they are
    for (const c of conversations)
      for (const t of c.turns) {
        if (t.cites) continue
        const texts = new Map<number, string>()
        for (const s of t.sources) {
          const doc = sync.getDoc(noteDocName(s.noteId))
          if (doc) texts.set(s.n, noteToMarkdown(doc))
        }
        t.cites = citeFinds(t.answer, texts)
        for (const s of t.sources) {
          const first = t.cites.find((x) => x.n === s.n && x.find)
          if (first) s.find = first.find
        }
      }
    json(res, 200, { conversations })
  })
  // every chat in brief, for the chats browser
  route('GET', '/api/ask/chats', (_req, res) => json(res, 200, { chats: listAllChats(store) }))
  // an "Edit" from the chat taken back – or put back again
  for (const [action, revert] of [['revert', true], ['reapply', false]] as const)
    route('POST', `/api/ask/edit/${ID}/${action}`, async (_req, res, [id]) => {
      const job = jobs.get(id)
      if (!job || job.kind !== 'ask' || job.input.mode !== 'edit') throw new HttpError(404, 'No such change')
      const why = await flipEditJob(job, revert)
      if (why) throw new HttpError(409, why)
      json(res, 200, { ok: true })
    })
  route('POST', `/api/ask/history/${ID}/seen`, (_req, res, [id]) => {
    markChatSeen(store, id)
    json(res, 200, { ok: true })
  })
  route('DELETE', `/api/ask/history/${ID}`, (_req, res, [id]) => {
    deleteConversation(store, id)
    json(res, 200, { ok: true })
  })
  // the notes "Ask about this note" also reads for a note (that it refers to)
  // a note's references – or, without a note, every note's (for the counts in the list)
  route('GET', '/api/ask/refs', (_req, res, _p, url) => {
    const noteId = url.searchParams.get('noteId')
    if (!noteId) return json(res, 200, { all: store.getSetting<Record<string, string[]>>('askRefs') ?? {} })
    json(res, 200, { refs: askRefs(store, noteId) })
  })
  // what a note refers to, found among your notes or missing (see references.ts)
  route('GET', '/api/ask/references', (_req, res, _p, url) => {
    json(res, 200, findReferences(store, sync, url.searchParams.get('noteId') ?? ''))
  })
  // set aside something found (a note, a document, a rule) – or bring it back
  route('PUT', '/api/ask/references/ignore', async (req, res) => {
    const { noteId, key, ignore } = await readJson<{ noteId?: string; key?: string; ignore?: boolean }>(req)
    if (typeof noteId !== 'string' || !noteId || typeof key !== 'string' || !/^(note|doc|rule):/.test(key)) throw new HttpError(400, 'noteId and key are required')
    setIgnoredRef(store, noteId, key.slice(0, 500), ignore !== false)
    json(res, 200, findReferences(store, sync, noteId))
  })
  route('PUT', '/api/ask/refs', async (req, res) => {
    const { noteId, refs } = await readJson<{ noteId?: string; refs?: unknown }>(req)
    if (typeof noteId !== 'string' || !noteId) throw new HttpError(400, 'noteId is required')
    setAskRefs(store, noteId, Array.isArray(refs) ? refs.map(String).filter((id) => /^[a-z0-9]{8,64}$/.test(id)) : [])
    json(res, 200, { refs: askRefs(store, noteId) })
  })

  /** "Ask your notes": an answer from your notes, with the notes it used. */
  route('POST', '/api/ai/ask', async (req, res) => {
    const { question } = await readJson<{ question: string }>(req)
    if (!String(question ?? '').trim()) throw new HttpError(400, 'Ask a question')
    const q = String(question).trim().slice(0, 1000)
    const result = await jobs.run(
      { kind: 'ask', title: q, input: { question: q }, device: deviceName(req) },
      () => askNotes(store, sync, ai, q, sync.meaning),
      (r) => ({ result: r as unknown as Record<string, unknown>, agent: r.agent }),
    )
    json(res, 200, result)
  })

  /**
   * One-tap note actions: summary / to-dos of a note (by id), or cleaned-up
   * wording of some text the app sends.
   */
  route('POST', '/api/ai/note-action', async (req, res) => {
    const { action, noteId, text } = await readJson<{ action: string; noteId?: string; text?: string }>(req)
    if (action !== 'summary' && action !== 'todos' && action !== 'clean') throw new HttpError(400, 'unknown action')
    let markdown = String(text ?? '')
    if (action !== 'clean') {
      const doc = /^[a-z0-9]{8,64}$/.test(noteId ?? '') ? sync.getDoc(noteDocName(noteId!)) : null
      if (!doc) throw new HttpError(404, 'note not found')
      markdown = noteToMarkdown(doc, { attachmentText: true })
    }
    if (!markdown.trim()) throw new HttpError(400, 'There is no text to work with.')
    const title = noteId ? sync.noteMeta().get(noteId)?.title || 'Untitled' : markdown.slice(0, 60)
    const result = await jobs.run(
      { kind: action, title, noteId: noteId ?? null, input: action === 'clean' ? { text: markdown } : { noteId }, device: deviceName(req) },
      () => ai.noteAction(action, markdown),
      (r) => ({ result: { text: r.text.slice(0, 1500) }, agent: r.agent }),
    )
    json(res, 200, result)
  })

  /**
   * Transcribe a recording or audio file that has been uploaded. Reuses the
   * transcript when the server already made one (for search).
   */
  route('POST', '/api/ai/audio-to-text', async (req, res) => {
    const { attachmentId } = await readJson<{ attachmentId: string }>(req)
    const att = /^[a-zA-Z0-9_-]{8,64}$/.test(attachmentId ?? '') ? store.getAttachment(attachmentId) : undefined
    if (!att || !store.hasBlob(att.id)) throw new HttpError(409, "This recording hasn't reached the server yet – try again once it has synced.")
    if (att.text_status === 'done' && att.text?.trim()) return json(res, 200, { text: att.text, agent: null })
    const data = fs.readFileSync(store.blobPath(att.id))
    const { text, agent } = await jobs.run(
      { kind: 'transcribe', title: att.name || 'Recording', device: deviceName(req) },
      () => ai.transcribeAudio(data, att.mime, att.name, attendeesFor(store, sync, att.id), groupOfAttachment(store, sync, att.id)),
      (r) => ({ result: { text: r.text.slice(0, 1500) }, agent: r.agent }),
    )
    store.setAttachmentText(att.id, text, 'done')
    sync.reindexNotesFor(att.id)
    json(res, 200, { text, agent })
  })

  /**
   * Run only the clean-up pass on text recognised elsewhere (e.g. by
   * Apple's on-device recognizer on an iPad). Returns the text unchanged
   * when no clean-up agent is set up.
   */
  route('POST', '/api/ai/tidy', async (req, res) => {
    const body = await readBody(req, 25 * 1024 * 1024)
    let input: { text?: string; image?: string; mime?: string }
    try {
      input = JSON.parse(body.toString('utf8'))
    } catch {
      throw new HttpError(400, 'invalid JSON')
    }
    const text = String(input.text ?? '')
    const image = input.image ? Buffer.from(input.image, 'base64') : null
    const mime = input.mime && isAiImage(input.mime) ? input.mime : 'image/png'
    const tidied = await jobs.run({ kind: 'tidy', title: text.slice(0, 60) || 'Text', device: deviceName(req) }, () => ai.tidy(text, image, mime), (t) => ({ result: { text: t.slice(0, 1500) } }))
    json(res, 200, { text: tidied, cleaned: tidied !== text })
  })

  /** The exact image sent to the AI for a drawing – handy when recognition goes wrong. */
  route('GET', '/api/ai/drawing-image', (_req, res, _p, url) => {
    const noteId = url.searchParams.get('noteId') ?? ''
    const drawingId = url.searchParams.get('drawingId') ?? ''
    const doc = /^[a-z0-9]{8,64}$/.test(noteId) ? sync.getDoc(noteDocName(noteId)) : null
    if (!doc || !/^[a-z0-9]{8,64}$/.test(drawingId)) throw new HttpError(404, 'drawing not found')
    const png = renderDrawingPng(getStrokes(doc, drawingId).toArray())
    if (!png) throw new HttpError(404, 'this drawing has no ink on the server')
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
    res.end(png)
  })

  route('POST', '/api/ai/compile', async (req, res) => {
    const { noteId } = await readJson<{ noteId: string }>(req)
    const doc = sync.getDoc(noteDocName(noteId))
    if (!doc) throw new HttpError(404, 'note not found')
    const out = await jobs.run(
      { kind: 'compile', title: extractNote(doc).title || 'Untitled', noteId, device: deviceName(req) },
      () => compileMarkdown(store, ai, doc),
      (r) => ({ result: { text: r.markdown.slice(0, 1500) } }),
    )
    json(res, 200, { markdown: out.markdown, title: out.title })
  })

  // --- Jobs: every AI request and background step ---------------------------
  const deviceName = (req: http.IncomingMessage): string | null => {
    const c = callers.get(req)
    return c?.kind === 'device' ? (devices.list().find((d) => d.id === c.id)?.name ?? 'Device') : null
  }
  const jobsPayload = () => ({ jobs: jobs.list(), paused: jobs.queuePaused, version: jobs.version, counts: jobs.counts(), kinds: JOB_KINDS, automations: automations.runningNow() })
  const jobOr404 = (id: string) => {
    const j = jobs.get(id)
    if (!j) throw new HttpError(404, 'job not found')
    return j
  }

  route('GET', '/api/jobs', (req, res) => {
    notifier.seen(deviceName(req))
    json(res, 200, jobsPayload())
  })

  /** Wait (up to 25 s) for any change to the jobs, then send the list. */
  route('GET', '/api/jobs/changes', async (req, res, _p, url) => {
    // this device is open and following its jobs: it notifies itself
    const away = url.searchParams.get('away') === '1'
    if (!away) notifier.seen(deviceName(req))
    await jobs.nextChange(Number(url.searchParams.get('since') ?? 0), 25_000)
    if (!away) notifier.seen(deviceName(req))
    json(res, 200, jobsPayload())
  })

  /** Ask for a job. A picture or image to work on can come along (base64). */
  route('POST', '/api/jobs', async (req, res) => {
    const body = await readBody(req, 30 * 1024 * 1024)
    let spec: { kind?: string; title?: string; noteId?: string; input?: Record<string, unknown>; prompt?: string; file?: string }
    try {
      spec = JSON.parse(body.toString('utf8'))
    } catch {
      throw new HttpError(400, 'invalid JSON')
    }
    const kind = String(spec.kind ?? '')
    if (!JOB_KINDS[kind] || kind === 'recognise' || kind === 'extract-text' || kind === 'overview') throw new HttpError(400, 'unknown job kind')
    const noteId = spec.noteId && /^[a-z0-9]{8,64}$/.test(spec.noteId) ? spec.noteId : null
    const title = String(spec.title ?? '').trim() || (noteId ? sync.noteMeta().get(noteId)?.title : '') || JOB_KINDS[kind]
    const job = jobs.submit({ kind, title, noteId, input: { ...(spec.input ?? {}), ...(noteId ? { noteId } : {}) }, prompt: spec.prompt ?? null, device: deviceName(req) })
    // the job starts on the next tick, so the file is in place first
    if (spec.file) fs.writeFileSync(jobs.filePath(job.id), Buffer.from(spec.file, 'base64'))
    json(res, 201, { job })
  })

  /** Work done on a device (e.g. Apple's recognizer), shown in the list too. */
  route('POST', '/api/jobs/record', async (req, res) => {
    const b = await readJson<{ id?: string; kind: string; title: string; noteId?: string; input?: Record<string, unknown>; result?: Record<string, unknown>; agent?: string; error?: string; startedAt?: number; finishedAt?: number }>(req)
    if (!JOB_KINDS[b.kind]) throw new HttpError(400, 'unknown job kind')
    const job = jobs.record({ ...b, title: String(b.title ?? JOB_KINDS[b.kind]), noteId: b.noteId ?? null, device: deviceName(req) })
    json(res, 201, { job })
  })

  route('GET', `/api/jobs/${ID}`, (_req, res, [id]) => json(res, 200, { job: jobOr404(id) }))

  /** Wait (up to 50 s) for a job to finish. */
  route('GET', `/api/jobs/${ID}/wait`, async (_req, res, [id]) => {
    jobOr404(id)
    const job = await Promise.race([jobs.wait(id), new Promise<null>((r) => setTimeout(() => r(null), 50_000))])
    json(res, 200, { job: job ?? jobs.get(id) })
  })

  route('POST', `/api/jobs/${ID}/cancel`, (_req, res, [id]) => json(res, 200, { job: jobs.cancel(jobOr404(id).id) }))
  route('POST', `/api/jobs/${ID}/pause`, (_req, res, [id]) => json(res, 200, { job: jobs.pause(jobOr404(id).id) }))
  route('POST', `/api/jobs/${ID}/resume`, (_req, res, [id]) => json(res, 200, { job: jobs.resume(jobOr404(id).id) }))
  route('POST', `/api/jobs/${ID}/run-next`, (_req, res, [id]) => json(res, 200, { job: jobs.runNext(jobOr404(id).id) }))
  route('POST', `/api/jobs/${ID}/redo`, async (req, res, [id]) => {
    const { prompt, fresh } = await readJson<{ prompt?: string; fresh?: boolean }>(req)
    jobOr404(id)
    try {
      // fresh: read the recording again too (a meeting), rather than its saved transcript
      json(res, 201, { job: jobs.redo(id, prompt?.trim() ? prompt.trim().slice(0, 2000) : null, deviceName(req), fresh ? { retranscribe: true } : {}) })
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
  })
  route('POST', `/api/jobs/${ID}/remove-result`, async (_req, res, [id]) => {
    const job = jobOr404(id)
    if (job.status !== 'done') throw new HttpError(400, 'This job has no result to remove.')
    await removeJobResult(sync, jobs, job)
    json(res, 200, { job: jobs.get(id) })
  })
  route('DELETE', `/api/jobs/${ID}`, (_req, res, [id]) => {
    jobs.remove(id)
    json(res, 200, { ok: true })
  })
  route('POST', '/api/jobs/clear-finished', (_req, res) => {
    jobs.clearFinished()
    json(res, 200, jobsPayload())
  })
  route('POST', '/api/jobs/away', (req, res) => {
    notifier.away(deviceName(req))
    json(res, 200, { ok: true })
  })

  /**
   * Load the handwriting model now (you opened a note with handwriting or
   * pictures), so "Convert to text" doesn't wait for it to load. Skipped while
   * a job is running (it would push that job's model out of the GPU).
   */
  const warmed = new Map<string, number>()
  /**
   * Read all handwriting and pictures again for search, with the current
   * agents (e.g. after switching models or improving how they read).
   */
  route('POST', '/api/ai/reread', (_req, res) => {
    let drawings = 0
    let pictures = 0
    if (ai.canHandwriting) {
      store.clearDrawingHashes()
      const meta = sync.noteMeta()
      for (const name of store.listDocuments('note:')) {
        const doc = sync.getDoc(name)
        const noteId = name.slice('note:'.length)
        if (!doc || meta.get(noteId)?.trashedAt) continue
        for (const drawingId of extractNote(doc).drawings) {
          jobs.submit({ kind: 'recognise', title: meta.get(noteId)?.title || 'Untitled', noteId, input: { noteId, drawingId }, origin: 'auto', dedupeKey: `recognise:${noteId}/${drawingId}` })
          drawings++
        }
      }
    }
    if (ai.canImages) {
      for (const att of store.attachmentsWithStatus(['done', 'error', 'skipped'])) {
        if (!isAiImage(att.mime)) continue
        // keep the old text searchable until the new reading arrives
        store.setAttachmentText(att.id, att.text, 'pending')
        queueAttachment(config, store, ai, sync, att.id)
        pictures++
      }
    }
    sync.embedMissing()
    json(res, 202, { drawings, pictures })
  })

  // --- your words: names and terms the AI should spell right -----------------
  route('GET', '/api/ai/vocabulary', (_req, res) => json(res, 200, ai.vocabulary?.get() ?? { words: [], learned: [] }))
  route('PUT', '/api/ai/vocabulary', async (req, res) => {
    const { words } = await readJson<{ words: string[] }>(req)
    ai.vocabulary?.setWords(Array.isArray(words) ? words.map(String) : [])
    json(res, 200, ai.vocabulary?.get())
  })
  route('POST', '/api/ai/vocabulary/forget', async (req, res) => {
    const { from, to } = await readJson<{ from: string; to: string }>(req)
    ai.vocabulary?.forget(String(from), String(to))
    json(res, 200, ai.vocabulary?.get())
  })

  // --- the prompts you can change (and reset) --------------------------------
  route('GET', '/api/ai/prompts', (_req, res) => json(res, 200, { prompts: listPrompts() }))
  route('PUT', '/api/ai/prompts', async (req, res) => {
    const { key, value } = await readJson<{ key: string; value: string | null }>(req)
    if (!PROMPTS.some((p) => p.key === key)) throw new HttpError(404, 'no such prompt')
    setPrompt(key, typeof value === 'string' ? value : null)
    json(res, 200, { prompts: listPrompts() })
  })

  // --- a word speech-to-text misheard, fixed by you ---------------------------
  route('POST', '/api/ai/transcript-fix', async (req, res) => {
    const body = await readJson<{ attachmentId?: string; from?: string; to?: string; everywhere?: boolean }>(req)
    const from = String(body.from ?? '').trim()
    const to = String(body.to ?? '').trim()
    if (!body.attachmentId || !store.getAttachment(String(body.attachmentId))) throw new HttpError(404, 'recording not found')
    if (!from || !to || from.length > 60 || to.length > 60) throw new HttpError(400, 'say what it heard and what it should be (up to 60 characters each)')
    if (from === to) throw new HttpError(400, 'that’s the same')
    json(res, 200, fixTranscripts(store, sync, ai.vocabulary, { attachmentId: String(body.attachmentId), from, to, everywhere: body.everywhere !== false }))
  })

  // --- voices recognised across recordings ------------------------------------
  // per group (a note's top-level folder): ?note=<id> – just that note's group
  const groupOf = (att: string) => groupOfAttachment(store, sync, att)
  const groupName = (g: string) => {
    const ws = sync.getDoc(WORKSPACE_DOC)
    const f = g && ws ? getFolders(ws).get(g) : undefined
    return f ? readFolder(f).name : ''
  }
  const voicesList = (only?: string) => knownVoices(store, groupOf, only).map((v) => ({ ...v, groupName: groupName(v.group) }))
  route('GET', '/api/voices', (_req, res, _p, url) => {
    const note = url.searchParams.get('note')
    const ws = sync.getDoc(WORKSPACE_DOC)
    json(res, 200, { voices: voicesList(note && ws ? noteGroup(ws, note) : undefined) })
  })
  route('POST', '/api/voices/forget', async (req, res) => {
    const { name, group } = await readJson<{ name: string; group?: string }>(req)
    forgetVoice(store, String(name ?? ''), typeof group === 'string' ? group : undefined, groupOf)
    json(res, 200, { voices: voicesList() })
  })

  // --- is the AI working? ----------------------------------------------------
  route('GET', '/api/ai/health', async (_req, res, _p, url) => json(res, 200, await aiHealth(ai.agents, jobs, url.searchParams.get('fresh') === '1')))

  // --- test samples: your handwriting with the right text, to compare models --
  const benchSamples = () => {
    if (!samples) throw new HttpError(404, 'not available')
    return samples
  }
  route('GET', '/api/ai/samples', (_req, res) => json(res, 200, { samples: benchSamples().list() }))
  route('POST', '/api/ai/samples', async (req, res) => {
    const { jobId } = await readJson<{ jobId: string }>(req)
    try {
      json(res, 201, { sample: benchSamples().fromJob(jobOr404(String(jobId)), sync, jobs) })
    } catch (e) {
      if (e instanceof HttpError) throw e
      throw new HttpError(400, (e as Error).message)
    }
  })
  route('GET', `/api/ai/samples/${ID}/image`, (_req, res, [id]) => {
    const img = benchSamples().image(id)
    if (!img) throw new HttpError(404, 'sample not found')
    res.writeHead(200, { 'Content-Type': img.mime, 'Cache-Control': 'private, max-age=86400' })
    res.end(img.image)
  })
  route('PUT', `/api/ai/samples/${ID}`, async (req, res, [id]) => {
    const { truth } = await readJson<{ truth: string }>(req)
    if (!String(truth ?? '').trim()) throw new HttpError(400, 'The right text can’t be empty.')
    benchSamples().setTruth(id, String(truth))
    json(res, 200, { samples: benchSamples().list() })
  })
  route('DELETE', `/api/ai/samples/${ID}`, (_req, res, [id]) => {
    benchSamples().remove(id)
    json(res, 200, { samples: benchSamples().list() })
  })

  route('POST', '/api/ai/warm', async (_req, res) => {
    const agent = ai.agents.chain('handwriting')[0]
    const key = agent ? `${agent.baseUrl}|${agent.model}` : ''
    if (!agent || agent.kind !== 'ollama' || jobs.counts().running || Date.now() - (warmed.get(key) ?? 0) < 120_000) return json(res, 200, { warmed: false })
    warmed.set(key, Date.now())
    void warmOllama(agent)
    json(res, 202, { warmed: true })
  })

  // --- Notifications when jobs finish (ntfy / Home Assistant / webhook) -------
  route('GET', '/api/notify', (_req, res) => json(res, 200, notifier.view()))
  route('PUT', '/api/notify', async (req, res) => {
    notifier.save(await readJson(req))
    json(res, 200, notifier.view())
  })
  // --- push notifications to the iPhone / iPad app (through Apple, no other service) --
  const pushDevice = (req: http.IncomingMessage) => {
    const c = callers.get(req)
    return c?.kind === 'device' ? c.id : 'main'
  }
  const apns = () => {
    if (!notifier.apns) throw new HttpError(404, 'not available')
    return notifier.apns
  }
  route('GET', '/api/push', (req, res) => json(res, 200, apns().view(pushDevice(req))))
  route('PUT', '/api/push', async (req, res) => {
    try {
      apns().save(await readJson(req))
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
    json(res, 200, apns().view(pushDevice(req)))
  })
  /** The app on this device can receive pushes at this token. */
  route('POST', '/api/push/register', async (req, res) => {
    const { token, name } = await readJson<{ token: string; name?: string }>(req)
    try {
      apns().register(String(token ?? ''), pushDevice(req), deviceName(req) ?? (String(name ?? '').trim() || 'iPhone / iPad'))
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
    json(res, 200, apns().view(pushDevice(req)))
  })
  route('POST', '/api/push/unregister', async (req, res) => {
    const { token } = await readJson<{ token: string }>(req)
    apns().unregister(String(token ?? ''))
    json(res, 200, apns().view(pushDevice(req)))
  })
  /** A test notification to this device's app. */
  route('POST', '/api/push/test', async (req, res) => {
    const mine = apns().devices().filter((d) => d.deviceId === pushDevice(req))
    if (!mine.length) throw new HttpError(400, 'This device hasn’t registered for notifications yet – turn them on in the app first.')
    let sent = 0
    try {
      for (const d of mine) if (await apns().sendTo(d, { title: 'Reconnotes', body: 'Notifications work. You’ll get one when a job you started finishes.' })) sent++
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
    if (!sent) throw new HttpError(400, 'Apple didn’t accept the notification – see the server log.')
    json(res, 200, { sent })
  })

  route('POST', '/api/notify/test', async (_req, res) => {
    try {
      await notifier.send({ title: 'Reconnotes', message: 'Notifications work. You’ll get one when a job you started finishes.', link: 'reconnotes://open', failed: false })
    } catch (e) {
      throw new HttpError(400, `Couldn’t send the test notification: ${(e as Error).message}`)
    }
    json(res, 200, { ok: true })
  })

  route('POST', '/api/jobs/pause-all', async (req, res) => {
    const { paused } = await readJson<{ paused: boolean }>(req)
    jobs.setPaused(Boolean(paused))
    json(res, 200, jobsPayload())
  })

  // --- AI agent management ------------------------------------------------
  const agentsPayload = () => ({
    agents: ai.agents.view(),
    settings: ai.agents.settings(),
    tasks: AI_TASKS.map((id) => ({ id, label: TASK_LABELS[id] })),
  })

  route('GET', '/api/ai/agents', (_req, res) => json(res, 200, agentsPayload()))

  route('POST', '/api/ai/agents', async (req, res) => {
    const body = await readJson<Partial<AgentConfig>>(req)
    const { id: _ignored, ...input } = body
    const agent = ai.agents.save(input)
    retryAttachments(config, store, ai, sync)
    sync.embedMissing()
    json(res, 201, { agent: ai.agents.viewOf(agent.id), ...agentsPayload() })
  })

  route('PUT', `/api/ai/agents/${ID}`, async (req, res, [id]) => {
    if (!ai.agents.get(id)) throw new HttpError(404, 'agent not found')
    const body = await readJson<Partial<AgentConfig>>(req)
    ai.agents.save({ ...body, id })
    retryAttachments(config, store, ai, sync)
    sync.embedMissing()
    json(res, 200, { agent: ai.agents.viewOf(id), ...agentsPayload() })
  })

  route('DELETE', `/api/ai/agents/${ID}`, (_req, res, [id]) => {
    ai.agents.remove(id)
    json(res, 200, agentsPayload())
  })

  route('PUT', '/api/ai/settings', async (req, res) => {
    ai.agents.updateSettings(await readJson<Partial<AiSettings>>(req))
    retryAttachments(config, store, ai, sync)
    sync.embedMissing()
    json(res, 200, agentsPayload())
  })

  /**
   * Test an agent's connection, saved or not. For a saved agent, fields that
   * are left out (like the API key) come from the stored configuration.
   */
  route('POST', '/api/ai/probe', async (req, res) => {
    const body = await readJson<Partial<AgentConfig>>(req)
    const saved = body.id ? ai.agents.get(body.id) : undefined
    const merged = { ...(saved ?? {}), ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) }
    const agent = validateAgent(merged)
    const result = await probeAgent(agent)
    if (saved) ai.agents.recordProbe(saved.id, result)
    json(res, 200, result)
  })

  /** The models available on an agent's server (saved or being edited), for the picker. */
  route('POST', '/api/ai/models', async (req, res) => {
    const body = await readJson<Partial<AgentConfig>>(req)
    const saved = body.id ? ai.agents.get(body.id) : undefined
    const agent = validateAgent({ ...(saved ?? {}), ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) })
    json(res, 200, await listModels(agent))
  })

  /** Ask an agent (saved or being edited) to read a sample handwritten word. */
  route('POST', '/api/ai/try-handwriting', async (req, res) => {
    const body = await readJson<Partial<AgentConfig>>(req)
    const saved = body.id ? ai.agents.get(body.id) : undefined
    const agent = validateAgent({ ...(saved ?? {}), ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) })
    const started = Date.now()
    try {
      const text = await ai.transcribeWith(makeBackend(agent), agent, sampleHandwritingPng(), { requireText: true })
      const ok = /hello/i.test(text)
      json(res, 200, {
        ok,
        text,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        message: ok ? 'It read the sample word correctly.' : 'It answered, but didn’t read the sample word (HELLO) correctly.',
      })
    } catch (err) {
      json(res, 200, { ok: false, text: '', seconds: Math.round((Date.now() - started) / 100) / 10, message: (err as Error).message })
    }
  })

  route('GET', '/api/ai/sample-handwriting.png', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' })
    res.end(sampleHandwritingPng())
  })

  // --- Backups & export ---------------------------------------------------
  route('GET', '/api/backups', (_req, res) =>
    json(res, 200, { backups: listBackups(config), details: describeBackups(config, listBackups(config)), intervalHours: config.backupIntervalHours, check: lastBackupCheck(store) }),
  )
  // read the newest backup back as a restore would (the live notes aren't touched)
  route('POST', '/api/backups/check', (_req, res) => json(res, 200, { check: checkBackup(config, store) }))
  route('POST', '/api/backups', async (_req, res) => {
    const dir = await runBackup(config, store, sync)
    json(res, 201, { backup: path.basename(dir) })
  })
  const BACKUP = '(\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z)'
  // offsite copies of backups: where to (secrets never sent back), test, copy the latest now
  const offsiteView = () => {
    const s = offsiteSettings(store)
    return {
      ...s,
      s3: { ...s.s3, secretAccessKey: '' },
      passphrase: '',
      hasSecret: Boolean(s.s3.secretAccessKey),
      hasPassphrase: Boolean(s.passphrase),
      status: store.getSetting<OffsiteStatus>('offsiteStatus'),
    }
  }
  const offsiteFrom = (b: Partial<OffsiteSettings>): OffsiteSettings => {
    const cur = offsiteSettings(store)
    const str = (v: unknown, d: string) => (typeof v === 'string' ? v.trim() : d)
    const s3 = (b.s3 ?? {}) as Partial<OffsiteSettings['s3']>
    return {
      kind: b.kind === 'folder' || b.kind === 's3' || b.kind === 'off' ? b.kind : cur.kind,
      folder: str(b.folder, cur.folder),
      s3: {
        endpoint: str(s3.endpoint, cur.s3.endpoint),
        region: str(s3.region, cur.s3.region) || 'us-east-1',
        bucket: str(s3.bucket, cur.s3.bucket),
        prefix: str(s3.prefix, cur.s3.prefix),
        accessKeyId: str(s3.accessKeyId, cur.s3.accessKeyId),
        // empty = keep the saved one
        secretAccessKey: str(s3.secretAccessKey, '') || cur.s3.secretAccessKey,
      },
      passphrase: typeof b.passphrase === 'string' && b.passphrase ? b.passphrase : (b as { clearPassphrase?: boolean }).clearPassphrase ? '' : cur.passphrase,
      keep: Number.isInteger(b.keep) && b.keep! >= 1 && b.keep! <= 365 ? b.keep! : cur.keep,
    }
  }
  route('GET', '/api/offsite', (_req, res) => json(res, 200, offsiteView()))
  route('PUT', '/api/offsite', async (req, res) => {
    store.setSetting('offsite', offsiteFrom(await readJson<Partial<OffsiteSettings>>(req)))
    json(res, 200, offsiteView())
  })
  route('POST', '/api/offsite/test', async (req, res) => {
    try {
      await testOffsite(offsiteFrom(await readJson<Partial<OffsiteSettings>>(req)))
      json(res, 200, { ok: true })
    } catch (err) {
      json(res, 200, { ok: false, error: (err as Error).message })
    }
  })
  route('POST', '/api/offsite/run', async (_req, res) => {
    const latest = listBackups(config)[0]
    if (!latest) throw new HttpError(400, 'There’s no backup yet – make one first.')
    json(res, 200, await copyOffsite(store, path.join(config.backupDir, latest), store.blobDir))
  })

  /** The notes in a backup, and whether each has changed since. */
  route('GET', `/api/backups/${BACKUP}/notes`, (_req, res, [name]) => {
    if (!listBackups(config).includes(name)) throw new HttpError(404, 'backup not found')
    json(res, 200, { notes: backupNotes(config, sync, name) })
  })
  /** Restore some notes ({ noteIds }) or everything ({ all: true }) from a backup. */
  route('POST', `/api/backups/${BACKUP}/restore`, async (req, res, [name]) => {
    if (!listBackups(config).includes(name)) throw new HttpError(404, 'backup not found')
    const body = await readJson<{ noteIds?: string[]; all?: boolean }>(req)
    const ids = body.all ? null : (body.noteIds ?? []).filter((id) => /^[a-z0-9]{8,64}$/.test(id))
    if (ids && !ids.length) throw new HttpError(400, 'Choose notes to restore')
    json(res, 200, await restoreFromBackup(config, store, sync, name, ids))
  })

  /** Everything as a zip of Markdown files with their pictures, files and drawings. */
  route('GET', '/api/export', (_req, res) => {
    const { zip } = exportZip(store, sync)
    const day = new Date().toISOString().slice(0, 10)
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': zip.length,
      'Content-Disposition': `attachment; filename="Reconnotes ${day}.zip"`,
      'Cache-Control': 'no-store',
    })
    res.end(zip)
  })

  /** Import a Markdown file, or a zip of them (with folders, pictures and files). */
  route('POST', '/api/import', async (req, res, _p, url) => {
    const data = await readBody(req, config.maxUploadBytes)
    const name = decodeURIComponent((req.headers['x-file-name'] as string | undefined) ?? 'Imported.md')
    const folderId = url.searchParams.get('folderId')
    if (folderId && !/^[a-z0-9]{8,64}$/.test(folderId)) throw new HttpError(400, 'bad folder')
    let files
    try {
      files = unpack(name, data)
    } catch {
      throw new HttpError(400, 'That zip couldn’t be read.')
    }
    json(res, 200, await importNotes(config, store, ai, sync, files, folderId))
  })

  // --- Version history ------------------------------------------------------
  // every checklist item in every note: ?state=open|done|all, scoped like search
  route('GET', '/api/tasks', (_req, res, _p, url) => {
    const state = url.searchParams.get('state') ?? 'open'
    const list = tasks.list(noteFilter(sync, { ...scopeFromQuery(url.searchParams), folders: null }), state === 'all' ? {} : { done: state === 'done' })
    json(res, 200, { tasks: list })
  })
  route('POST', '/api/tasks/done', async (req, res) => {
    const b = await readJson<{ noteId?: string; i?: number; text?: string; done?: boolean }>(req)
    if (!b.noteId || !/^[a-z0-9]{8,64}$/.test(b.noteId) || typeof b.i !== 'number' || typeof b.text !== 'string') throw new HttpError(400, 'noteId, i and text are needed')
    const ok = await tasks.setDone(b.noteId, b.i, b.text, b.done !== false)
    if (!ok) throw new HttpError(409, 'That to-do has changed – refresh and try again.')
    json(res, 200, { ok })
  })

  // weekly digest: when (day, hour, time zone), on or off, or one now
  route('GET', '/api/digest', (_req, res) => json(res, 200, digestSettings(store)))
  route('PUT', '/api/digest', async (req, res) => {
    const b = await readJson<Partial<DigestSettings>>(req)
    const cur = digestSettings(store)
    const next: DigestSettings = {
      ...cur,
      enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled,
      day: Number.isInteger(b.day) && b.day! >= 0 && b.day! <= 6 ? b.day! : cur.day,
      hour: Number.isInteger(b.hour) && b.hour! >= 0 && b.hour! <= 23 ? b.hour! : cur.hour,
      tzOffset: typeof b.tzOffset === 'number' && Math.abs(b.tzOffset) <= 840 ? b.tzOffset : cur.tzOffset,
    }
    // turning it on (or moving it) doesn't send one for a time already past
    if (next.enabled && (!cur.enabled || next.day !== cur.day || next.hour !== cur.hour || next.tzOffset !== cur.tzOffset)) next.lastRun = Date.now()
    store.setSetting('weeklyDigest', next)
    json(res, 200, next)
  })
  route('POST', '/api/digest/run', async (req, res) => {
    const b = await readJson<{ tzOffset?: number }>(req).catch(() => ({}) as { tzOffset?: number })
    const job = jobs.submit({ kind: 'digest', title: 'Weekly digest', input: { tzOffset: typeof b.tzOffset === 'number' ? b.tzOffset : digestSettings(store).tzOffset }, device: deviceName(req) })
    json(res, 201, { job })
  })

  // calendar feed of due dates: its (secret) address, or a new one
  route('GET', '/api/calendar', (req, res) => json(res, 200, { url: `${origin(req)}/calendar/${tasks.feedToken()}.ics` }))
  route('POST', '/api/calendar/reset', (req, res) => json(res, 200, { url: `${origin(req)}/calendar/${tasks.feedToken(true)}.ics` }))

  // notes about the same things (by meaning; needs an embedding model)
  route('GET', `/api/notes/${ID}/related`, (_req, res, [id], url) => {
    const meta = sync.noteMeta()
    const allowed = noteFilter(sync, scopeFromQuery(url.searchParams))
    const usable = (n: string) => {
      const m = meta.get(n)
      return Boolean(m && !m.trashedAt && !m.template && !aiSkips(m) && allowed(n))
    }
    const related = (sync.meaning?.related(id, 10) ?? [])
      .filter((h) => usable(h.noteId))
      .slice(0, 5)
      .map((h) => ({ noteId: h.noteId, title: meta.get(h.noteId)!.title, score: Math.round(h.score * 100) / 100, passage: h.passage.replace(/\s+/g, ' ').slice(0, 160) }))
    json(res, 200, { available: Boolean(sync.meaning?.available), related })
  })

  route('GET', `/api/notes/${ID}/versions`, (_req, res, [id]) => {
    json(res, 200, { versions: store.listVersions(noteDocName(id)) })
  })

  /** One version as Markdown (with recognised handwriting and picture text) for the preview. */
  route('GET', `/api/notes/${ID}/versions/([0-9]+)`, (_req, res, [id, vid]) => {
    const doc = loadVersion(store, noteDocName(id), Number(vid))
    if (!doc) throw new HttpError(404, 'version not found')
    json(res, 200, { markdown: noteToMarkdown(doc, { attachmentText: true, attachmentUrl: (a) => `/api/attachments/${a}` }) })
  })

  /** Make the note look like this version again (the current state is kept as a version first). */
  route('POST', `/api/notes/${ID}/versions/([0-9]+)/restore`, async (_req, res, [id, vid]) => {
    const name = noteDocName(id)
    const old = loadVersion(store, name, Number(vid))
    const current = sync.getDoc(name)
    if (!old || !current) throw new HttpError(404, 'version not found')
    snapshotNow(store, name, current, 'Before restoring')
    await sync.change(name, (doc) => restoreNoteContent(doc, old))
    json(res, 200, { ok: true })
  })

  // --- Share links (read-only, public) ---------------------------------------
  /**
   * The address links are given with: the one set in the app (or RECON_SHARE_URL), else this server's
   * name as the device reached it, on the share port (or this port, when there's no share port).
   */
  const shareBase = (req: http.IncomingMessage) => {
    const set = store.getSetting<string>('shareAddress') || config.shareUrl
    if (set) return set.replace(/\/+$/, '')
    if (!config.sharePort) return origin(req)
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').replace(/:\d+$/, '')
    return `http://${host}:${config.sharePort}`
  }
  const shareJson = (req: http.IncomingMessage, r: ShareRow) => ({ ...r, url: `${shareBase(req)}/s/${r.id}` })
  const shareView = (req: http.IncomingMessage, noteId: string) => {
    const row = shares.forNote(noteId)
    return { shared: Boolean(row), path: row ? `/s/${row.id}` : null, url: row ? `${shareBase(req)}/s/${row.id}` : null, createdAt: row?.createdAt ?? null }
  }
  route('GET', `/api/notes/${ID}/share`, (req, res, [id]) => json(res, 200, shareView(req, id)))
  route('POST', `/api/notes/${ID}/share`, (req, res, [id]) => {
    if (!sync.getDoc(noteDocName(id))) throw new HttpError(409, 'This note hasn’t reached the server yet – try again once it has synced.')
    shares.share(id)
    json(res, 200, shareView(req, id))
  })
  route('DELETE', `/api/notes/${ID}/share`, (req, res, [id]) => {
    shares.stop(id)
    json(res, 200, shareView(req, id))
  })
  // shared folders: a link per person, each with its own passcode (or none)
  const passcode = (v: unknown): string | null => {
    if (v === null || v === undefined || v === '') return null
    if (typeof v !== 'string' || v.length < 4 || v.length > 200) throw new HttpError(400, 'A passcode needs at least 4 characters.')
    return v
  }
  const personJson = (req: http.IncomingMessage, p: PersonRow) => ({ ...p, url: `${shareBase(req)}/s/${p.id}` })
  const sharesPayload = (req: http.IncomingMessage) => ({
    shares: shares.all().map((r) => shareJson(req, r)),
    people: shares.people().map((p) => personJson(req, p)),
    pools: shares.pools(),
    address: shareBase(req),
    port: config.sharePort,
    addressSet: Boolean(store.getSetting<string>('shareAddress') || config.shareUrl),
  })
  /** A folder or note that may go in a pool: on the server, not deleted, not behind a password. */
  const shareable = (kind: unknown, id: unknown): { kind: 'folder' | 'note'; id: string } => {
    const ws = sync.getDoc(WORKSPACE_DOC)
    const folders = ws ? [...getFolders(ws).values()].map(readFolder) : []
    const rules = folderRules(folders)
    if (kind === 'folder' && typeof id === 'string') {
      if (!folders.some((f) => f.id === id && !f.trashedAt)) throw new HttpError(404, 'This folder hasn’t reached the server yet – try again once it has synced.')
      if (rules.get(id)?.lockedBy) throw new HttpError(409, 'A folder with a password (or in one) can’t be shared.')
      return { kind, id }
    }
    if (kind === 'note' && typeof id === 'string') {
      const m = ws ? getNotes(ws).get(id) : undefined
      const n = m ? readNote(m) : null
      if (!n || n.trashedAt || !sync.getDoc(noteDocName(id))) throw new HttpError(404, 'This note hasn’t reached the server yet – try again once it has synced.')
      if (n.folderId && rules.get(n.folderId)?.lockedBy) throw new HttpError(409, 'A note in a folder with a password can’t be shared.')
      return { kind, id }
    }
    throw new HttpError(400, 'A folder or a note')
  }
  const LINK_ID = '([A-Za-z0-9_-]{16,40})'
  const POOL_ID = '([A-Za-z0-9_-]{6,40})'
  route('GET', '/api/shares', (req, res) => json(res, 200, sharesPayload(req)))
  // people: one link each, for good; what they see is in the pools they're in
  route('POST', '/api/share-people', async (req, res) => {
    const b = await readJson<{ name?: string; passcode?: string | null; pools?: string[]; item?: { kind?: string; id?: string } }>(req)
    if (!String(b.name ?? '').trim()) throw new HttpError(400, 'Who is it for?')
    const item = b.item ? shareable(b.item.kind, b.item.id) : undefined
    const p = shares.addPerson(String(b.name), passcode(b.passcode), { pools: Array.isArray(b.pools) ? b.pools.map(String) : undefined, item })
    json(res, 200, { person: personJson(req, p), ...sharesPayload(req) })
  })
  route('PATCH', `/api/share-people/${LINK_ID}`, async (req, res, [id]) => {
    if (!shares.person(id)) throw new HttpError(404, 'This link isn’t shared any more.')
    const b = await readJson<{ name?: string; passcode?: string | null; pools?: string[] }>(req)
    if (typeof b.name === 'string') shares.rename(id, b.name)
    if ('passcode' in b) shares.setPasscode(id, passcode(b.passcode))
    if (Array.isArray(b.pools)) shares.setPersonPools(id, b.pools.map(String))
    json(res, 200, sharesPayload(req))
  })
  route('DELETE', `/api/share-people/${LINK_ID}`, (req, res, [id]) => {
    shares.revoke(id)
    json(res, 200, sharesPayload(req))
  })
  // pools: sets of shared folders and notes
  route('POST', '/api/share-pools', async (req, res) => {
    const b = await readJson<{ name?: string; members?: string[] }>(req)
    const pool = shares.addPool(String(b.name ?? ''))
    for (const m of Array.isArray(b.members) ? b.members.map(String) : []) {
      const p = shares.person(m)
      if (p) shares.setPersonPools(m, [...p.pools, pool.id])
    }
    json(res, 200, { pool: shares.pools().find((p) => p.id === pool.id), ...sharesPayload(req) })
  })
  route('PATCH', `/api/share-pools/${POOL_ID}`, async (req, res, [id]) => {
    if (!shares.hasPool(id)) throw new HttpError(404, 'That pool is gone.')
    const b = await readJson<{ name?: string }>(req)
    if (typeof b.name === 'string') shares.renamePool(id, b.name)
    json(res, 200, sharesPayload(req))
  })
  route('DELETE', `/api/share-pools/${POOL_ID}`, (req, res, [id]) => {
    shares.deletePool(id)
    json(res, 200, sharesPayload(req))
  })
  route('PUT', `/api/share-pools/${POOL_ID}/items`, async (req, res, [id]) => {
    if (!shares.hasPool(id)) throw new HttpError(404, 'That pool is gone.')
    const b = await readJson<{ kind?: string; id?: string; shared?: boolean }>(req)
    // taking something out needs no checks (it may be deleted already)
    const item: { kind: 'folder' | 'note'; id: string } =
      b.shared === false && (b.kind === 'folder' || b.kind === 'note') && typeof b.id === 'string' ? { kind: b.kind, id: b.id } : shareable(b.kind, b.id)
    shares.setPoolItem(id, item.kind, item.id, b.shared !== false)
    json(res, 200, sharesPayload(req))
  })
  route('DELETE', `/api/shares/${LINK_ID}`, (req, res, [id]) => {
    shares.revoke(id)
    json(res, 200, sharesPayload(req))
  })
  route('PUT', '/api/share-address', async (req, res) => {
    const b = await readJson<{ address?: string | null }>(req)
    const a = (b.address ?? '').trim().replace(/\/+$/, '')
    if (a && !/^https?:\/\/[^\s/]+$/i.test(a)) throw new HttpError(400, 'An address like https://notes.example.com or http://192.168.1.20:8790')
    store.setSetting('shareAddress', a || null)
    json(res, 200, { address: shareBase(req) })
  })

  route('GET', `/api/notes/${ID}/markdown`, (_req, res, [id]) => {
    const doc = sync.getDoc(noteDocName(id))
    if (!doc) throw new HttpError(404, 'note not found')
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' })
    res.end(noteToMarkdown(doc, { attachmentUrl: (a) => `/api/attachments/${a}` }))
  })

  const isAuthorized = (req: http.IncomingMessage, url: URL) => {
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : (url.searchParams.get('token') ?? '')
    const caller = devices.check(token)
    if (caller) callers.set(req, caller)
    return Boolean(caller)
  }

  const serveStatic = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    if (!config.webDir) {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('Reconnotes server is running. Point the app at this address.\n')
      return
    }
    const rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '')
    let file = path.join(config.webDir, rel)
    if (!file.startsWith(config.webDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(config.webDir, 'index.html') // single-page app fallback
    }
    const ext = path.extname(file)
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    fs.createReadStream(file).pipe(res)
  }

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    // The web app may be served from a different origin (dev server, iOS app).
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-File-Name')
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, PUT, POST, PATCH, DELETE, OPTIONS')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return res.end()
    }
    try {
      // share links (also on the share port, which serves nothing else – shareServer.ts)
      if (url.pathname.startsWith('/s/') && ['GET', 'HEAD', 'POST'].includes(req.method ?? '') && (await serveShare({ store, sync, shares }, req, res, url))) return
      // the private CA's certificate, to install on a device so it trusts this server's HTTPS (public: it's a certificate, not a secret)
      if (url.pathname === '/ca.crt' && (req.method === 'GET' || req.method === 'HEAD')) {
        const ca = caCertificate(config)
        if (!ca) throw new HttpError(404, 'No private CA yet – run: reconnotes-server https-setup')
        res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="Reconnotes-CA.crt"' })
        return res.end(req.method === 'HEAD' ? undefined : ca)
      }
      // the calendar feed: calendar apps can't send a key, so the address itself is the secret
      const feed = /^\/calendar\/([A-Za-z0-9_-]{16,64})\.ics$/.exec(url.pathname)
      if (feed && (req.method === 'GET' || req.method === 'HEAD')) {
        const want = Buffer.from(tasks.feedToken())
        const got = Buffer.from(feed[1])
        if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new HttpError(404, 'not found')
        res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache' })
        return res.end(req.method === 'HEAD' ? undefined : tasks.ics(noteFilter(sync), origin(req)))
      }
      // AI apps (MCP), with keys of their own
      if (url.pathname.startsWith('/mcp') && (await serveMcp({ store, sync, keys: agentKeys, version: BUILD.commit ? `${VERSION}+${BUILD.commit.slice(0, 7)}` : VERSION, notifier, yourAi, updates, projectContext: (key) => projects.context(key), models3d, jobs, agentName: (keyId, ref) => automations.agentName(keyId, ref) }, req, res, url))) return
      if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url)
      for (const [method, re, handler] of routes) {
        const m = re.exec(url.pathname)
        if (!m || method !== req.method) continue
        if (url.pathname !== '/api/health' && !isAuthorized(req, url)) throw new HttpError(401, 'unauthorized')
        return await handler(req, res, m.slice(1), url)
      }
      throw new HttpError(404, 'not found')
    } catch (err) {
      const status =
        err instanceof HttpError || err instanceof ProjectError || err instanceof TerminalError || err instanceof AutomationError
          ? err.status
          : err instanceof AgentValidationError
            ? 400
            : err instanceof EmptyDrawingError
              ? 409
            : err instanceof NoAgentError
              ? 503
              : err instanceof AllAgentsFailedError
                ? 502
                : 500
      if (status === 502 || status === 503) log.warn(`${req.method} ${url.pathname}: ${(err as Error).message}`)
      else if (status >= 500) log.error(req.method, url.pathname, err)
      if (!res.headersSent) json(res, status, { error: (err as Error).message })
      else res.end()
    }
  }
  const server = http.createServer(handle)
  // HTTPS too, when there's a certificate (`reconnotes-server https-setup`, see tls.ts)
  const tls = loadTls(config)
  const secure = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handle) : null

  // --- WebSocket sync -------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 })
  const onUpgrade = (req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    // the terminal: its ticket (from POST /api/terminal/open) is its key
    if (url.pathname === '/terminal') return terminal.upgrade(req, socket, head, url)
    if (url.pathname !== '/sync') return socket.destroy()
    wss.handleUpgrade(req, socket, head, (ws) => {
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
      const request = new Request(`http://localhost${req.url}`, { headers })
      const client = sync.hocuspocus.handleConnection(ws as unknown as WebSocket, request)
      ws.on('message', (data: Buffer) => client.handleMessage(new Uint8Array(data)))
      ws.on('close', (code, reason) => client.handleClose({ code, reason: reason.toString() } as CloseEvent))
      ws.on('error', (err) => log.warn('websocket error', err.message))
    })
  }
  server.on('upgrade', onUpgrade)
  secure?.on('upgrade', onUpgrade)

  /** Drop every connection so shutdown is immediate; devices reconnect later. */
  const closeSockets = () => {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    terminal.close()
    automations.stop()
    models3d.sculta.stop()
    userSsh.close()
    server.closeAllConnections()
    secure?.closeAllConnections()
  }

  return { server, secure, closeSockets, shares }
}
