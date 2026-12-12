import crypto from 'node:crypto'
import path from 'node:path'
import { WORKSPACE_DOC, createFolder, createNote, effectiveFolderId, findAiTasks, getContent, listFolders, moveFolder, noteDocName, noteToMarkdown, type AiTask } from '@reconnotes/core'
import { TaskGraph, byPriority } from './taskGraph'
import type { AgentKeyRow, AgentKeys } from './agentKeys'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import { refreshMeta } from './aiTaskWrite'
import { markdownToNodes } from './importNotes'
import { contextFor, contextMarkdown } from './mcpContext'
import { viewFor } from './mcp'
import { sh, type UserSsh } from './userSsh'
import { identityOf } from './githubLogin'

/**
 * Projects: code and notes in one place
 * =====================================
 *
 * A project pairs a folder of code on the server (usually a git repository in
 * ~/projects) with a folder of notes. The app's workspace shows both: the
 * files, terminal tabs that keep running (tmux sessions named after the
 * project), git's changes, and the project's notes.
 *
 * Claude in a project is connected to its notes: a key for AI apps that sees
 * the project's notes folder (and may work on its to-dos and write notes),
 * added to Claude Code for that folder only (`claude mcp add --scope local`),
 * and a SessionStart hook that hands Claude, as each session starts, what to
 * know: the #ai-context notes, the project's memory note, its open to-dos and
 * what changed lately (GET /mcp/context). The key lives in the user's
 * ~/.config/reconnotes, never in the repository; the hook in
 * .claude/settings.local.json, which git is told to ignore.
 *
 * Everything on disk is done as the terminal's user over SSH (userSsh.ts).
 */

export interface Project {
  id: string
  name: string
  /** the code: an absolute path on the server */
  dir: string
  /** the notes */
  folderId: string | null
  /** where Claude keeps what it learned */
  memoryNoteId: string | null
  /** Claude's key for this project (agentKeys.ts) */
  keyId: string | null
  createdAt: number
  /** its notes folder was made with it (so it's filed in the Workspace folder); undefined: from before that */
  madeFolder?: boolean
}

export interface GitStatus {
  git: boolean
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: { path: string; x: string; y: string; from?: string }[]
  remote: string | null
  /** the repository's page (GitHub, GitLab…), when the remote is a known host */
  web: string | null
  pr: { url: string; number: number; title: string; state: string } | null
  /** the latest commits, newest first; `pushed: false` when the remote branch doesn't have it yet */
  log: { hash: string; subject: string; author: string; at: number; pushed: boolean }[]
  /** the local branches */
  branches: string[]
  /** the remote's main branch (origin/HEAD), e.g. "main" */
  defaultBranch: string | null
  /** for a GitHub remote: is gh signed in on this machine ('missing': gh isn't installed) */
  github: 'ok' | 'signed-out' | 'missing' | null
  /** git knows who commits (user.email is set) */
  identity: boolean
}

/** git push that can't hang on a password prompt; a new branch is pushed and linked to origin. */
const PUSH = `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="\${GIT_SSH_COMMAND:-ssh -o BatchMode=yes}" timeout 90 git push -u origin HEAD 2>&1`

/** What git said when it couldn't sign in to the remote. */
/** What git said when the remote turned the push down because it's behind (the remote has commits this copy doesn't). */
export const behindRemote = (said: string) => /\[rejected\]|non-fast-forward|fetch first/i.test(said)

/** GitHub refused the push because a commit carries the user's private email (GH007). */
export const privateEmail = (said: string) => /GH007|email privacy restrictions/i.test(said)

/**
 * Give every commit not on the remote yet the current identity (author and
 * committer), keeping their messages; uncommitted changes are put aside and
 * back. Needs an upstream; exits 6 without one.
 */
export const REAUTHOR = `git rev-parse -q --verify '@{u}' >/dev/null || exit 6; GIT_EDITOR=true git rebase -q --autostash --rebase-merges --exec 'git commit -q --amend --no-edit --reset-author --no-verify' '@{u}' 2>&1 || { git rebase --abort >/dev/null 2>&1; exit 7; }`

export const authFailed = (said: string) => /Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey\)|Invalid username or token|403/i.test(said)

/** `git log --format=%h%x1f%s%x1f%an%x1f%ct` lines → commits (those in `unpushed` marked). */
export function parseLog(out: string, unpushed: Set<string>): GitStatus['log'] {
  return out
    .split('\n')
    .map((l) => l.split('\x1f'))
    .filter((f) => f.length >= 4 && f[0])
    .map(([hash, subject, author, at]) => ({ hash, subject, author, at: Number(at) * 1000, pushed: !unpushed.has(hash) }))
}

const SETTING = 'projects'
const PARENT_SETTING = 'projectsFolder'
/** every project's notes folder goes in this one */
export const PROJECTS_FOLDER = 'Workspace'
const MAX_FILE = 2 * 1024 * 1024
const MAX_DIFF = 512 * 1024
const MAX_FILES = 20_000

