import type http from 'node:http'
import fs from 'node:fs'
import * as Y from 'yjs'
import {
  AI_STATUS_LABELS,
  WORKSPACE_DOC,
  createNote,
  effectiveFolderId,
  findAiTasks,
  folderRules,
  getContent,
  getStrokes,
  listFolders,
  noteDocName,
  noteToMarkdown,
  readAiTask,
  setAiAttrs,
  type AiStatus,
  type AiTask,
  type FolderData,
  type NoteData,
} from '@reconnotes/core'
import type { AgentKeyRow, AgentKeys } from './agentKeys'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import type { Notifier } from './notify'
import { renderDrawingPng } from './ai'
import { fitForAi } from './images'
import { markdownToNodes } from './importNotes'
import { snapshotNow } from './versions'
import { log } from './log'

/**
 * MCP: your notes for AI apps
 * ===========================
 *
 * The Model Context Protocol lets an AI app (Claude Code, Claude Desktop, any
 * MCP client) call tools another program offers. Reconnotes offers its notes
 * at `/mcp`: the app lists folders, searches and reads notes – pictures and
 * drawings as real images it can look at, and the text read from
 * handwriting, pictures and recordings – while it works on what you asked.
 *
 * Read only for now. Each app has its own key (agentKeys.ts) that sees only
 * the folders chosen for it.
 *
 * Transport: Streamable HTTP, stateless – each POST carries JSON-RPC and gets
 * a JSON answer (no server-sent stream is needed: nothing here runs long).
 * Clients that only speak stdio use the small bridge at `/mcp/bridge.mjs`.
 */

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MAX_IMAGES = 12
const MAX_TEXT = 200_000
const MAX_BODY = 4 * 1024 * 1024

interface Ctx {
  store: Store
  sync: SyncEngine
  keys: AgentKeys
  version: string
  notifier?: Notifier
}

/** how long a claim holds without word from the agent */
export const LEASE_MS = 30 * 60_000

type Json = Record<string, unknown>
type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
interface RpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Json
}

class ToolError extends Error {}

// ---------------------------------------------------------------------------
// What a key may see

interface View {
  key: AgentKeyRow
  /** folders it can see, each with the path it's shown under */
  folders: Map<string, { folder: FolderData; path: string }>
  /** may it read this note */
  canRead: (n: NoteData) => boolean
  meta: Map<string, NoteData>
  liveFolders: Set<string>
}

export function viewFor(sync: SyncEngine, key: AgentKeyRow): View {
  const ws = sync.getDoc(WORKSPACE_DOC)
  const all = ws ? listFolders(ws).filter((f) => !f.trashedAt) : []
  const byId = new Map(all.map((f) => [f.id, f]))
  const rules = folderRules(all)
  const live = new Set(rules.keys())
  // chosen folders and everything inside them; never a password-protected one
  const allowed = new Set<string>()
  if (key.all) {
    for (const f of all) if (!rules.get(f.id)?.lockedBy && !rules.get(f.id)?.noSearch) allowed.add(f.id)
  } else {
    const chosen = new Set(key.folders.filter((id) => byId.has(id)))
    for (const f of all) {
      if (rules.get(f.id)?.lockedBy) continue
      const seen = new Set<string>()
      for (let cur: FolderData | undefined = f; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
        seen.add(cur.id)
        if (chosen.has(cur.id)) {
          allowed.add(f.id)
          break
        }
      }
    }
  }
  // each folder's path, made only of folders it may see (a parent's name stays private)
  const folders = new Map<string, { folder: FolderData; path: string }>()
  for (const id of allowed) {
    const parts: string[] = []
    const seen = new Set<string>()
    for (let cur: FolderData | undefined = byId.get(id); cur && allowed.has(cur.id) && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      seen.add(cur.id)
      parts.unshift(cur.name || 'Untitled folder')
    }
    folders.set(id, { folder: byId.get(id)!, path: parts.join(' / ') })
  }
  const meta = sync.noteMeta()
  const canRead = (n: NoteData) => {
    if (n.trashedAt || n.template) return false
    const f = effectiveFolderId(n, live)
    if (!f) return key.all
    return allowed.has(f)
  }
  return { key, folders, canRead, meta, liveFolders: live }
}

const day = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ')

