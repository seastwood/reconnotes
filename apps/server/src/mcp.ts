import type http from 'node:http'
import fs from 'node:fs'
import * as Y from 'yjs'
import {
  AI_ATTRS,
  AI_STATUS_LABELS,
  WORKSPACE_DOC,
  YOUR_AI,
  YOUR_AI_NAME,
  createNote,
  moveNote,
  effectiveFolderId,
  findAiTasks,
  folderRules,
  getContent,
  getStrokes,
  listFolders,
  noteDocName,
  noteReadOnly,
  noteToMarkdown,
  plainOf,
  readAiTask,
  newId,
  setAiAttrs,
  messagesOf,
  takeNewMessages,
  storedRef,
  fullRef,
  type AiStatus,
  type Priority,
  type AiTask,
  type FolderData,
  type FolderRule,
  type NoteData,
} from '@reconnotes/core'
import type { AgentKeyRow, AgentKeys } from './agentKeys'
import type { Job, Jobs } from './jobs'
import { findModel, readModel, type Models3d } from './models3d'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import type { Notifier } from './notify'
import { renderDrawingPng } from './ai'
import { fitForAi } from './images'
import { TaskError, changeTask, refreshMeta, writeOutcome } from './aiTaskWrite'
import { markdownToNodes } from './importNotes'
import { snapshotNow } from './versions'
import { updateLine, type UpdateCheck } from './updates'
import { CONTEXT_TAG, allContext, contextFor, contextMarkdown } from './mcpContext'
import { TaskGraph, byPriority, forgetNote, type GraphItem } from './taskGraph'
import { itemName, taskBrief } from './taskBrief'
import type { YourAi } from './yourAi'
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
 * Notes are read only unless the app's key may write: then it can add to a
 * note or make a new one, in the folders it sees (a version is kept first, so
 * any change can be undone). An app may also work on to-dos marked Ready for
 * AI (when its key allows it), and use the AI on the user's own server
 * (yourAi.ts) for lookups, text jobs and simple tasks. Each app has its own
 * key (agentKeys.ts) that sees only the folders chosen for it. Notes tagged
 * #ai-context tell it what to know first (mcpContext.ts).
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
  /** the AI on the user's own server, when it has one */
  yourAi?: YourAi
  /** which version the server runs, and whether it's behind GitHub */
  updates?: UpdateCheck
  /** what Claude should know as a session starts in a project (projects.ts), for that project's key */
  projectContext?: (key: AgentKeyRow) => string | null
  /** 3D models in notes (models3d.ts) */
  models3d?: Models3d
  jobs?: Jobs
  /** who a project's key really is while one of its automations runs on your own model (automations.ts agentName) */
  agentName?: (keyId: string, ref: string) => string | null
}

/** how long a claim holds without word from the agent */
export const LEASE_MS = 30 * 60_000
/** how much a claimed task's brief may hold (characters, about 10k tokens) */
const BRIEF_CHARS = 40_000

type Json = Record<string, unknown>
type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
interface RpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Json
}