export class ProjectError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** git pull that can't hang or merge: fast-forward only, no password prompts, a minute at most. */
export const PULL = `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="\${GIT_SSH_COMMAND:-ssh -o BatchMode=yes}" timeout 60 git pull --ff-only 2>&1`

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'project'

/**
 * A repository to clone: owner/name (GitHub), or an https:// / ssh:// / git@host: address – never
 * anything git would read as an option (--upload-pack=…) or a transport that runs commands (ext::).
 */
export function cloneSource(s: string): { kind: 'github'; repo: string } | { kind: 'url'; url: string } | null {
  const t = s.trim()
  if (/^[\w.-]+\/[\w.-]+$/.test(t) && !t.startsWith('-') && !t.includes('..')) return { kind: 'github', repo: t }
  if (/^https:\/\/[\w.-]+(:\d+)?\/[\w./~%+-]+$/.test(t)) return { kind: 'url', url: t }
  if (/^ssh:\/\/[\w.-]+@[\w.-]+(:\d+)?\/[\w./~%+-]+$/.test(t)) return { kind: 'url', url: t }
  if (/^[\w.-]+@[\w.-]+:[\w./~%+-]+$/.test(t) && !t.startsWith('-')) return { kind: 'url', url: t }
  return null
}

/** A path inside the project, never above it. */
export function inside(dir: string, rel: unknown): string {
  const clean = path.posix.normalize('/' + String(rel ?? '')).slice(1)
  return clean ? path.posix.join(dir, clean) : dir
}

/** `git status --porcelain=v1 -b -z` → branch, upstream, ahead/behind and the changed files. */
export function parseStatus(z: string): Pick<GitStatus, 'branch' | 'upstream' | 'ahead' | 'behind' | 'files'> {
  const parts = z.split('\0')
  const out: Pick<GitStatus, 'branch' | 'upstream' | 'ahead' | 'behind' | 'files'> = { branch: null, upstream: null, ahead: 0, behind: 0, files: [] }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (!p) continue
    if (p.startsWith('## ')) {
      const m = /^## (?:No commits yet on )?([^.\s]+)(?:\.\.\.(\S+))?(?: \[(.*)\])?/.exec(p)
      if (m) {
        out.branch = m[1] === 'HEAD' ? null : m[1]
        out.upstream = m[2] ?? null
        out.ahead = Number(/ahead (\d+)/.exec(m[3] ?? '')?.[1] ?? 0)
        out.behind = Number(/behind (\d+)/.exec(m[3] ?? '')?.[1] ?? 0)
      }
      continue
    }
    const x = p[0]
    const y = p[1]
    const file = p.slice(3)
    // a rename or copy: the old path follows
    if (x === 'R' || x === 'C') out.files.push({ path: file, x, y, from: parts[++i] })
    else out.files.push({ path: file, x, y })
  }
  return out
}

/** A remote's web page: git@github.com:o/r.git or https://github.com/o/r → https://github.com/o/r */
export function webOf(remote: string | null): string | null {
  if (!remote) return null
  const m = /^(?:git@([^:]+):|https?:\/\/(?:[^@/]+@)?([^/]+)\/|ssh:\/\/git@([^/:]+)(?::\d+)?\/)(.+?)(?:\.git)?\/?$/.exec(remote.trim())
  if (!m) return null
  return `https://${m[1] ?? m[2] ?? m[3]}/${m[4]}`
}

/** .claude/settings.local.json with our SessionStart hook (and whatever else was there). */
export function withHook(existing: string, command: string): string {
  let s: { hooks?: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]> } & Record<string, unknown> = {}
  try {
    s = existing.trim() ? JSON.parse(existing) : {}
  } catch {
    s = {}
  }
  const hooks = (s.hooks ??= {})
  const start = (hooks.SessionStart ?? []).filter((g) => !g.hooks?.some((h) => h.command?.includes('/mcp/context')))
  start.push({ hooks: [{ type: 'command', command }] })
  hooks.SessionStart = start
  return JSON.stringify(s, null, 2) + '\n'
}

interface Ctx {
  store: Store
  sync: SyncEngine
  keys: AgentKeys
  ssh: UserSsh
  /** where Claude on this machine reaches the server's MCP */
  mcpUrl: string
}

export class Projects {
  constructor(private ctx: Ctx) {}

  list(): Project[] {
    return this.ctx.store.getSetting<Project[]>(SETTING) ?? []
  }

  get(id: string): Project {
    const p = this.list().find((x) => x.id === id)
    if (!p) throw new ProjectError(404, 'No such project.')
    return p
  }

  private save(list: Project[]) {
    this.ctx.store.setSetting(SETTING, list)
  }

  private patch(id: string, patch: Partial<Project>): Project {
    const list = this.list().map((p) => (p.id === id ? { ...p, ...patch } : p))
    this.save(list)
    return this.get(id)
  }

  /** Folders in ~/projects, to offer when making a project. */
  async suggestions(): Promise<{ home: string; dirs: string[] }> {
    const home = await this.ctx.ssh.homeDir()
    const taken = new Set(this.list().map((p) => p.dir))
    const dirs = await this.ctx.ssh.list(`${home}/projects`).catch(() => [])
    return {
      home,
      dirs: dirs
        .filter((d) => d.dir && !d.name.startsWith('.'))
        .map((d) => `${home}/projects/${d.name}`)
        .filter((d) => !taken.has(d))
        .sort(),
    }
  }