function folderOf(v: View, n: NoteData): string {
  const f = effectiveFolderId(n, v.liveFolders)
  return f ? (v.folders.get(f)?.path ?? '') : 'Notes (no folder)'
}

/** A folder given by id, name or path ("Projects / Reconnotes"). */
function findFolder(v: View, ref: unknown): string | null {
  const s = String(ref ?? '').trim()
  if (!s) return null
  if (v.folders.has(s)) return s
  const norm = (x: string) => x.toLowerCase().replace(/\s*\/\s*/g, '/').trim()
  const want = norm(s)
  const exact = [...v.folders].filter(([, f]) => norm(f.path) === want)
  if (exact.length === 1) return exact[0][0]
  const byName = [...v.folders].filter(([, f]) => norm(f.folder.name) === want || norm(f.path).endsWith('/' + want))
  if (byName.length === 1) return byName[0][0]
  if (byName.length > 1) throw new ToolError(`More than one folder is called “${s}”: ${byName.map(([, f]) => f.path).join('; ')}. Give the whole path or the id.`)
  throw new ToolError(`No folder “${s}” that this app can see. list_folders shows them.`)
}

/** Folders inside a folder (and itself). */
function within(v: View, folderId: string): Set<string> {
  const out = new Set([folderId])
  let grew = true
  while (grew) {
    grew = false
    for (const [id, f] of v.folders) if (f.folder.parentId && out.has(f.folder.parentId) && !out.has(id)) (out.add(id), (grew = true))
  }
  return out
}

/** A note given by id or title. */
function findNote(v: View, ref: unknown): NoteData {
  const s = String(ref ?? '').trim()
  if (!s) throw new ToolError('Say which note: its id or its title.')
  const byId = v.meta.get(s)
  if (byId && v.canRead(byId)) return byId
  const readable = [...v.meta.values()].filter(v.canRead)
  const lower = s.toLowerCase()
  const exact = readable.filter((n) => n.title.trim().toLowerCase() === lower)
  const pick = exact.length ? exact : readable.filter((n) => n.title.toLowerCase().includes(lower))
  if (pick.length === 1) return pick[0]
  if (pick.length > 1) {
    pick.sort((a, b) => b.updatedAt - a.updatedAt)
    if (exact.length) return pick[0] // the same title twice: the newest
    throw new ToolError(`Several notes match “${s}”:\n${pick.slice(0, 15).map((n) => `- ${n.title} (id: ${n.id}, in ${folderOf(v, n)})`).join('\n')}\nUse the id.`)
  }
  throw new ToolError(`No note “${s}” that this app can see. Try search_notes.`)
}

// ---------------------------------------------------------------------------
// Tools