class ToolError extends TaskError {}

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
  rules: Map<string, FolderRule>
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
  return { key, folders, canRead, meta, liveFolders: live, rules }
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
  {
    name: 'get_context',
    title: 'Context for AI',
    description: `What the user wants AI apps to know before working in a folder: their notes tagged #${CONTEXT_TAG} (who they are, where a project's code lives, how they like things done). One in a folder applies inside it; one in no folder applies everywhere. Read it before working in a folder you haven't been told about; claim_task gives a task's own.`,
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'A folder id, name or path. Leave out (with no note) for every context note.' },
        note: { type: 'string', description: 'Or: the context for this note’s folder (id or title).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'recent_changes',
    title: 'What changed',
    description:
      'What changed since a time: notes made or edited, and to-dos for AI that were handed over, taken, answered or finished. Pick up where you left off without listing everything again; the answer ends with the time to pass next time.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'A time ("2026-12-10T09:00Z") or how long ago ("30m", "6h", "2d", "1w"). Default 24h.' },
        folder: { type: 'string', description: 'Only this folder (id, name or path) and its subfolders.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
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
    'To-do items the user handed to AI ("Ready for AI"), across the notes this app may see. By default the ones you can start now (and any you are working on), high priority first; a to-do that comes after others that aren’t finished waits ("blocked" shows those, and what they wait for). Each has a task id, its note and folder. claim_task gives the whole picture of one.',
  inputSchema: {
    type: 'object',
    properties: {
      folder: { type: 'string', description: 'Only this folder (id, name or path) and its subfolders.' },
      status: { type: 'string', enum: ['open', 'ready', 'blocked', 'working', 'question', 'done', 'dropped', 'all'], default: 'open', description: 'open = ready to start now, plus your own in progress; blocked = ready but waiting for other to-dos.' },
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
      'Start work on a task that is Ready for AI (and not waiting for other to-dos): it shows as "AI working" with your name in the user’s note, and nobody else can take it. The claim lasts 30 minutes – call update_task to say how it’s going and keep it. Returns its brief: the item with what’s nested under it, where it sits in its note, the to-dos it comes after and those waiting for it, the user’s context for its folder, the notes it links to and passages from related notes.',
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
  {
    name: 'create_task',
    title: 'File a new to-do',
    description:
      'Add a to-do to the user’s notes – for work you found that should be done but isn’t part of your task (a bug you noticed, a follow-up), or to split a task into steps. With found_while (your current task) it goes right after that one, linked to it; with under it becomes a step nested in that task; otherwise at the end of `note`. It is Ready for AI unless ready is false (then it’s a to-do for the user). Don’t file what you’ll do yourself now.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The to-do, one line.' },
        details: { type: 'string', description: 'Optional: what to know about it, as lines under it.' },
        found_while: { ...TASK_REF, description: 'The task you were working on when you found this (it goes after that one, in the same note).' },
        under: { ...TASK_REF, description: 'A task this is a step of: it goes nested inside it.' },
        note: { type: 'string', description: 'Or: the note (id or title) to add it to, at the end.' },
        after: { type: 'array', items: TASK_REF, description: 'Tasks that must be finished before this one can start.' },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
        ready: { type: 'boolean', default: true, description: 'Ready for AI (true) or a plain to-do for the user (false).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'link_tasks',
    title: 'Order tasks',
    description:
      'Say which to-dos a task comes after (it isn’t offered to agents until they’re ticked or done), and set its priority. `after` replaces what it waited for before ([] clears it). Any to-do can be one it comes after: give a task id, or a to-do’s exact text in the same note.',
    inputSchema: {
      type: 'object',
      properties: {
        task: TASK_REF,
        after: { type: 'array', items: { type: 'string' }, description: 'Task ids (or exact to-do text in the same note) it comes after.' },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
      },
      required: ['task'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
]
const HOME_AI_TOOLS = [
  {
    name: 'ask_home_ai',
    title: 'Ask the user’s own AI',
    description:
      'Ask the user’s own AI – the models on their Reconnotes server, usually self-hosted – a question about their notes. It searches and reads the notes itself and answers with the notes it used, so a short answer comes back instead of many notes to read: it saves your context and tokens. Good for “what did we decide about X”, “which note has…”, or pulling something together across many notes. It is slower and less capable than you: check what matters with read_note. about="anything" asks a general question, without the notes.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        folder: { type: 'string', description: 'Only notes in this folder (id, name or path) and its subfolders.' },
        about: { type: 'string', enum: ['notes', 'anything'], default: 'notes' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'home_ai_work',
    title: 'Hand a text job to the user’s own AI',
    description:
      'Hand a simple text job to the user’s own AI: summarise, extract, classify, translate, reformat, draft. Give the instructions and the text – or a note to work on, read on the server, so its text never passes through you. Returns its answer. Use it for bulk or routine work to save tokens; keep the hard thinking for yourself, and check its work.',
    inputSchema: {
      type: 'object',
      properties: {
        instructions: { type: 'string', description: 'What to do, e.g. "List every person and their role" or "Summarise in 5 bullets".' },
        text: { type: 'string', description: 'The text to work on.' },
        note: { type: 'string', description: 'Or: a note (id or title) to work on.' },
      },
      required: ['instructions'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'home_ai_result',
    title: 'Collect an answer from the user’s own AI',
    description: 'The answer to an ask_home_ai or home_ai_work that was still waiting its turn on the server (its job id). Waits up to a minute more.',
    inputSchema: { type: 'object', properties: { job: { type: 'string' } }, required: ['job'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]
const HAND_TO_HOME_AI = {
  name: 'hand_to_home_ai',
  title: 'Pass a task to the user’s own AI',
  description:
    'Pass a task to the user’s own AI to do by itself on the server, in the background: it claims it, works on it and reports in the note (done, a question, or dropped), just as you would – without spending your tokens. Good for simple tasks: drafting, summarising, making a list or a plan. Works on a task that is Ready for AI, or one you claimed.',
  inputSchema: { type: 'object', properties: { task: TASK_REF }, required: ['task'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}
const MODEL_TOOLS = [
  {
    name: 'make_3d_model',
    title: 'Make a 3D model',
    description:
      'Add a 3D model to a note: built by Sculta (a 3D modelling engine) from a script in its Sculta-Pipe language. Either write the script yourself (`script`; get_3d_language describes the language) or describe the model (`describe`) and the user’s own AI on the server writes it – no tokens of yours. The note shows the model (rotate, zoom, print files); waits up to 4 minutes for it and returns a picture, or Sculta’s errors to fix.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The note’s id or title.' },
        title: { type: 'string' },
        describe: { type: 'string', description: 'What to make, with sizes (mm), for the user’s AI to write the script.' },
        script: { type: 'string', description: 'Or: the Sculta-Pipe script itself.' },
      },
      required: ['note'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'change_3d_model',
    title: 'Change a 3D model',
    description:
      'Change a 3D model in a note (its model id is in read_note’s text): describe the change (`describe`: "make it 10 mm taller", "add a hole for an M4 screw") for the user’s AI, or give the whole new script. The earlier version is kept. Waits up to 4 minutes and returns a picture, or Sculta’s errors.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The note’s id or title.' },
        model: { type: 'string', description: 'The model id.' },
        describe: { type: 'string' },
        script: { type: 'string' },
      },
      required: ['note', 'model'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'get_3d_language',
    title: 'The 3D modelling language',
    description: 'How to write Sculta-Pipe scripts (for make_3d_model / change_3d_model with `script`), as Sculta describes it.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
]

const WRITE_TOOLS = [
  {
    name: 'create_note',
    title: 'Make a note',
    description:
      'Make a new note from Markdown (headings, lists, "- [ ]" to-dos, tables, links; [[Note title]] links to a note), in a folder this app may see. It is marked as written by you. Use it for something the user asked to keep, not for a task’s result (complete_task makes that note).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        markdown: { type: 'string', description: 'The note’s text, without its title.' },
        folder: { type: 'string', description: 'A folder id, name or path. Needed unless this app sees only one folder.' },
      },
      required: ['title', 'markdown'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'append_to_note',
    title: 'Add to a note',
    description:
      'Add Markdown at the end of a note (or at the end of one of its sections, under a heading). Nothing already there is changed, and the note as it was is kept in its version history, so the user can undo it.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The note’s id or title.' },
        markdown: { type: 'string' },
        under: { type: 'string', description: 'Optional: a heading in the note; the text goes at the end of that section.' },
      },
      required: ['note', 'markdown'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'move_note',
    title: 'Move a note',
    description: 'Move a note to another folder this app may see (for example a result note into its folder’s “AI results” folder). The note itself is unchanged.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The note’s id or title.' },
        folder: { type: 'string', description: 'The folder to move it to: id, name or path.' },
      },
      required: ['note', 'folder'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
]

/** The tools for the user's AI this app may use (each needs the user's leave, and an AI it may run on). */
async function homeAiTools(ctx: Ctx, key: AgentKeyRow) {
  if (!ctx.yourAi || !(key.askAi || key.aiWork || (key.aiTasks && key.tasks)) || !(await ctx.yourAi.availableForApps())) return []
  return [
    ...(key.askAi ? [HOME_AI_TOOLS[0]] : []),
    ...(key.aiWork ? [HOME_AI_TOOLS[1]] : []),
    ...(key.askAi || key.aiWork ? [HOME_AI_TOOLS[2]] : []),
    ...(key.aiTasks && key.tasks ? [HAND_TO_HOME_AI] : []),
  ]
}
const toolsFor = async (ctx: Ctx, key: AgentKeyRow) => [...TOOLS, LIST_TASKS, ...(key.tasks ? TASK_TOOLS : []), ...(key.write ? WRITE_TOOLS : []), ...(key.write && ctx.models3d ? MODEL_TOOLS : []), ...(await homeAiTools(ctx, key))]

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
  if (t.for === YOUR_AI) return `ready – for ${YOUR_AI_NAME.toLowerCase()} on the user’s server (hand_to_home_ai), not for AI apps`
  return 'ready'
}

/** A task given by its id ("noteId:aiId"), in a note this app may see. */
function taskRef(v: View, ref: unknown): { note: NoteData; aiId: string } {
  const m = /^([a-z0-9]{8,64}):([a-z0-9]{6,64})$/.exec(String(ref ?? '').trim())
  if (!m) throw new ToolError('Give the task id as list_tasks shows it, like "notexyz:abc123".')
  const n = v.meta.get(m[1])
  if (!n || !v.canRead(n)) throw new ToolError('No such task that this app can see.')
  return { note: n, aiId: m[2] }
}

/** Find a task and change it, in one step (no other claim can slip in between). */
/** The user's new messages to the agent (the box under its to-do), for a tool's answer. */
function newMessages(msgs: string[]): string {
  if (!msgs.length) return ''
  return `\n\nThe user wrote to you under this to-do:\n${msgs.map((m) => `- “${m}”`).join('\n')}`
}

async function changeTaskRef<T>(ctx: Ctx, v: View, ref: unknown, fn: (t: AiTask, doc: Y.Doc, n: NoteData) => T): Promise<T> {
  const { note, aiId } = taskRef(v, ref)
  return changeTask(ctx, note.id, aiId, (t, doc) => fn(t, doc, note))
}

async function callTaskTool(ctx: Ctx, v: View, key: AgentKeyRow, name: string, args: Json): Promise<Content[] | null> {
  const mine = (t: AiTask) => t.status === 'working' && t.key === key.id
  // meant for any AI app, or this one
  const free = (t: AiTask) => !t.for || t.for === key.id
  const now = Date.now()
  switch (name) {
    case 'list_tasks': {
      const fid = findFolder(v, args.folder)
      const inside = fid ? within(v, fid) : null
      const want = String(args.status ?? 'open') as AiStatus | 'open' | 'blocked' | 'all'
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 30))
      const graph = TaskGraph.build(ctx.sync)
      const notes = [...v.meta.values()].filter((n) => v.canRead(n) && (!inside || inside.has(effectiveFolderId(n, v.liveFolders) ?? ''))).sort((a, b) => b.updatedAt - a.updatedAt)
      const found: { t: AiTask; n: NoteData; blockers: GraphItem[]; priority: AiTask['priority'] }[] = []
      let waiting = 0
      for (const n of notes) {
        const doc = ctx.sync.getDoc(noteDocName(n.id))
        if (!doc) continue
        for (const t of findAiTasks(doc, now)) {
          const blockers = graph.blockers(`${n.id}:${t.id}`)
          const ready = (t.status === 'ready' || t.stale) && free(t)
          const ok =
            want === 'all' ||
            (want === 'open'
              ? (ready && !blockers.length) || mine(t)
              : want === 'ready'
                ? ready && !blockers.length
                : want === 'blocked'
                  ? ready && blockers.length > 0
                  : t.status === want && !(want === 'working' && t.stale))
          if (ready && blockers.length && (want === 'open' || want === 'ready')) waiting++
          if (ok) found.push({ t, n, blockers, priority: t.priority })
        }
      }
      const ordered = want === 'open' || want === 'ready' || want === 'blocked' ? byPriority(found) : found
      const rows = ordered.slice(0, limit).map(({ t, n, blockers }) => {
        const extra = [
          t.priority ? `${t.priority} priority` : '',
          blockers.length ? `waits for ${blockers.map((b) => itemName(v, b)).join('; ')}` : '',
          t.after.length && !blockers.length ? 'what it came after is done' : '',
        ].filter(Boolean)
        return `- ${n.id}:${t.id} – ${t.checked ? '[x] ' : ''}${t.text || '(empty item)'}\n  in “${n.title || 'Untitled'}” (${folderOf(v, n)}) · ${mine(t) ? `you're working on it${t.note ? `: ${t.note}` : ''}` : taskState(t)}${extra.length ? ` · ${extra.join(' · ')}` : ''}`
      })
      const later = waiting ? `\n\n${waiting} more ${waiting === 1 ? 'is' : 'are'} ready but ${waiting === 1 ? 'waits' : 'wait'} for other to-dos first (status "blocked" shows them).` : ''
      if (!rows.length)
        return [{ type: 'text', text: (want === 'open' ? 'No tasks are waiting to be started. The user marks to-do items “Ready for AI” in Reconnotes.' : 'No tasks like that.') + later }]
      const how = key.tasks ? '' : '\n\n(This app may only read: it can’t claim tasks. The user can allow it in Settings › AI agents › AI apps.)'
      return [{ type: 'text', text: rows.join('\n') + (found.length > rows.length ? `\n\n…and ${found.length - rows.length} more.` : '') + later + how }]
    }
    case 'claim_task': {
      const { note, aiId } = taskRef(v, args.task)
      const ref = `${note.id}:${aiId}`
      const graph = TaskGraph.build(ctx.sync)
      const r = await changeTask(ctx, note.id, aiId, (t) => {
        if (t.for && t.for !== key.id) throw new ToolError(t.for === YOUR_AI ? 'This task is for the user’s own AI on their server, not for AI apps.' : 'This task is for another AI app.')
        if (mine(t)) {
          setAiAttrs(t.el, { lease: now + LEASE_MS })
          return { again: takeNewMessages(t.el) }
        }
        if (t.status === 'working' && !t.stale) throw new ToolError(`${t.by ?? 'Another agent'} is working on this task.`)
        if (t.status !== 'ready' && !t.stale) throw new ToolError(`This task is ${taskState(t)} – only tasks marked Ready for AI can be claimed.`)
        const blockers = graph.blockers(ref)
        if (blockers.length) throw new ToolError(`This task comes after to-dos that aren’t finished: ${blockers.map((b) => itemName(v, b)).join('; ')}. Do those first, or pick another (list_tasks).`)
        setAiAttrs(t.el, { status: 'working', by: ctx.agentName?.(key.id, ref) ?? key.name, key: key.id, at: now, lease: now + LEASE_MS, note: null, seen: messagesOf(t.el).length })
        return [`- [ ] ${t.text}`, ...t.details.map((d) => `  ${d}`)].join('\n')
      })
      if (typeof r !== 'string') return [{ type: 'text', text: `You already have this task (claim renewed).${newMessages(r.again)}` }]
      const doc = ctx.sync.getDoc(noteDocName(note.id))
      const t = doc ? findAiTasks(doc, now).find((x) => x.id === aiId) : undefined
      const brief = doc && t ? await taskBrief(ctx, v, graph, { note, doc, el: t.el, aiId, item: r, folder: folderOf(v, note) }, { budget: BRIEF_CHARS, context: true, related: 3 }) : r
      return [
        {
          type: 'text',
          text: [
            `Claimed ${ref}. The item:`,
            ``,
            brief,
            ``,
            `## When you're done`,
            ``,
            `read_note("${note.id}") shows the whole note. Finish with complete_task – or drop_task, or ask_user if you need something. update_task keeps your claim past 30 minutes. Work you find along the way that isn't part of this task: create_task with found_while "${ref}".`,
          ].join('\n'),
        },
      ]
    }
    case 'update_task': {
      const progress = String(args.progress ?? '').trim().slice(0, 200)
      const text = await changeTaskRef(ctx, v, args.task, (t) => {
        if (!mine(t)) throw new ToolError('You aren’t working on this task: claim it first.')
        setAiAttrs(t.el, { note: progress || null, lease: now + LEASE_MS })
        return `Noted; your claim holds for another 30 minutes.${newMessages(takeNewMessages(t.el))}`
      })
      return [{ type: 'text', text }]
    }
    case 'complete_task':
    case 'drop_task':
    case 'ask_user': {
      const words = String((name === 'complete_task' ? args.summary : name === 'drop_task' ? args.reason : args.question) ?? '').trim()
      if (!words) throw new ToolError(name === 'complete_task' ? 'Give a short summary of what was done.' : name === 'drop_task' ? 'Say why it’s dropped.' : 'Ask your question.')
      const details = name === 'complete_task' ? String(args.details ?? '').trim() : ''
      const status: AiStatus = name === 'complete_task' ? 'done' : name === 'drop_task' ? 'dropped' : 'question'
      const { note, aiId } = taskRef(v, args.task)
      // the user wrote to it (the box under the to-do) since it last looked: it reads that before finishing
      const unread = await changeTask(ctx, note.id, aiId, (t) => (mine(t) ? takeNewMessages(t.el) : []))
      if (unread.length)
        return [
          {
            type: 'text',
            text: `Not ${status === 'done' ? 'completed' : status === 'dropped' ? 'dropped' : 'asked'} yet: the user wrote to you under this to-do while you worked.${newMessages(unread)}\n\nTake ${unread.length === 1 ? 'it' : 'them'} into account (do what ${unread.length === 1 ? 'it asks' : 'they ask'}, or say in your summary why not), then call ${name} again.`,
          },
        ]
      const { link } = await writeOutcome(ctx, note, aiId, {
        status,
        words,
        details,
        by: ctx.agentName?.(key.id, `${note.id}:${aiId}`) ?? key.name,
        key: key.id,
        // its own claim (or one that ran out, which nobody else took)
        guard: (t) => {
          if (!mine(t) && !(t.status === 'working' && t.stale && t.key === key.id)) throw new ToolError('You aren’t working on this task: claim it first.')
        },
      })
      return [
        {
          type: 'text',
          text:
            status === 'done'
              ? `Done – the item is ticked, with your summary under it${link ? ` and a link to the result note “${link.title}” (id: ${link.id})` : ''}.${freed(ctx, v, `${note.id}:${aiId}`)}`
              : status === 'dropped'
                ? 'Dropped – your reason is under the item.'
                : 'Asked – your question is under the item, and the task waits for the user. Look again later with list_tasks.',
        },
      ]
    }
    case 'create_task': {
      const text = String(args.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
      if (!text) throw new ToolError('Say what the to-do is.')
      const details = String(args.details ?? '').trim().slice(0, 4000)
      const ready = args.ready !== false
      const priority = priorityArg(args.priority)
      const from = args.found_while ? taskRef(v, args.found_while) : null
      const under = args.under ? taskRef(v, args.under) : null
      const note = under ? under.note : args.note ? findNote(v, args.note) : from ? from.note : null
      if (!note) throw new ToolError('Say where it goes: found_while (your current task), under (a task it’s a step of) or note.')
      if (noteReadOnly(note, v.rules).readOnly) throw new ToolError(`“${note.title || 'Untitled'}” is read only.`)
      const graph = TaskGraph.build(ctx.sync)
      const after = afterArg(v, graph, args.after, null)
      const id = newId()
      const ref = `${note.id}:${id}`
      let placed = ''
      await ctx.sync.change(noteDocName(note.id), (doc) => {
        const item = new Y.XmlElement('taskItem')
        item.setAttribute('checked', false as unknown as string)
        const attrs: Record<string, string | number> = { [AI_ATTRS.id]: id }
        if (ready) Object.assign(attrs, { [AI_ATTRS.status]: 'ready', [AI_ATTRS.at]: Date.now() })
        if (after.length) attrs[AI_ATTRS.after] = after.map((r) => storedRef(r, note.id)).join(' ')
        if (priority) attrs[AI_ATTRS.priority] = priority
        if (from) attrs[AI_ATTRS.from] = `${from.note.id}:${from.aiId}`
        for (const [k, val] of Object.entries(attrs)) item.setAttribute(k, val as unknown as string)
        const para = (t: string) => {
          const p = new Y.XmlElement('paragraph')
          p.insert(0, [new Y.XmlText(t)])
          return p
        }
        item.insert(0, [para(text), ...details.split(/\n+/).map((l) => l.trim()).filter(Boolean).slice(0, 20).map(para)])
        const target = under ?? (from && from.note.id === note.id && !args.note ? from : null)
        const el = target ? findAiTasks(doc).find((t) => t.id === target.aiId)?.el : undefined
        if (target && !el) throw new ToolError('That task is gone from its note.')
        if (el && under) {
          // a step inside it: into its own list of sub-items (made the first time)
          let list = el.toArray().find((c): c is Y.XmlElement => c instanceof Y.XmlElement && c.nodeName === 'taskList')
          if (!list) {
            list = new Y.XmlElement('taskList')
            el.push([list])
          }
          list.push([item])
          placed = 'inside it, as a step'
        } else if (el && el.parent instanceof Y.XmlElement) {
          const list = el.parent
          list.insert(list.toArray().indexOf(el) + 1, [item])
          placed = 'right after the task you’re on'
        } else {
          const root = getContent(doc)
          const last = root.get(root.length - 1)
          if (last instanceof Y.XmlElement && last.nodeName === 'taskList' && last.getAttribute('kind') !== 'list') last.push([item])
          else {
            const list = new Y.XmlElement('taskList')
            list.insert(0, [item])
            root.push([list])
          }
          placed = 'at the end of the note'
        }
      })
      forgetNote(ctx.sync, note.id)
      await refreshMeta(ctx, note.id, true)
      return [
        {
          type: 'text',
          text: `Filed ${ref} in “${note.title || 'Untitled'}”, ${placed}${ready ? ', Ready for AI' : ', as a to-do for the user'}${after.length ? `, after ${after.length === 1 ? 'one other to-do' : `${after.length} others`}` : ''}${priority ? `, ${priority} priority` : ''}.`,
        },
      ]
    }
    case 'link_tasks': {
      const { note, aiId } = taskRef(v, args.task)
      const ref = `${note.id}:${aiId}`
      if (noteReadOnly(note, v.rules).readOnly) throw new ToolError(`“${note.title || 'Untitled'}” is read only.`)
      // the user's own to-dos named by their text: given an id, so they can be waited for
      if (Array.isArray(args.after)) await giveIds(ctx, note.id, args.after.map((x) => String(x ?? '').trim()).filter((x) => x && !/^[a-z0-9]{6,64}(:[a-z0-9]{6,64})?$/.test(x)))
      const graph = TaskGraph.build(ctx.sync)
      const after = args.after === undefined ? null : afterArg(v, graph, args.after, note)
      if (after) {
        if (after.includes(ref)) throw new ToolError('A task can’t come after itself.')
        const loop = graph.wouldLoop(ref, after)
        if (loop) throw new ToolError(`That would make a loop: ${itemName(v, graph.get(loop)!)} already comes (however far down) after this task.`)
      }
      const hasPriority = args.priority !== undefined
      const priority = priorityArg(args.priority)
      if (!after && !hasPriority) throw new ToolError('Give `after`, `priority`, or both.')
      await changeTask(ctx, note.id, aiId, (t) => {
        if (after) setAiAttrs(t.el, { after: after.length ? after.map((r) => storedRef(r, note.id)).join(' ') : null })
        if (hasPriority) setAiAttrs(t.el, { priority })
      })
      const g = TaskGraph.build(ctx.sync)
      const blockers = g.blockers(ref)
      return [
        {
          type: 'text',
          text: `Done. ${blockers.length ? `It waits for: ${blockers.map((b) => itemName(v, b)).join('; ')}.` : after?.length ? 'What it comes after is already finished, so it can start.' : 'It waits for nothing.'}${hasPriority ? ` Priority: ${priority ?? 'normal'}.` : ''}`,
        },
      ]
    }
  }
  return null
}

const priorityArg = (x: unknown): Priority | null => {
  if (x === undefined || x === null || x === '' || x === 'normal') return null
  if (x === 'high' || x === 'low') return x
  throw new ToolError('Priority is high, normal or low.')
}

/**
 * The to-dos a task should come after, as full refs: task ids, or (with `here`) a to-do's exact text in
 * that note – which is given an id if it has none, so the user's own to-dos can be waited for too.
 */
function afterArg(v: View, graph: TaskGraph, x: unknown, here: NoteData | null): string[] {
  if (x === undefined || x === null) return []
  if (!Array.isArray(x)) throw new ToolError('`after` is a list of task ids.')
  const out: string[] = []
  for (const raw of x.slice(0, 20)) {
    const s = String(raw ?? '').trim()
    if (!s) continue
    if (/^[a-z0-9]{8,64}:[a-z0-9]{6,64}$/.test(s)) {
      const { note, aiId } = taskRef(v, s)
      if (!graph.get(`${note.id}:${aiId}`)) throw new ToolError(`No to-do ${s}: it was deleted, or isn’t one that can be waited for.`)
      out.push(`${note.id}:${aiId}`)
    } else if (here && graph.get(`${here.id}:${s}`)) out.push(`${here.id}:${s}`)
    else if (here) {
      const want = s.toLowerCase()
      const hit = [...graph.all()].find((g) => g.noteId === here.id && g.text.toLowerCase() === want)
      if (!hit) throw new ToolError(`No to-do in “${here.title || 'Untitled'}” with an id reads “${s}”. Give a task id (read_note shows them as ⟨AI task …⟩), or mark that to-do Ready for AI first.`)
      out.push(hit.ref)
    } else throw new ToolError(`“${s}” isn’t a task id like "notexyz:abc123".`)
  }
  return [...new Set(out)]
}

/** To-dos in the note that read exactly like one of these and have no id yet: give them one. */
async function giveIds(ctx: Ctx, noteId: string, texts: string[]) {
  if (!texts.length) return
  const want = new Set(texts.map((t) => t.toLowerCase()))
  await ctx.sync.change(noteDocName(noteId), (doc) => {
    const walk = (el: Y.XmlElement | Y.XmlFragment) => {
      for (const c of el.toArray()) {
        if (!(c instanceof Y.XmlElement)) continue
        if (c.nodeName === 'taskItem' && !c.getAttribute(AI_ATTRS.id)) {
          const first = c.toArray().find((x): x is Y.XmlElement => x instanceof Y.XmlElement)
          if (first && want.has(plainOf(first).trim().toLowerCase())) c.setAttribute(AI_ATTRS.id, newId())
        }
        walk(c)
      }
    }
    walk(getContent(doc))
  })
  forgetNote(ctx.sync, noteId)
}

/** What finishing a to-do frees up (the ones that waited only for it), as a sentence for the agent. */
function freed(ctx: Ctx, v: View, ref: string): string {
  const graph = TaskGraph.build(ctx.sync)
  const open = graph.dependents(ref).filter((d) => !d.done && !graph.blocked(d.ref) && d.status === 'ready')
  return open.length ? ` That frees ${open.length === 1 ? 'a to-do' : `${open.length} to-dos`} that waited for it: ${open.map((d) => itemName(v, d)).join('; ')}.` : ''
}

/** how long an AI app's call waits for the user's AI before it gets a job id to come back with */
const HOME_AI_WAIT_MS = 3 * 60_000

async function callHomeAi(ctx: Ctx, yourAi: YourAi, v: View, key: AgentKeyRow, name: string, args: Json): Promise<Content[]> {
  const reply = ({ job, done }: { job: Job; done: boolean }): Content[] => {
    if (!done)
      return [
        {
          type: 'text',
          text: job.retryAt
            ? `The user’s AI couldn’t be reached (${job.error ?? 'no answer'}); the server tries again by itself at ${new Date(job.retryAt).toLocaleTimeString()}. Ask home_ai_result("${job.id}") later, or do it yourself.`
            : `Still waiting its turn on the server (other AI work is ahead of it). Ask home_ai_result("${job.id}") in a minute or two.`,
        },
      ]
    if (job.status !== 'done') return [{ type: 'text', text: `The user’s AI couldn’t answer: ${job.error ?? job.status}.` }]
    const r = (job.result ?? {}) as { answer?: string; sources?: { n: number; noteId: string; title: string; section?: string }[] }
    const sources = (r.sources ?? []).filter((s) => {
      const n = v.meta.get(s.noteId)
      return n && v.canRead(n)
    })
    return [
      {
        type: 'text',
        text:
          `${(r.answer ?? '').trim() || '(no answer)'}\n\n— answered by the user’s own AI${job.agent ? ` (${job.agent})` : ''}` +
          (sources.length ? `\n\nNotes it used:\n${sources.map((s) => `[${s.n}] ${s.title || 'Untitled'}${s.section ? ` – ${s.section}` : ''} (id: ${s.noteId})`).join('\n')}` : ''),
      },
    ]
  }
  switch (name) {
    case 'ask_home_ai': {
      const question = String(args.question ?? '').trim()
      if (!question) throw new ToolError('Ask a question.')
      const anything = args.about === 'anything'
      if (anything && !key.aiWork) throw new ToolError('The user lets this app ask their AI about their notes only (not general questions).')
      if (!anything && !key.askAi) throw new ToolError('The user lets this app give their AI text jobs, but not ask it about their notes.')
      const fid = findFolder(v, args.folder)
      const folders = fid ? [fid] : key.all ? null : [...v.folders.keys()]
      if (!anything && folders && !folders.length) throw new ToolError('No folders are shared with this app.')
      return reply(await yourAi.forApp({ tool: 'ask', keyId: key.id, keyName: key.name, question, mode: anything ? 'anything' : 'notes', folders }, `${key.name} asked: ${question}`, HOME_AI_WAIT_MS))
    }
    case 'home_ai_work': {
      const instructions = String(args.instructions ?? '').trim()
      if (!instructions) throw new ToolError('Say what to do.')
      let text = String(args.text ?? '')
      if (args.note) {
        const n = findNote(v, args.note)
        const doc = ctx.sync.getDoc(noteDocName(n.id))
        if (!doc) throw new ToolError('That note couldn’t be opened.')
        text = `# ${n.title || 'Untitled'}\n\n${noteToMarkdown(doc, { attachmentText: true })}${text ? `\n\n${text}` : ''}`
      }
      return reply(await yourAi.forApp({ tool: 'work', keyId: key.id, keyName: key.name, instructions, text }, `${key.name}: ${instructions}`, HOME_AI_WAIT_MS))
    }
    case 'home_ai_result':
      return reply(await yourAi.waitFor(String(args.job ?? '').trim(), key.id, 60_000))
    case 'hand_to_home_ai': {
      const { note, aiId } = taskRef(v, args.task)
      yourAi.checkApp(key.id)
      const t = await changeTask(ctx, note.id, aiId, (t) => {
        const mine = t.status === 'working' && t.key === key.id
        const open = (t.status === 'ready' || t.stale) && (!t.for || t.for === key.id || t.for === YOUR_AI)
        if (!mine && !open) throw new ToolError(`This task is ${taskState(t)} – only a task that is Ready for AI, or yours, can be passed on.`)
        setAiAttrs(t.el, { for: YOUR_AI, status: 'ready', by: null, key: key.id, lease: null, at: Date.now(), note: `Passed on by ${key.name}` })
        return { id: t.id, text: t.text }
      })
      yourAi.queue(note.id, t, key.id)
      return [{ type: 'text', text: `Passed to the user’s own AI. It works on it in the background and reports in the note; list_tasks with status "all" shows how it went.` }]
    }
  }
  throw new ToolError(`No tool called “${name}”.`)
}

/** "6h", "2d", "30m", "1w" or a time → when; nothing: a day ago. */
function parseSince(x: unknown, now: number): number {
  const s = String(x ?? '').trim()
  if (!s) return now - 86_400_000
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|w)$/i.exec(s)
  if (m) return now - Number(m[1]) * { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2].toLowerCase() as 'm']
  const t = Date.parse(s)
  if (Number.isNaN(t)) throw new ToolError('Give since as a time ("2026-12-10T09:00Z") or how long ago ("30m", "6h", "2d", "1w").')
  return Math.min(t, now)
}

/** Markdown → blocks for a note; [[Title]] links to a note this app may read. */
function blocksFrom(v: View, md: string): Y.XmlElement[] {
  const byTitle = new Map<string, string>()
  for (const n of v.meta.values()) if (v.canRead(n) && n.title && !byTitle.has(n.title.toLowerCase())) byTitle.set(n.title.toLowerCase(), n.id)
  return markdownToNodes(md, { attach: () => null, noteFor: (t) => byTitle.get(t.trim().toLowerCase()) ?? null })
}

/** Where a section ends: the index of the next heading of its level or higher (or the end). -1: no such heading. */
function sectionEnd(root: Y.XmlFragment, heading: string): number {
  const kids = root.toArray()
  const want = heading.replace(/^#+\s*/, '').trim().toLowerCase()
  const i = kids.findIndex((c) => c instanceof Y.XmlElement && c.nodeName === 'heading' && plainOf(c).trim().toLowerCase() === want)
  if (i < 0) return -1
  const level = Number((kids[i] as Y.XmlElement).getAttribute('level')) || 1
  for (let j = i + 1; j < kids.length; j++) {
    const c = kids[j]
    if (c instanceof Y.XmlElement && c.nodeName === 'heading' && (Number(c.getAttribute('level')) || 1) <= level) return j
  }
  return kids.length
}

/** make_3d_model, change_3d_model, get_3d_language (models3d.ts) */
async function callModelTool(ctx: Ctx, v: View, key: AgentKeyRow, name: string, args: Json): Promise<Content[]> {
  if (!key.write || !ctx.models3d || !ctx.jobs) throw new ToolError('The user lets this app read only. They can allow it to write in Settings › AI agents › AI apps.')
  if (name === 'get_3d_language') {
    const spec = await ctx.models3d.sculta.spec().catch((e: Error) => {
      throw new ToolError(e.message)
    })
    return [{ type: 'text', text: spec || 'Sculta gave no description of its language.' }]
  }
  const n = findNote(v, args.note)
  if (noteReadOnly(n, v.rules).readOnly) throw new ToolError(`“${n.title || 'Untitled'}” is read only.`)
  const describe = String(args.describe ?? '').trim().slice(0, 4000)
  const script = typeof args.script === 'string' && args.script.trim() ? args.script : undefined
  if (!describe && !script) throw new ToolError('Describe the model (describe), or give its script (script).')
  // described: the user's AI writes it – as for any request to their AI, only with their leave, within the
  // app's hourly allowance, and on the agents apps may use (models3d.ts runs it through yourAi.asApp)
  if (!script) {
    if (!ctx.yourAi || !key.aiWork || !(await ctx.yourAi.availableForApps()))
      throw new ToolError('This app may not give the user’s AI work (Settings › AI agents › AI apps). Write the script yourself instead: get_3d_language describes the language.')
    try {
      ctx.yourAi.checkApp(key.id)
    } catch (e) {
      throw new ToolError((e as Error).message)
    }
  }
  let modelId: string
  let jobId: string
  const origin = { device: key.name, ...(script ? {} : { keyId: key.id }) }
  if (name === 'make_3d_model') ({ modelId, jobId } = await ctx.models3d.add(n.id, { title: String(args.title ?? '').slice(0, 80), request: describe, script }, origin))
  else {
    modelId = String(args.model ?? '')
    const doc = ctx.sync.getDoc(noteDocName(n.id))
    if (!doc || !findModel(doc, modelId)) throw new ToolError('No such 3D model in that note: read_note shows its models and their ids.')
    jobId = ctx.models3d.change(n.id, modelId, { request: describe, script }, origin)
  }
  // wait for it (it may queue behind other AI work)
  const until = Date.now() + 4 * 60_000
  let job = ctx.jobs.get(jobId)
  while (job && !['done', 'failed', 'cancelled'].includes(job.status) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000))
    job = ctx.jobs.get(jobId)
  }
  const doc = ctx.sync.getDoc(noteDocName(n.id))
  const el = doc ? findModel(doc, modelId) : null
  const m = el ? readModel(el) : null
  if (!job || job.status === 'failed' || m?.status === 'error') return [{ type: 'text', text: `The model (id: ${modelId}) couldn’t be built: ${job?.error ?? m?.error ?? 'unknown error'}` }]
  if (job.status !== 'done') return [{ type: 'text', text: `The model (id: ${modelId}) is still being made in “${n.title || 'Untitled'}” (it waits its turn behind other AI work). Look with read_note later.` }]
  const out: Content[] = [{ type: 'text', text: `Built “${m?.title ?? ''}” (model id: ${modelId}) in “${n.title || 'Untitled'}”. Its script:\n\n\`\`\`sculta\n${m?.script ?? ''}\n\`\`\`` }]
  if (m?.png && ctx.store.hasBlob(m.png)) out.push({ type: 'image', data: fs.readFileSync(ctx.store.blobPath(m.png)).toString('base64'), mimeType: 'image/png' })
  return out
}

async function callWriteTool(ctx: Ctx, v: View, key: AgentKeyRow, name: string, args: Json): Promise<Content[]> {
  if (!key.write) throw new ToolError('The user lets this app read only. They can allow it to write in Settings › AI agents › AI apps.')
  const md = String(args.markdown ?? '').slice(0, MAX_TEXT).trim()
  if (name === 'create_note') {
    const title = String(args.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!title) throw new ToolError('Give the note a title.')
    let folderId: string | null
    if (args.folder) folderId = findFolder(v, args.folder)
    else if (!key.all && key.folders.length === 1 && v.folders.has(key.folders[0])) folderId = key.folders[0]
    else if (key.all) folderId = null
    else throw new ToolError('Say which folder to put it in: list_folders shows them.')
    if (folderId && v.rules.get(folderId)?.readOnlyBy) throw new ToolError(`The folder “${v.folders.get(folderId)?.path}” is read only.`)
    let id = ''
    await ctx.sync.change(WORKSPACE_DOC, (ws) => void (id = createNote(ws, { title, folderId })))
    await ctx.sync.change(noteDocName(id), (doc) => {
      getContent(doc).insert(0, [...blocksFrom(v, `# ${title}`), ...blocksFrom(v, `${md}\n\n*Written by ${key.name}*`)])
    })
    await refreshMeta(ctx, id, true)
    return [{ type: 'text', text: `Made “${title}” (id: ${id}) in ${folderId ? `“${v.folders.get(folderId)?.path}”` : 'Notes (no folder)'}.` }]
  }
  if (name === 'move_note') {
    const n = findNote(v, args.note)
    const to = findFolder(v, args.folder)
    if (!to) throw new ToolError('Say which folder to move it to.')
    if (noteReadOnly(n, v.rules).readOnly) throw new ToolError(`“${n.title || 'Untitled'}” is read only.`)
    if (v.rules.get(to)?.readOnlyBy) throw new ToolError(`The folder “${v.folders.get(to)?.path}” is read only.`)
    if (effectiveFolderId(n, v.liveFolders) === to) return [{ type: 'text', text: `“${n.title || 'Untitled'}” is already in “${v.folders.get(to)?.path}”.` }]
    await ctx.sync.change(WORKSPACE_DOC, (ws) => moveNote(ws, n.id, to))
    return [{ type: 'text', text: `Moved “${n.title || 'Untitled'}” to “${v.folders.get(to)?.path}”.` }]
  }
  // append_to_note
  if (!md) throw new ToolError('Give the Markdown to add.')
  const n = findNote(v, args.note)
  if (noteReadOnly(n, v.rules).readOnly) throw new ToolError(`“${n.title || 'Untitled'}” is read only.`)
  const docName = noteDocName(n.id)
  const before = ctx.sync.getDoc(docName)
  if (!before) throw new ToolError('That note couldn’t be opened.')
  const under = String(args.under ?? '').trim()
  if (under && sectionEnd(getContent(before), under) < 0) throw new ToolError(`“${n.title || 'Untitled'}” has no heading “${under}”. read_note shows its headings.`)
  snapshotNow(ctx.store, docName, before, `Before ${key.name} added to it`)
  await ctx.sync.change(docName, (doc) => {
    const root = getContent(doc)
    const at = under ? sectionEnd(root, under) : -1
    root.insert(at < 0 ? root.length : at, blocksFrom(v, md))
  })
  await refreshMeta(ctx, n.id, true)
  return [{ type: 'text', text: `Added to “${n.title || 'Untitled'}”${under ? ` under “${under}”` : ''}. The note as it was is in its version history.` }]
}

async function callTool(ctx: Ctx, key: AgentKeyRow, name: string, args: Json): Promise<Content[]> {
  const v = viewFor(ctx.sync, key)
  if (name === 'list_tasks' || (key.tasks && TASK_TOOLS.some((t) => t.name === name))) {
    const r = await callTaskTool(ctx, v, key, name, args)
    if (r) return r
  }
  if (ctx.yourAi && (HOME_AI_TOOLS.some((t) => t.name === name) || name === HAND_TO_HOME_AI.name)) return callHomeAi(ctx, ctx.yourAi, v, key, name, args)
  if (WRITE_TOOLS.some((t) => t.name === name)) return callWriteTool(ctx, v, key, name, args)
  if (MODEL_TOOLS.some((t) => t.name === name)) return callModelTool(ctx, v, key, name, args)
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
    case 'get_context': {
      const list = args.note
        ? contextFor(ctx.sync, v, effectiveFolderId(findNote(v, args.note), v.liveFolders))
        : args.folder
          ? contextFor(ctx.sync, v, findFolder(v, args.folder))
          : allContext(ctx.sync, v)
      if (!list.length)
        return [
          {
            type: 'text',
            text: `No context notes${args.note || args.folder ? ' for that' : ''}. The user can tag a note #${CONTEXT_TAG}: in a folder, it applies to that folder and the folders inside it; in no folder, to everything.`,
          },
        ]
      return [{ type: 'text', text: contextMarkdown(list) }]
    }
    case 'recent_changes': {
      const now = Date.now()
      const since = parseSince(args.since, now)
      const fid = findFolder(v, args.folder)
      const inside = fid ? within(v, fid) : null
      const limit = num(args.limit, 50, 200) || 50
      const notes = [...v.meta.values()].filter((n) => v.canRead(n) && (!inside || inside.has(effectiveFolderId(n, v.liveFolders) ?? '')))
      const edited = notes.filter((n) => n.updatedAt >= since || n.createdAt >= since).sort((a, b) => b.updatedAt - a.updatedAt)
      const tasks: { at: number; line: string }[] = []
      for (const n of notes) {
        const doc = ctx.sync.getDoc(noteDocName(n.id))
        if (!doc) continue
        for (const t of findAiTasks(doc, now)) if (t.at && t.at >= since) tasks.push({ at: t.at, line: `- ${n.id}:${t.id} – ${t.text || '(empty item)'}\n  in “${n.title || 'Untitled'}” · ${taskState(t)}, ${ago(t.at, now)}` })
      }
      tasks.sort((a, b) => b.at - a.at)
      const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + 'Z'
      const more = (shown: number, all: number) => (all > shown ? `\n…and ${all - shown} more.` : '')
      const parts = [`Since ${iso(since)}:`]
      parts.push(
        edited.length
          ? `\n## Notes made or edited (${edited.length})\n${edited
              .slice(0, limit)
              .map((n) => `- ${n.title || 'Untitled'} (id: ${n.id}) – ${folderOf(v, n)}, ${n.createdAt >= since ? 'new' : 'edited'} ${ago(n.updatedAt, now)}`)
              .join('\n')}${more(Math.min(limit, edited.length), edited.length)}`
          : '\nNo notes made or edited.',
      )
      parts.push(tasks.length ? `\n## To-dos for AI that changed (${tasks.length})\n${tasks.slice(0, limit).map((t) => t.line).join('\n')}${more(Math.min(limit, tasks.length), tasks.length)}` : '\nNo to-dos for AI changed.')
      parts.push(`\nAs of ${new Date(now).toISOString()}: pass since="${new Date(now).toISOString()}" next time.`)
      return [{ type: 'text', text: parts.join('\n') }]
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
          if (t) return `  ⟨AI task ${n.id}:${t.id} · ${taskState(t)}${t.priority ? ` · ${t.priority} priority` : ''}${t.after.length ? ` · after ${t.after.map((r) => fullRef(r, n.id)).join(', ')}` : ''}⟩`
          // a to-do others wait for, not handed to AI: its id, so it can be named
          const id = item.getAttribute(AI_ATTRS.id)
          return typeof id === 'string' && id ? `  ⟨to-do ${n.id}:${id}⟩` : ''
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

async function instructions(ctx: Ctx, key: AgentKeyRow): Promise<string> {
  const home = (await homeAiTools(ctx, key)).map((t) => t.name).filter((n) => n !== 'home_ai_result')
  const context = allContext(ctx.sync, viewFor(ctx.sync, key))
  // the server's version: asked of GitHub at most hourly, and never holding up the connection long
  const update = ctx.updates ? await Promise.race([ctx.updates.status().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1500))]) : null
  const version = updateLine(update ?? ctx.updates?.cached() ?? null)
  return (
    'Reconnotes is the user’s notes app. Use these tools to find and read their notes: list_folders to see what is shared, list_notes and search_notes to find notes, read_note for a whole note with its pictures, recent_changes for what changed since you last looked. ' +
    'The user hands to-do items to AI by marking them “Ready for AI”; list_tasks shows them. ' +
    (key.tasks
      ? 'To work on one: claim_task (it gives the task’s brief: the item, where it sits in its note, the to-dos it comes after and those waiting for it, the user’s context for its folder and related notes), do the work, then complete_task (or drop_task, or ask_user when you need the user). Claim only what you will work on now; report progress with update_task on long tasks. A to-do can come after others: list_tasks offers it only once they’re finished. File work you find along the way with create_task (found_while: your task) instead of doing it unasked; order tasks with link_tasks. '
      : 'This app can’t claim or finish tasks. ') +
    (key.write
      ? 'You may add to notes (append_to_note), make notes (create_note) and move notes between folders (move_note) when the user asks you to; each change to a note can be undone from its history. '
      : 'Notes themselves are read only. ') +
    (home.length
      ? `The user also runs their own AI on the server (${home.join(', ')}): it costs none of your tokens, so give it lookups across many notes, routine text jobs and simple tasks, and check what matters. It is limited to ${ctx.yourAi!.appsSettings().perHour} requests an hour.`
      : '') +
    (context.length
      ? `\n\nWhat the user wants you to know (their notes tagged #${CONTEXT_TAG}; one in a folder applies to work in that folder; get_context gives them again):\n\n${contextMarkdown(context)}`
      : `\n\nThe user can tag a note #${CONTEXT_TAG} to tell you what to know before working in its folder; get_context reads them.`) +
    (version ? `\n\n${version}` : '')
  ).trim()
}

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
        instructions: await instructions(ctx, key),
      })
    }
    case 'ping':
      return notification ? null : ok({})
    case 'tools/list':
      return ok({ tools: await toolsFor(ctx, key) })
    case 'tools/call': {
      const name = String(msg.params?.name ?? '')
      const args = (msg.params?.arguments ?? {}) as Json
      if (!(await toolsFor(ctx, key)).some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`)
      ctx.keys.used(key.id, name)
      try {
        return ok({ content: await callTool(ctx, key, name, args) })
      } catch (e) {
        if (!(e instanceof TaskError)) log.warn(`mcp ${name}: ${(e as Error).message}`)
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
  // a project's SessionStart hook (projects.ts): what to know, as plain text, for that project's key
  if (url.pathname === '/mcp/context' && req.method === 'GET' && !req.headers.origin) {
    const auth = req.headers.authorization ?? ''
    const key = ctx.keys.check(auth.startsWith('Bearer ') ? auth.slice(7).trim() : '')
    const text = key ? (ctx.projectContext?.(key) ?? null) : null
    if (key) ctx.keys.used(key.id, 'context')
    res.writeHead(text ? 200 : key ? 404 : 401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(text ?? (key ? 'This key isn’t a project’s.\n' : 'A Reconnotes key for AI apps is needed.\n'))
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