  /** A new project: its code (a folder there, made, or cloned from GitHub) and its notes (a folder, made if not given). */
  async create(o: { name?: string; dir?: string; clone?: string; folderId?: string | null }): Promise<{ project: Project; messages: string[] }> {
    const messages: string[] = []
    const clone = String(o.clone ?? '').trim()
    const fromRepo = clone ? (clone.replace(/\.git$/, '').split(/[/:]/).pop() ?? '') : ''
    const name = String(o.name ?? '').trim().slice(0, 80) || fromRepo || path.posix.basename(String(o.dir ?? '')) || ''
    if (!name) throw new ProjectError(400, 'Give the project a name, a folder or a repository to clone.')
    const home = await this.ctx.ssh.homeDir()
    let dir = String(o.dir ?? '').trim() || `~/projects/${slug(name)}`
    if (dir.startsWith('~/')) dir = `${home}/${dir.slice(2)}`
    else if (!dir.startsWith('/')) dir = `${home}/${dir}`
    dir = path.posix.normalize(dir).replace(/\/+$/, '')
    if (this.list().some((p) => p.dir === dir)) throw new ProjectError(409, `${dir} is already a project.`)

    const there = await this.ctx.ssh.stat(dir)
    if (clone) {
      if (there) throw new ProjectError(409, `${dir} already exists: leave out the repository to use the folder as it is.`)
      // owner/name from GitHub (with gh, signed in) or a git address – checked, and after `--` so it's never an option
      const src = cloneSource(clone)
      if (!src) throw new ProjectError(400, 'That isn’t a repository address: use owner/name (GitHub), https://…, ssh://… or git@host:owner/name.')
      const cmd =
        src.kind === 'github'
          ? `mkdir -p ${sh(path.posix.dirname(dir))} && (command -v gh >/dev/null && gh repo clone ${sh(src.repo)} ${sh(dir)} || git clone -- ${sh(`https://github.com/${src.repo}.git`)} ${sh(dir)})`
          : `mkdir -p ${sh(path.posix.dirname(dir))} && git clone -- ${sh(src.url)} ${sh(dir)}`
      const r = await this.ctx.ssh.exec(cmd, { timeoutMs: 10 * 60_000 })
      if (r.code !== 0) throw new ProjectError(400, `Couldn’t clone ${clone}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`)
      messages.push(`Cloned ${clone} into ${dir}.`)
    } else if (!there) {
      const r = await this.ctx.ssh.exec(`mkdir -p ${sh(dir)}`)
      if (r.code !== 0) throw new ProjectError(400, `Couldn’t make ${dir}: ${r.stderr.trim()}`)
      messages.push(`Made the folder ${dir}.`)
    } else if (!there.dir) throw new ProjectError(400, `${dir} is a file, not a folder.`)

    // its notes: the folder given, or a new one named after it, in the Workspace folder
    let folderId = o.folderId ?? null
    const folders = listFolders(this.ctx.sync.getDoc(WORKSPACE_DOC)!).filter((f) => !f.trashedAt)
    if (folderId && !folders.some((f) => f.id === folderId)) folderId = null
    const madeFolder = !folderId
    if (!folderId) {
      const parentId = await this.parentFolder()
      await this.ctx.sync.change(WORKSPACE_DOC, (ws) => void (folderId = createFolder(ws, { name, parentId })))
      messages.push(`Made the notes folder “${PROJECTS_FOLDER} › ${name}”.`)
    }
    const memoryNoteId = await this.makeMemory(name, folderId)
    const project: Project = { id: crypto.randomBytes(8).toString('hex'), name, dir, folderId, memoryNoteId, keyId: null, createdAt: Date.now(), madeFolder }
    this.save([...this.list(), project])
    messages.push(...(await this.connectClaude(project.id)))
    return { project: this.get(project.id), messages }
  }

  /** The Workspace folder, where projects' notes folders go: the one used before, one by that name at the top, or a new one. */
  async parentFolder(): Promise<string> {
    const folders = listFolders(this.ctx.sync.getDoc(WORKSPACE_DOC)!).filter((f) => !f.trashedAt)
    const known = this.ctx.store.getSetting<string>(PARENT_SETTING)
    const found = folders.find((f) => f.id === known) ?? folders.find((f) => !f.parentId && f.name === PROJECTS_FOLDER)
    let id = found?.id ?? ''
    if (!id) await this.ctx.sync.change(WORKSPACE_DOC, (ws) => void (id = createFolder(ws, { name: PROJECTS_FOLDER })))
    if (id !== known) this.ctx.store.setSetting(PARENT_SETTING, id)
    return id
  }