const TOOLS = [
  {
    name: 'list_folders',
    title: 'List folders',
    description: 'The folders of the Reconnotes notes this app may see, with their ids and how many notes each holds.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_notes',
    title: 'List notes',
    description: 'Notes in a folder (and its subfolders), most recently edited first – or across every folder this app may see. Gives each note’s title, id, folder, last edit and tags.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'A folder id, name or path ("Projects / Website"). Leave out for all.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'search_notes',
    title: 'Search notes',
    description:
      'Search the notes: typed text, handwriting, text in pictures and PDFs, and recording transcripts. Forgives typos, and also finds notes about the same thing in other words when the server has an embedding model. Returns titles, ids, folders and the matching passage.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for.' },
        folder: { type: 'string', description: 'Only this folder (id, name or path) and its subfolders.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_note',
    title: 'Read a note',
    description:
      'A whole note as Markdown: checklists and to-dos ("- [ ]" / "- [x]"), tables, links, due dates, the text read from its handwriting, pictures and recordings – and its pictures and drawings as images to look at.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The note’s id (from list_notes or search_notes) or its title.' },
        images: { type: 'boolean', default: true, description: 'Include the pictures and drawings as images (up to 12).' },
      },
      required: ['note'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

const TASK_REF = { type: 'string', description: 'The task id, like "notexyz:abc123" (from list_tasks or read_note).' }
const LIST_TASKS = {
  name: 'list_tasks',
  title: 'List tasks for AI',
  description:
    'To-do items the user handed to AI ("Ready for AI"), across the notes this app may see. By default the ones waiting to be picked up (and any you are working on). Each has a task id, its note and folder. Read the note (read_note) for the context around an item.',
  inputSchema: {
    type: 'object',
    properties: {
      folder: { type: 'string', description: 'Only this folder (id, name or path) and its subfolders.' },
      status: { type: 'string', enum: ['open', 'ready', 'working', 'question', 'done', 'dropped', 'all'], default: 'open', description: 'open = ready to pick up, plus your own in progress.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
}
const TASK_TOOLS = [
  {
    name: 'claim_task',
    title: 'Claim a task',
    description:
      'Start work on a task that is Ready for AI: it shows as "AI working" with your name in the user’s note, and nobody else can take it. The claim lasts 30 minutes – call update_task to say how it’s going and keep it. Returns the item with what’s nested under it.',
    inputSchema: { type: 'object', properties: { task: TASK_REF }, required: ['task'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'update_task',
    title: 'Report progress',
    description: 'Say how a task you claimed is going (one short line, shown to the user) and keep the claim for another 30 minutes.',
    inputSchema: { type: 'object', properties: { task: TASK_REF, progress: { type: 'string', description: 'One short line, e.g. "Tests written, fixing the Safari case".' } }, required: ['task', 'progress'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'complete_task',
    title: 'Finish a task',
    description:
      'Mark a task you claimed as done: it is ticked, and your summary goes under the item in the user’s note. Put a longer write-up (Markdown: what you changed, links, a pull request…) in details: it becomes a result note, linked from the item.',
    inputSchema: {
      type: 'object',
      properties: {
        task: TASK_REF,
        summary: { type: 'string', description: 'One or two sentences: what was done.' },
        details: { type: 'string', description: 'Optional, Markdown: the full result, as a note of its own.' },
      },
      required: ['task', 'summary'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'drop_task',
    title: 'Drop a task',
    description: 'Give up on a task you claimed (it can’t or shouldn’t be done), with the reason, which goes under the item. The user can make it ready again.',
    inputSchema: { type: 'object', properties: { task: TASK_REF, reason: { type: 'string' } }, required: ['task', 'reason'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'ask_user',
    title: 'Ask the user',
    description:
      'You need something from the user before going on: your question goes under the item and the task waits ("AI has a question"). Once they answer in the note, they make it ready again and it can be claimed afresh.',
    inputSchema: { type: 'object', properties: { task: TASK_REF, question: { type: 'string' } }, required: ['task', 'question'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
]
const toolsFor = (key: AgentKeyRow) => [...TOOLS, LIST_TASKS, ...(key.tasks ? TASK_TOOLS : [])]

const ago = (t: number | null, now = Date.now()) => {
  if (!t) return ''
  const m = Math.round((now - t) / 60_000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : day(t)
}
function taskState(t: AiTask): string {
  if (t.stale) return `ready (${t.by ?? 'an agent'} stopped working on it)`
  if (t.status === 'working') return `working – ${t.by ?? 'an agent'}, since ${ago(t.at)}${t.note ? `: ${t.note}` : ''}`
  if (t.status === 'done' || t.status === 'dropped') return `${t.status}${t.by ? ` by ${t.by}` : ''}`
  if (t.status === 'question') return `waiting for the user's answer${t.by ? ` (${t.by} asked)` : ''}`
  return 'ready'
}

/** Find a task and change it, in one step (no other claim can slip in between). */
async function changeTask(ctx: Ctx, v: View, ref: unknown, fn: (t: AiTask, doc: Y.Doc, n: NoteData) => string, before?: string): Promise<string> {
  const m = /^([a-z0-9]{8,64}):([a-z0-9]{6,64})$/.exec(String(ref ?? '').trim())
  if (!m) throw new ToolError('Give the task id as list_tasks shows it, like "notexyz:abc123".')
  const [, noteId, aiId] = m
  const n = v.meta.get(noteId)
  if (!n || !v.canRead(n)) throw new ToolError('No such task that this app can see.')
  const name = noteDocName(noteId)
  if (before) {
    // what the note was like before the agent wrote in it: in its version history
    const d = ctx.sync.getDoc(name)
    if (d) snapshotNow(ctx.store, name, d, before)
  }
  let out = ''
  let err: unknown = null
  await ctx.sync.change(name, (doc) => {
    const t = findAiTasks(doc).find((x) => x.id === aiId)
    if (!t) return void (err = new ToolError('That task is gone: the item was deleted, or the user took it back from AI.'))
    try {
      out = fn(t, doc, n)
    } catch (e) {
      err = e
    }
  })
  if (err) throw err
  return out
}

/** Paragraphs (from Markdown) to put under an item. */
function resultBlocks(md: string, link?: { id: string; title: string }): Y.XmlElement[] {
  const text = md.trim().slice(0, 4000) + (link ? ` → [[${link.title}]]` : '')
  return markdownToNodes(text, { attach: () => null, noteFor: (t) => (link && t === link.title ? link.id : null) })
    .filter((b) => b.nodeName === 'paragraph')
    .slice(0, 4)
}
const itemLine = (t: AiTask) => (t.text.length > 80 ? t.text.slice(0, 79) + '…' : t.text) || 'a to-do'

async function callTaskTool(ctx: Ctx, v: View, key: AgentKeyRow, name: string, args: Json): Promise<Content[] | null> {
  const mine = (t: AiTask) => t.status === 'working' && t.key === key.id
  const now = Date.now()
  switch (name) {
    case 'list_tasks': {
      const fid = findFolder(v, args.folder)
      const inside = fid ? within(v, fid) : null
      const want = String(args.status ?? 'open') as AiStatus | 'open' | 'all'
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 30))
      const rows: string[] = []
      let total = 0
      const notes = [...v.meta.values()].filter((n) => v.canRead(n) && (!inside || inside.has(effectiveFolderId(n, v.liveFolders) ?? ''))).sort((a, b) => b.updatedAt - a.updatedAt)
      for (const n of notes) {
        const doc = ctx.sync.getDoc(noteDocName(n.id))
        if (!doc) continue
        for (const t of findAiTasks(doc, now)) {
          const ok =
            want === 'all' ||
            (want === 'open' ? t.status === 'ready' || t.stale || mine(t) : want === 'ready' ? t.status === 'ready' || t.stale : t.status === want && !(want === 'working' && t.stale))
          if (!ok) continue
          total++
          if (rows.length >= limit) continue
          rows.push(`- ${n.id}:${t.id} – ${t.checked ? '[x] ' : ''}${t.text || '(empty item)'}\n  in “${n.title || 'Untitled'}” (${folderOf(v, n)}) · ${mine(t) ? `you're working on it${t.note ? `: ${t.note}` : ''}` : taskState(t)}`)
        }
      }
      if (!rows.length) return [{ type: 'text', text: want === 'open' ? 'No tasks are waiting. The user marks to-do items “Ready for AI” in Reconnotes.' : 'No tasks like that.' }]
      const how = key.tasks ? '' : '\n\n(This app may only read: it can’t claim tasks. The user can allow it in Settings › AI agents › AI apps.)'
      return [{ type: 'text', text: rows.join('\n') + (total > rows.length ? `\n\n…and ${total - rows.length} more.` : '') + how }]
    }
    case 'claim_task': {
      const text = await changeTask(ctx, v, args.task, (t, _doc, n) => {
        if (mine(t)) {
          setAiAttrs(t.el, { lease: now + LEASE_MS })
          return `You already have this task (claim renewed).`
        }
        if (t.status === 'working' && !t.stale) throw new ToolError(`${t.by ?? 'Another agent'} is working on this task.`)
        if (t.status !== 'ready' && !t.stale) throw new ToolError(`This task is ${taskState(t)} – only tasks marked Ready for AI can be claimed.`)
        setAiAttrs(t.el, { status: 'working', by: key.name, key: key.id, at: now, lease: now + LEASE_MS, note: null })
        return [
          `Claimed. In “${n.title || 'Untitled'}” (${folderOf(v, n)}), the item reads:`,
          ``,
          `- [ ] ${t.text}`,
          ...t.details.map((d) => `  ${d}`),
          ``,
          `read_note("${n.id}") shows the whole note. When you're done: complete_task – or drop_task, or ask_user if you need something. update_task keeps your claim past 30 minutes.`,
        ].join('\n')
      })
      return [{ type: 'text', text }]
    }
    case 'update_task': {
      const progress = String(args.progress ?? '').trim().slice(0, 200)
      const text = await changeTask(ctx, v, args.task, (t) => {
        if (!mine(t)) throw new ToolError('You aren’t working on this task: claim it first.')
        setAiAttrs(t.el, { note: progress || null, lease: now + LEASE_MS })
        return 'Noted; your claim holds for another 30 minutes.'
      })
      return [{ type: 'text', text }]
    }
    case 'complete_task':
    case 'drop_task':
    case 'ask_user': {
      const words = String((name === 'complete_task' ? args.summary : name === 'drop_task' ? args.reason : args.question) ?? '').trim()
      if (!words) throw new ToolError(name === 'complete_task' ? 'Give a short summary of what was done.' : name === 'drop_task' ? 'Say why it’s dropped.' : 'Ask your question.')
      const details = name === 'complete_task' ? String(args.details ?? '').trim() : ''
      // the result note first (in the same folder), linked from the item
      let link: { id: string; title: string } | undefined
      const ref = /^([a-z0-9]{8,64}):/.exec(String(args.task ?? ''))?.[1]
      const where = ref ? v.meta.get(ref) : undefined
      let item = ''
      const status: AiStatus = name === 'complete_task' ? 'done' : name === 'drop_task' ? 'dropped' : 'question'
      const result = await changeTask(
        ctx,
        v,
        args.task,
        (t, _doc, n) => {
          // its own claim, or (free) one it never had to claim for a question / drop
          if (!mine(t) && !(t.status === 'working' && t.stale && t.key === key.id)) throw new ToolError('You aren’t working on this task: claim it first.')
          item = itemLine(t)
          return n.id
        },
        `Before ${key.name} wrote in it`,
      )
      if (details && where) {
        const title = `Result: ${item}`.slice(0, 120)
        let id = ''
        await ctx.sync.change(WORKSPACE_DOC, (ws) => void (id = createNote(ws, { title, folderId: where.folderId })))
        await ctx.sync.change(noteDocName(id), (doc) => {
          const head = markdownToNodes(`# ${title}`, { attach: () => null, noteFor: () => null })
          const body = markdownToNodes(`${details.slice(0, 200_000)}\n\n*Written by ${key.name} for* [[${where.title || 'Untitled'}]]`, {
            attach: () => null,
            noteFor: (t) => (t === (where.title || 'Untitled') ? where.id : null),
          })
          getContent(doc).insert(0, [...head, ...body])
        })
        link = { id, title }
      }
      const mark = name === 'complete_task' ? '✅' : name === 'drop_task' ? '🚫 Dropped:' : '❓'
      await changeTask(ctx, v, args.task, (t) => {
        if (!mine(t) && !(t.status === 'working' && t.stale && t.key === key.id)) throw new ToolError('You aren’t working on this task any more.')
        setAiAttrs(t.el, { status, at: Date.now(), lease: null, note: null, by: key.name, key: key.id })
        if (status === 'done') t.el.setAttribute('checked', true as unknown as string)
        t.el.push(resultBlocks(`${mark} ${words}`, link))
        return ''
      })
      ctx.notifier?.aiTask(
        {
          title: status === 'done' ? `Done: ${item}` : status === 'dropped' ? `Dropped: ${item}` : `${key.name} has a question`,
          message: (status === 'question' ? `${item}: ${words}` : words).slice(0, 400),
          link: `reconnotes://open?note=${result}`,
          failed: false,
        },
        result,
      )
      return [
        {
          type: 'text',
          text:
            status === 'done'
              ? `Done – the item is ticked, with your summary under it${link ? ` and a link to the result note “${link.title}” (id: ${link.id})` : ''}.`
              : status === 'dropped'
                ? 'Dropped – your reason is under the item.'
                : 'Asked – your question is under the item, and the task waits for the user. Look again later with list_tasks.',
        },
      ]
    }
  }
  return null
}

async function callTool(ctx: Ctx, key: AgentKeyRow, name: string, args: Json): Promise<Content[]> {
  const v = viewFor(ctx.sync, key)
  if (name === 'list_tasks' || (key.tasks && TASK_TOOLS.some((t) => t.name === name))) {
    const r = await callTaskTool(ctx, v, key, name, args)
    if (r) return r
  }
  const num = (x: unknown, d: number, max: number) => Math.max(0, Math.min(max, Number.isFinite(Number(x)) ? Math.floor(Number(x)) : d))
  switch (name) {
    case 'list_folders': {
      const count = new Map<string, number>()
      let loose = 0
      for (const n of v.meta.values()) {
        if (!v.canRead(n)) continue
        const f = effectiveFolderId(n, v.liveFolders)
        if (f) count.set(f, (count.get(f) ?? 0) + 1)
        else loose++
      }
      const rows = [...v.folders].sort((a, b) => a[1].path.localeCompare(b[1].path)).map(([id, f]) => `- ${f.path} (id: ${id}) – ${count.get(id) ?? 0} note${count.get(id) === 1 ? '' : 's'}`)
      if (key.all && loose) rows.push(`- Notes in no folder – ${loose}`)
      return [{ type: 'text', text: rows.length ? rows.join('\n') : 'No folders are shared with this app yet. In Reconnotes: Settings › AI apps.' }]
    }
    case 'list_notes': {
      const fid = findFolder(v, args.folder)
      const inside = fid ? within(v, fid) : null
      const notes = [...v.meta.values()]
        .filter((n) => v.canRead(n) && (!inside || inside.has(effectiveFolderId(n, v.liveFolders) ?? '')))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
      const offset = num(args.offset, 0, 100_000)
      const limit = num(args.limit, 50, 200) || 50
      const page = notes.slice(offset, offset + limit)
      if (!page.length) return [{ type: 'text', text: notes.length ? 'No more notes.' : 'No notes here.' }]
      const lines = page.map((n) => `- ${n.title || 'Untitled'} (id: ${n.id}) – ${folderOf(v, n)}, edited ${day(n.updatedAt)}${n.pinned ? ', pinned' : ''}${n.tags.length ? ` #${n.tags.join(' #')}` : ''}`)
      const more = notes.length > offset + page.length ? `\n\n${notes.length - offset - page.length} more: use offset ${offset + page.length}.` : ''
      return [{ type: 'text', text: lines.join('\n') + more }]
    }
    case 'search_notes': {
      const q = String(args.query ?? '').trim()
      if (!q) throw new ToolError('Say what to look for.')
      const fid = findFolder(v, args.folder)
      const inside = fid ? within(v, fid) : null
      const ok = (id: string) => {
        const n = v.meta.get(id)
        return Boolean(n && v.canRead(n) && (!inside || inside.has(effectiveFolderId(n, v.liveFolders) ?? '')))
      }
      const limit = num(args.limit, 15, 50) || 15
      const hits: { id: string; snippet: string; meaning?: boolean }[] = []
      const seen = new Set<string>()
      for (const h of ctx.store.search(q, 500)) {
        if (hits.length >= limit) break
        if (seen.has(h.noteId) || !ok(h.noteId)) continue
        seen.add(h.noteId)
        hits.push({ id: h.noteId, snippet: h.snippet.replace(/\[\[|\]\]/g, '**') })
      }
      if (hits.length < limit && ctx.sync.meaning?.available && q.length >= 3) {
        for (const h of await ctx.sync.meaning.search(q, 200)) {
          if (hits.length >= limit) break
          if (seen.has(h.noteId) || !ok(h.noteId)) continue
          seen.add(h.noteId)
          hits.push({ id: h.noteId, snippet: h.passage.replace(/\s+/g, ' ').slice(0, 220), meaning: true })
        }
      }
      if (!hits.length) return [{ type: 'text', text: `Nothing found for “${q}”.` }]
      const text = hits
        .map((h) => {
          const n = v.meta.get(h.id)!
          return `- ${n.title || 'Untitled'} (id: ${n.id}) – ${folderOf(v, n)}, edited ${day(n.updatedAt)}${h.meaning ? ' [similar meaning]' : ''}\n  ${h.snippet}`
        })
        .join('\n')
      return [{ type: 'text', text }]
    }
    case 'read_note': {
      const n = findNote(v, args.note)
      const doc = ctx.sync.getDoc(noteDocName(n.id))
      if (!doc) throw new ToolError('That note couldn’t be opened.')
      const withImages = args.images !== false
      const images: Content[] = []
      const shown = new Map<string, number>()
      // pictures and drawings in the order they appear
      const order: { kind: 'image' | 'drawing'; id: string }[] = []
      const walk = (el: Y.XmlElement | Y.XmlFragment) => {
        for (const c of el.toArray()) {
          if (!(c instanceof Y.XmlElement)) continue
          if (c.nodeName === 'image' && c.getAttribute('attachmentId')) order.push({ kind: 'image', id: c.getAttribute('attachmentId') as string })
          else if (c.nodeName === 'drawing' && c.getAttribute('drawingId')) order.push({ kind: 'drawing', id: c.getAttribute('drawingId') as string })
          walk(c)
        }
      }
      walk(getContent(doc))
      let skipped = 0
      if (withImages) {
        for (const o of order) {
          if (shown.has(o.id)) continue
          if (images.length >= MAX_IMAGES) {
            skipped++
            continue
          }
          let pic: { data: Buffer; mime: string } | null = null
          if (o.kind === 'drawing') {
            const png = renderDrawingPng(getStrokes(doc, o.id).toArray())
            pic = png ? { data: png, mime: 'image/png' } : null
          } else {
            const att = ctx.store.getAttachment(o.id)
            if (att && ctx.store.hasBlob(o.id) && /^image\/(png|jpeg|gif|webp)$/.test(att.mime)) pic = fitForAi(fs.readFileSync(ctx.store.blobPath(o.id)), att.mime, 1568)
          }
          if (!pic) continue
          shown.set(o.id, images.length + 1)
          images.push({ type: 'image', data: pic.data.toString('base64'), mimeType: pic.mime })
        }
      }
      const attName = (id: string) => ctx.store.getAttachment(id)?.name || ''
      let md = noteToMarkdown(doc, {
        attachmentText: true,
        aiTasks: (item) => {
          const t = readAiTask(item)
          return t ? `  ⟨AI task ${n.id}:${t.id} · ${taskState(t)}⟩` : ''
        },
        attachmentUrl: (id) => (shown.has(id) ? `#image-${shown.get(id)}` : `#${(attName(id) || 'attachment').replace(/[\s()]+/g, '-')}`),
        drawingPlaceholder: (id) => (shown.has(id) ? `![Drawing](#image-${shown.get(id)})` : ''),
      })
      if (md.length > MAX_TEXT) md = md.slice(0, MAX_TEXT) + '\n\n…(the rest of this long note was left out)'
      const head = [
        `# ${n.title || 'Untitled'}`,
        `id: ${n.id} · folder: ${folderOf(v, n)} · created ${day(n.createdAt)} · edited ${day(n.updatedAt)}${n.tags.length ? ` · tags: #${n.tags.join(' #')}` : ''}`,
        images.length ? `Its pictures and drawings follow as images, in order: #image-1 is the first.${skipped ? ` (${skipped} more not included.)` : ''}` : '',
      ]
        .filter(Boolean)
        .join('\n')
      return [{ type: 'text', text: `${head}\n\n---\n\n${md}` }, ...images]
    }
  }
  throw new ToolError(`No tool called “${name}”.`)
}

// ---------------------------------------------------------------------------
// The protocol

const INSTRUCTIONS = (key: AgentKeyRow) =>
  'Reconnotes is the user’s notes app. Use these tools to find and read their notes: list_folders to see what is shared, list_notes and search_notes to find notes, read_note for a whole note with its pictures. ' +
  'The user hands to-do items to AI by marking them “Ready for AI”; list_tasks shows them. ' +
  (key.tasks
    ? 'To work on one: claim_task, do the work, then complete_task (or drop_task, or ask_user when you need the user). Claim only what you will work on now; report progress with update_task on long tasks. Notes themselves are read only.'
    : 'This app may only read: it can’t claim or finish tasks.')

async function answer(ctx: Ctx, key: AgentKeyRow, msg: RpcRequest): Promise<Json | null> {
  const ok = (result: Json) => ({ jsonrpc: '2.0', id: msg.id ?? null, result })
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } })
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request')
  const notification = msg.id === undefined || msg.id === null
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '')
      ctx.keys.used(key.id, 'connect')
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'reconnotes', title: 'Reconnotes', version: ctx.version },
        instructions: INSTRUCTIONS(key),
      })
    }
    case 'ping':
      return notification ? null : ok({})
    case 'tools/list':
      return ok({ tools: toolsFor(key) })
    case 'tools/call': {
      const name = String(msg.params?.name ?? '')
      const args = (msg.params?.arguments ?? {}) as Json
      if (!toolsFor(key).some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`)
      ctx.keys.used(key.id, name)
      try {
        return ok({ content: await callTool(ctx, key, name, args) })
      } catch (e) {
        if (!(e instanceof ToolError)) log.warn(`mcp ${name}: ${(e as Error).message}`)
        return ok({ content: [{ type: 'text', text: (e as Error).message }], isError: true })
      }
    }
    case 'resources/list':
      return ok({ resources: [] })
    case 'prompts/list':
      return ok({ prompts: [] })
  }
  if (notification) return null // notifications/initialized, cancelled…
  return fail(-32601, `Method not found: ${msg.method}`)
}

const send = (res: http.ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

/** Serve `/mcp` (and the stdio bridge). Returns false for other paths. */
export async function serveMcp(ctx: Ctx, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname === '/mcp/bridge.mjs' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Disposition': 'attachment; filename="reconnotes-mcp.mjs"' })
    res.end(req.method === 'HEAD' ? undefined : BRIDGE)
    return true
  }
  if (url.pathname !== '/mcp') return false
  // a web page in a browser must not reach this (DNS rebinding): MCP clients send no Origin
  const origin = req.headers.origin
  if (origin && origin !== 'null') {
    let sameHost = false
    try {
      sameHost = new URL(origin).host === req.headers.host
    } catch {
      sameHost = false
    }
    if (!sameHost) {
      send(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Forbidden origin' } })
      return true
    }
  }
  const header = req.headers.authorization ?? ''
  const key = ctx.keys.check(header.startsWith('Bearer ') ? header.slice(7).trim() : '')
  if (!key) {
    send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'A Reconnotes key for AI apps is needed (Settings › AI apps).' } }, { 'WWW-Authenticate': 'Bearer realm="reconnotes"' })
    return true
  }
  if (req.method !== 'POST') {
    // no server-initiated stream: everything is answered in the POST
    send(res, 405, undefined, { Allow: 'POST' })
    return true
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > MAX_BODY) {
      send(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } })
      return true
    }
    chunks.push(c as Buffer)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return true
  }
  const batch = Array.isArray(body)
  const msgs = (batch ? body : [body]) as RpcRequest[]
  const replies = (await Promise.all(msgs.map((m) => answer(ctx, key, m)))).filter((r): r is Json => r !== null)
  if (!replies.length) send(res, 202)
  else send(res, 200, batch ? replies : replies[0])
  return true
}

/**
 * The stdio bridge, for MCP clients that start a program instead of calling
 * an address (Claude Desktop's config file): each line in is POSTed to the
 * server, each answer written out. Node 18+, nothing to install.
 *   node reconnotes-mcp.mjs https://notes.example.com <key>
 * (or RECONNOTES_URL / RECONNOTES_KEY). A private CA: NODE_EXTRA_CA_CERTS=ca.crt
 */
const BRIDGE = `#!/usr/bin/env node
// Reconnotes MCP bridge: stdio <-> your Reconnotes server's /mcp.
// Usage: node reconnotes-mcp.mjs <server address> <key>   (or RECONNOTES_URL, RECONNOTES_KEY)
import readline from 'node:readline'
const base = (process.argv[2] || process.env.RECONNOTES_URL || '').replace(/\\/+$/, '')
const key = process.argv[3] || process.env.RECONNOTES_KEY || ''
if (!base || !key) {
  console.error('Usage: node reconnotes-mcp.mjs <server address> <key>')
  process.exit(1)
}
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let pending = Promise.resolve()
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
  pending = pending.then(async () => {
    try {
      const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + key }, body: line })
      if (r.status === 202) return
      const text = await r.text()
      let body
      try { body = JSON.parse(text) } catch { body = null }
      if (body) return Array.isArray(body) ? body.forEach(out) : out(body)
      if (msg.id !== undefined && msg.id !== null) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Reconnotes answered ' + r.status + ': ' + text.slice(0, 200) } })
    } catch (e) {
      if (msg.id !== undefined && msg.id !== null) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Can\\'t reach Reconnotes at ' + base + ': ' + e.message } })
    }
  })
})
`
