import type http from 'node:http'
import fs from 'node:fs'
import * as Y from 'yjs'
import { WORKSPACE_DOC, effectiveFolderId, folderRules, getContent, getStrokes, listFolders, noteDocName, noteToMarkdown, type FolderData, type NoteData } from '@reconnotes/core'
import type { AgentKeyRow, AgentKeys } from './agentKeys'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import { renderDrawingPng } from './ai'
import { fitForAi } from './images'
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
}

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

async function callTool(ctx: Ctx, key: AgentKeyRow, name: string, args: Json): Promise<Content[]> {
  const v = viewFor(ctx.sync, key)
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

const INSTRUCTIONS =
  'Reconnotes is the user’s notes app. Use these tools to find and read their notes: list_folders to see what is shared, list_notes and search_notes to find notes, read_note for a whole note with its pictures. Notes often hold to-do lists ("- [ ]" open, "- [x]" done) the user wants worked on. Access is read only.'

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
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return notification ? null : ok({})
    case 'tools/list':
      return ok({ tools: TOOLS })
    case 'tools/call': {
      const name = String(msg.params?.name ?? '')
      const args = (msg.params?.arguments ?? {}) as Json
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`)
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