  /** Projects from before the Workspace folder: their notes folders (made with them, at the top) are moved into it, once. */
  async fileOldFolders(): Promise<void> {
    const old = this.list().filter((p) => p.madeFolder === undefined)
    if (!old.length) return
    const folders = listFolders(this.ctx.sync.getDoc(WORKSPACE_DOC)!)
    const move = old.filter((p) => {
      const f = folders.find((x) => x.id === p.folderId)
      return f && !f.trashedAt && !f.parentId && f.name === p.name
    })
    if (move.length) {
      const parentId = await this.parentFolder()
      await this.ctx.sync.change(WORKSPACE_DOC, (ws) => {
        for (const p of move) moveFolder(ws, p.folderId!, parentId)
      })
    }
    this.save(this.list().map((p) => (p.madeFolder === undefined ? { ...p, madeFolder: move.includes(p) } : p)))
  }

  private async makeMemory(name: string, folderId: string | null): Promise<string> {
    const title = `${name} – memory`
    let id = ''
    await this.ctx.sync.change(WORKSPACE_DOC, (ws) => void (id = createNote(ws, { title, folderId })))
    const md = `# ${title}\n\nWhat Claude learned and decided while working on ${name}, newest last: what was done, why, and what to watch out for. Claude adds to it at the end of a piece of work and reads it at the start of each session. Edit it as you like.\n`
    await this.ctx.sync.change(noteDocName(id), (doc) => getContent(doc).insert(0, markdownToNodes(md, { attach: () => null, noteFor: () => null })))
    await refreshMeta(this.ctx, id, true)
    return id
  }

  update(id: string, o: { name?: string; folderId?: string | null }): Project {
    const p = this.get(id)
    return this.patch(id, { name: String(o.name ?? p.name).trim().slice(0, 80) || p.name, folderId: o.folderId === undefined ? p.folderId : o.folderId })
  }

  /** Forget a project: its files and notes stay; Claude's key for it is switched off. */
  remove(id: string) {
    const p = this.get(id)
    if (p.keyId) this.ctx.keys.revoke(p.keyId)
    this.save(this.list().filter((x) => x.id !== id))
  }

  /**
   * Connect Claude Code in the project's folder to its notes: a key of its own (in
   * ~/.config/reconnotes, readable only by the user), Reconnotes as an MCP server for
   * that folder, and the hook that hands Claude its context as a session starts.
   */
  async connectClaude(id: string): Promise<string[]> {
    const p = this.get(id)
    const out: string[] = []
    if (p.keyId) this.ctx.keys.revoke(p.keyId)
    const { key, token } = this.ctx.keys.add(`Claude – ${p.name}`, { all: false, folders: p.folderId ? [p.folderId] : [], tasks: true, write: true })
    this.patch(id, { keyId: key.id })
    const keyFile = `$HOME/.config/reconnotes/${p.id}.key`
    const w = await this.ctx.ssh.exec(`umask 077 && mkdir -p "$HOME/.config/reconnotes" && cat > "${keyFile}"`, { input: token })
    if (w.code !== 0) return [`Couldn’t save Claude’s key: ${w.stderr.trim()}`]

    // the hook: what to know, as each session starts
    const hook = `curl -fsS -H "Authorization: Bearer $(cat "${keyFile}")" ${this.ctx.mcpUrl}/context`
    const settingsFile = inside(p.dir, '.claude/settings.local.json')
    const existing = (await this.ctx.ssh.read(settingsFile, 1024 * 1024).catch(() => Buffer.from(''))).toString('utf8')
    await this.ctx.ssh.exec(`mkdir -p ${sh(inside(p.dir, '.claude'))}`)
    await this.ctx.ssh.write(settingsFile, Buffer.from(withHook(existing, hook)))
    // never committed: git is told to leave it out (this clone only, nothing in .gitignore changes)
    await this.ctx.ssh.exec(
      `cd ${sh(p.dir)} && git rev-parse --git-dir >/dev/null 2>&1 && ! git check-ignore -q .claude/settings.local.json && echo .claude/settings.local.json >> "$(git rev-parse --git-path info/exclude)"; true`,
    )
    out.push('Claude gets your context notes, the project’s memory and its to-dos as each session starts.')

    // Reconnotes as an MCP server, for this folder only
    const mcp = await this.ctx.ssh.exec(
      `cd ${sh(p.dir)} && command -v claude >/dev/null || exit 42; claude mcp remove --scope local reconnotes >/dev/null 2>&1; claude mcp add --transport http --scope local reconnotes ${sh(`${this.ctx.mcpUrl}`)} --header "Authorization: Bearer $(cat "${keyFile}")"`,
      { timeoutMs: 60_000 },
    )
    if (mcp.code === 42) out.push('Claude Code isn’t installed for this user yet: install it in a terminal tab (curl -fsSL https://claude.ai/install.sh | bash), then “Connect Claude” again.')
    else if (mcp.code !== 0) out.push(`Couldn’t add Reconnotes to Claude Code: ${(mcp.stderr || mcp.stdout).trim().split('\n').pop()}`)
    else out.push('Claude Code in this folder can read and write the project’s notes and work on its to-dos (MCP).')
    return out
  }

  /** What Claude should know as a session starts in a project (the SessionStart hook). */
  context(key: AgentKeyRow): string | null {
    const p = this.list().find((x) => x.keyId === key.id)
    if (!p) return null
    const v = viewFor(this.ctx.sync, key)
    const parts: string[] = [`# Reconnotes: the project “${p.name}”`, `Your notes for this project are in the Reconnotes folder “${p.folderId ? (v.folders.get(p.folderId)?.path ?? p.name) : p.name}”, reachable with the reconnotes MCP tools.`]
    const ctxNotes = contextFor(this.ctx.sync, v, p.folderId)
    if (ctxNotes.length) parts.push(`## What the user wants you to know\n\n${contextMarkdown(ctxNotes)}`)
    const memory = p.memoryNoteId ? v.meta.get(p.memoryNoteId) : undefined
    if (memory && v.canRead(memory)) {
      const doc = this.ctx.sync.getDoc(noteDocName(memory.id))
      let md = doc ? noteToMarkdown(doc).trim() : ''
      // every session (and every automation run) starts with this: only the newest entries, the rest is a read_note away
      md = recentMemory(md, MEMORY_CHARS)
      parts.push(
        `## The project's memory (note “${memory.title}”, id ${memory.id})\n\n${md}\n\nWhen you finish a piece of work, or learn something worth keeping about this project, add a short dated entry to this note with append_to_note: what was done, decisions and why, and what to watch out for. Keep it brief; don't repeat what's there.`,
      )
    }
    // its open to-dos for AI
    const found: { line: string; priority: AiTask['priority'] }[] = []
    let waiting = 0
    const graph = TaskGraph.build(this.ctx.sync)
    for (const n of v.meta.values()) {
      if (!v.canRead(n) || effectiveFolderId(n, v.liveFolders) !== p.folderId) continue
      const doc = this.ctx.sync.getDoc(noteDocName(n.id))
      if (!doc) continue
      for (const t of findAiTasks(doc)) {
        if (!(t.status === 'ready' || t.stale)) continue
        if (graph.blocked(`${n.id}:${t.id}`)) waiting++
        else found.push({ line: `- ${n.id}:${t.id} – ${t.text}${t.priority ? ` (${t.priority} priority)` : ''} (in “${n.title}”)`, priority: t.priority })
      }
    }
    const tasks = byPriority(found).map((f) => f.line)
    if (tasks.length || waiting)
      parts.push(
        `## To-dos marked Ready for AI\n\n${tasks.slice(0, 30).join('\n') || '(none can start yet)'}${waiting ? `\n\n${waiting} more wait for other to-dos to be finished first (list_tasks with status "blocked").` : ''}\n\nThe user may ask you to work on these: claim_task first (it gives each one's brief). File work you find along the way with create_task.`,
      )
    const day = Date.now() - 86_400_000
    const recent = [...v.meta.values()].filter((n) => v.canRead(n) && n.updatedAt >= day && n.id !== p.memoryNoteId).sort((a, b) => b.updatedAt - a.updatedAt)
    if (recent.length) parts.push(`## Notes edited in the last day\n\n${recent.slice(0, 15).map((n) => `- ${n.title || 'Untitled'} (id: ${n.id})`).join('\n')}`)
    return parts.join('\n\n') + '\n'
  }

  // ---- files -----------------------------------------------------------------

  async files(id: string, rel: string) {
    const p = this.get(id)
    const list = await this.ctx.ssh.list(inside(p.dir, rel))
    return list.filter((e) => e.name !== '.git').sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
  }

  /** Every file's path (git's, or all but .git), for finding one by name. */
  async allFiles(id: string): Promise<string[]> {
    const p = this.get(id)
    const r = await this.ctx.ssh.exec(
      `cd ${sh(p.dir)} && (git ls-files -co --exclude-standard 2>/dev/null || find . -type f -not -path './.git/*' -not -path '*/node_modules/*' | sed 's|^\\./||') | head -n ${MAX_FILES}`,
    )
    return r.stdout.split('\n').filter(Boolean)
  }

  async read(id: string, rel: string): Promise<{ path: string; content: string | null; binary: boolean; size: number; mtime: number; tooBig: boolean }> {
    const p = this.get(id)
    const file = inside(p.dir, rel)
    const st = await this.ctx.ssh.stat(file)
    if (!st) throw new ProjectError(404, 'That file doesn’t exist.')
    if (st.dir) throw new ProjectError(400, 'That’s a folder.')
    if (st.size > MAX_FILE) return { path: rel, content: null, binary: false, size: st.size, mtime: st.mtime, tooBig: true }
    const data = await this.ctx.ssh.read(file, MAX_FILE)
    const binary = data.subarray(0, 8000).includes(0)
    return { path: rel, content: binary ? null : data.toString('utf8'), binary, size: st.size, mtime: st.mtime, tooBig: false }
  }

  /** Save a file – unless it changed on the server since it was opened (`mtime`), then 409. */
  async write(id: string, rel: string, content: string, mtime: number | null): Promise<{ mtime: number }> {
    const p = this.get(id)
    const file = inside(p.dir, rel)
    if (file === p.dir) throw new ProjectError(400, 'Say which file.')
    const st = await this.ctx.ssh.stat(file)
    if (st?.dir) throw new ProjectError(400, 'That’s a folder.')
    if (st && mtime !== null && Math.abs(st.mtime - mtime) >= 1000) throw new ProjectError(409, 'The file changed on the server since you opened it (Claude, or a terminal?). Reload it first – your text is still here to copy.')
    if (!st) await this.ctx.ssh.exec(`mkdir -p ${sh(path.posix.dirname(file))}`)
    await this.ctx.ssh.write(file, Buffer.from(content, 'utf8'))
    return { mtime: (await this.ctx.ssh.stat(file))?.mtime ?? Date.now() }
  }

  // ---- git -------------------------------------------------------------------

  async git(id: string): Promise<GitStatus> {
    const p = this.get(id)
    const none: GitStatus = { git: false, branch: null, upstream: null, ahead: 0, behind: 0, files: [], remote: null, web: null, pr: null, log: [], branches: [], defaultBranch: null, github: null, identity: false }
    const r = await this.ctx.ssh.exec(
      `cd ${sh(p.dir)} || exit 3; git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo NOGIT; exit 0; }; ` +
        `printf '@@status\\n'; git status --porcelain=v1 -b -z; printf '\\n@@remote\\n'; git remote get-url origin 2>/dev/null; ` +
        `printf '@@branches\\n'; git for-each-ref --format='%(refname:short)' refs/heads 2>/dev/null; ` +
        `printf '@@default\\n'; git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null; ` +
        `printf '@@unpushed\\n'; git log --format=%h -n 30 HEAD --not --remotes 2>/dev/null; ` +
        `printf '@@who\\n'; git config user.email 2>/dev/null; ` +
        `printf '@@gh\\n'; if command -v gh >/dev/null; then timeout 6 gh auth status -h github.com >/dev/null 2>&1 && echo ok || echo signed-out; else echo missing; fi; ` +
        `printf '@@pr\\n'; command -v gh >/dev/null && timeout 8 gh pr view --json url,number,title,state 2>/dev/null; ` +
        `printf '\\n@@log\\n'; git log -n 30 --format='%h%x1f%s%x1f%an%x1f%ct' 2>/dev/null; true`,
    )
    if (r.code === 3) throw new ProjectError(404, `${p.dir} doesn’t exist any more.`)
    if (r.stdout.startsWith('NOGIT')) return none
    const section = (name: string) => {
      // the log is last and its subjects can hold anything, so it runs to the end
      const m = name === 'log' ? /@@log\n([\s\S]*)$/.exec(r.stdout) : new RegExp(`@@${name}\\n([\\s\\S]*?)(?=\\n?@@|$)`).exec(r.stdout)
      return m ? m[1] : ''
    }
    const lines = (name: string) => section(name).split('\n').map((l) => l.trim()).filter(Boolean)
    const remote = section('remote').trim() || null
    let pr: GitStatus['pr'] = null
    try {
      const j = JSON.parse(section('pr').trim() || 'null') as GitStatus['pr']
      if (j?.url) pr = j
    } catch {
      /* no pull request, or no gh */
    }
    const web = webOf(remote)
    const gh = section('gh').trim()
    return {
      git: true,
      ...parseStatus(section('status')),
      remote,
      web,
      pr,
      log: parseLog(section('log'), new Set(lines('unpushed'))),
      branches: lines('branches'),
      defaultBranch: section('default').trim().replace(/^origin\//, '') || null,
      github: web && /github\.com/.test(web) ? (gh === 'ok' || gh === 'missing' ? gh : 'signed-out') : null,
      identity: !!section('who').trim(),
    }
  }

  /** Commit everything that changed (new files too) with this message. */
  async commit(id: string, message: string): Promise<string> {
    const p = this.get(id)
    const msg = message.trim()
    if (!msg) throw new ProjectError(400, 'Say what the commit is: write a message.')
    const r = await this.ctx.ssh.exec(
      `cd ${sh(p.dir)} || exit 3; git config user.email >/dev/null || exit 4; git add -A && { git diff --cached --quiet && exit 5; git commit -q -F - && git log -1 --format='%h %s'; }`,
      { input: msg, timeoutMs: 60_000 },
    )
    if (r.code === 3) throw new ProjectError(404, `${p.dir} doesn’t exist any more.`)
    if (r.code === 4) throw new ProjectError(409, 'git doesn’t know who you are yet: fill in your name and email above the commit button, then commit again.')
    if (r.code === 5) throw new ProjectError(409, 'Nothing changed since the last commit.')
    const said = (r.stdout + r.stderr).trim()
    if (r.code !== 0) throw new ProjectError(409, `Couldn’t commit: ${said.split('\n').slice(-3).join(' ').slice(0, 400) || 'git failed'}`)
    return `Committed ${said.split('\n').pop()}`
  }

  /** Who commits, for every project of this user (git config --global user.name / user.email). */
  async setIdentity(name: string, email: string): Promise<string> {
    const n = name.trim()
    const e = email.trim()
    if (!n || /[\n<>]/.test(n)) throw new ProjectError(400, 'Write your name.')
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(e)) throw new ProjectError(400, 'That isn’t an email address.')
    const r = await this.ctx.ssh.exec(`git config --global user.name ${sh(n)} && git config --global user.email ${sh(e)}`, { timeoutMs: 15_000 })
    if (r.code !== 0) throw new ProjectError(409, `Couldn’t save it: ${(r.stdout + r.stderr).trim().slice(0, 300) || 'git failed'}`)
    return `Commits are now by ${n} <${e}>.`
  }

  /**
   * Send this branch's commits to origin (a new branch is pushed and linked); never asks for a password.
   * With `noreply`, first switch git to the GitHub no-reply address (from gh) and re-sign the commits
   * not pushed yet with it: the fix for GitHub refusing a private email (GH007).
   */
  async push(id: string, opts: { noreply?: boolean } = {}): Promise<string> {
    const p = this.get(id)
    let note = ''
    if (opts.noreply) note = await this.useNoreply(p.dir)
    const r = await this.ctx.ssh.exec(`cd ${sh(p.dir)} || exit 3; ${PUSH}`, { timeoutMs: 120_000 })
    if (r.code === 3) throw new ProjectError(404, `${p.dir} doesn’t exist any more.`)
    const said = (r.stdout + r.stderr).trim()
    if (r.code !== 0) {
      if (privateEmail(said))
        throw new ProjectError(
          422,
          'GitHub refused the push: the commits carry your private email address, and your GitHub settings block publishing it. Use your GitHub no-reply address for them (below), or allow it at github.com/settings/emails.',
        )
      if (authFailed(said)) throw new ProjectError(401, 'The remote wants you to sign in. For GitHub: Connect GitHub (in this panel), then push again.')
      if (behindRemote(said)) throw new ProjectError(409, 'The remote has commits this copy doesn’t: get the latest first (↓), then push.')
      const why = said.match(/\[remote rejected\][^\n]*/)?.[0]
      throw new ProjectError(409, `Couldn’t push: ${why ?? (said.split('\n').slice(-3).join(' ').slice(0, 400) || 'git failed')}`)
    }
    return (note ? note + ' ' : '') + (/Everything up-to-date/.test(said) ? 'Nothing to push: the remote has it all.' : 'Pushed.')
  }

  /** git's identity → the GitHub no-reply address (for every project), and the commits not pushed yet re-signed with it. */
  private async useNoreply(dir: string): Promise<string> {
    const u = await this.ctx.ssh.exec(`gh api user --jq '"\\(.id)\\t\\(.login)\\t\\(.name // "")"' 2>&1`, { timeoutMs: 30_000 })
    const [uid, login, name] = u.stdout.trim().split('\t')
    const id = identityOf({ id: Number(uid), login, name })
    if (u.code !== 0 || !id || !/^\d+$/.test(uid ?? '')) throw new ProjectError(401, 'Couldn’t ask GitHub for your no-reply address: Connect GitHub (in this panel) first.')
    await this.setIdentity(id.name, id.email)
    // a project-only identity would win over the global one: switch that too
    const local = `if git config --local user.email >/dev/null; then git config --local user.name ${sh(id.name)} && git config --local user.email ${sh(id.email)}; fi`
    const r = await this.ctx.ssh.exec(`cd ${sh(dir)} || exit 3; ${local}; ${REAUTHOR}`, { timeoutMs: 120_000 })
    if (r.code === 6) return `Commits are now by ${id.name} <${id.email}>.`
    if (r.code !== 0) throw new ProjectError(409, `Couldn’t re-sign the commits: ${(r.stdout + r.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300) || 'git failed'}`)
    return `Commits are now by ${id.name} <${id.email}>, and the ones not pushed yet use it.`
  }

  /** Go to a branch, or make a new one from here (changes not committed come along). */
  async switchBranch(id: string, name: string, create: boolean): Promise<string> {
    const p = this.get(id)
    const b = name.trim()
    if (!b || b.startsWith('-')) throw new ProjectError(400, 'That isn’t a branch name.')
    const r = await this.ctx.ssh.exec(
      `cd ${sh(p.dir)} || exit 3; git check-ref-format --branch ${sh(b)} >/dev/null 2>&1 || exit 4; git switch ${create ? '-c ' : ''}${sh(b)} 2>&1`,
      { timeoutMs: 60_000 },
    )
    if (r.code === 3) throw new ProjectError(404, `${p.dir} doesn’t exist any more.`)
    if (r.code === 4) throw new ProjectError(400, `“${b}” can’t be a branch name (no spaces, ~ ^ : ? * [ or ..).`)
    const said = (r.stdout + r.stderr).trim()
    if (r.code !== 0) throw new ProjectError(409, said.includes('already exists') ? `There’s already a branch “${b}”.` : `Couldn’t switch: ${said.split('\n').slice(-3).join(' ').slice(0, 400) || 'git failed'}`)
    return create ? `On a new branch, ${b}.` : `On ${b}.`
  }

  async diff(id: string, rel: string): Promise<string> {
    const p = this.get(id)
    const f = path.posix.normalize('/' + rel).slice(1)
    const r = await this.ctx.ssh.exec(
      `cd ${sh(p.dir)} && if git ls-files --error-unmatch -- ${sh(f)} >/dev/null 2>&1; then git diff HEAD --no-color -- ${sh(f)}; else git diff --no-color --no-index -- /dev/null ${sh(f)}; fi; true`,
    )
    return r.stdout.length > MAX_DIFF ? r.stdout.slice(0, MAX_DIFF) + '\n…(the rest of the diff was left out)\n' : r.stdout
  }

  // ---- terminal tabs (tmux sessions) ------------------------------------------

  private prefix(p: Project) {
    return `rn-${slug(p.name)}-`
  }

  async sessions(id: string): Promise<{ name: string; label: string; windows: number; attached: boolean; created: number }[]> {
    const p = this.get(id)
    const r = await this.ctx.ssh.exec(`command -v tmux >/dev/null || exit 42; tmux list-sessions -F '#{session_name}|#{session_windows}|#{session_attached}|#{session_created}' 2>/dev/null; true`)
    if (r.code === 42) return []
    return r.stdout
      .split('\n')
      .map((l) => l.split('|'))
      .filter(([name]) => name?.startsWith(this.prefix(p)))
      .map(([name, windows, attached, created]) => ({ name, label: name.slice(this.prefix(p).length), windows: Number(windows) || 1, attached: Number(attached) > 0, created: Number(created) * 1000 }))
      .sort((a, b) => a.created - b.created)
  }

  async hasTmux(): Promise<boolean> {
    return (await this.ctx.ssh.exec('command -v tmux >/dev/null')).code === 0
  }

  /** The full tmux session name of a tab's label in this project (as terminalCommand names it). */
  sessionName(id: string, label: string): string {
    return this.prefix(this.get(id)) + (slug(label) || '1')
  }

  /** Get what's new from the project's remote: only a fast-forward (never a merge), and never asking for a password. */
  async pull(id: string): Promise<string> {
    const p = this.get(id)
    const r = await this.ctx.ssh.exec(`cd ${sh(p.dir)} || exit 3; ${PULL}`, { timeoutMs: 90_000 })
    if (r.code === 3) throw new ProjectError(404, `${p.dir} doesn’t exist any more.`)
    const said = (r.stdout + r.stderr).trim()
    if (r.code !== 0) throw new ProjectError(409, said.includes('no tracking') || said.includes('no upstream') ? 'This branch isn’t linked to a remote branch, so there’s nothing to get.' : `Couldn’t get the latest: ${said.split('\n').slice(-3).join(' ').slice(0, 400) || 'git failed'}`)
    return said.split('\n').pop() || 'Up to date.'
  }

  /**
   * The command a terminal tab runs: the project's tmux session (made if new), or a shell in its folder without tmux.
   * tmux's mouse mode is on so scrolling scrolls its history (without it, tmux's screen has no scrollback and the
   * terminal turns a scroll into arrow keys, typed into the shell).
   */
  terminalCommand(id: string, label: unknown): { command: string; name: string } {
    const p = this.get(id)
    const l = slug(String(label ?? '')) || '1'
    const name = this.prefix(p) + l
    const command = `bash -lc ${sh(`cd ${sh(p.dir)} 2>/dev/null || cd; if command -v tmux >/dev/null; then exec tmux new-session -A -s ${sh(name)} -c ${sh(p.dir)} \\; set-option -q mouse on; else exec "\${SHELL:-bash}" -l; fi`)}`
    return { command, name }
  }

  async killSession(id: string, name: string) {
    const p = this.get(id)
    if (!name.startsWith(this.prefix(p))) throw new ProjectError(400, 'Not one of this project’s sessions.')
    await this.ctx.ssh.exec(`tmux kill-session -t ${sh(name)} 2>/dev/null; true`)
  }
}

/** How much of the memory note each session starts with (~1,500 tokens). */
const MEMORY_CHARS = 6_000

/** The memory note's newest entries that fit in max characters, cut between entries (lines starting "- " or "## "), with its heading kept. */
export function recentMemory(md: string, max: number): string {
  if (md.length <= max) return md
  const lines = md.split('\n')
  const firstEntry = lines.findIndex((l) => /^(- |## )/.test(l))
  const head = (firstEntry > 0 ? lines.slice(0, firstEntry) : []).join('\n').trim()
  const kept: string[] = []
  let size = 0
  for (let i = lines.length - 1; i >= Math.max(firstEntry, 0); i--) {
    size += lines[i].length + 1
    if (size > max && kept.length) {
      // start at an entry, not in the middle of one
      while (kept.length && !/^(- |## )/.test(kept[0])) kept.shift()
      break
    }
    kept.unshift(lines[i])
  }
  if (!kept.length) kept.push(md.slice(-max))
  return `${head ? head + '\n\n' : ''}…(older entries left out: read_note has them all)\n\n${kept.join('\n').trim()}`
}
