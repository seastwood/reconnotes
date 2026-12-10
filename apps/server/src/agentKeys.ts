import crypto from 'node:crypto'
import type { Store } from './store'

/**
 * Keys for AI apps (MCP)
 * ======================
 *
 * An AI app – Claude Code, Claude Desktop, another MCP client – connects to
 * the server's MCP address with a key of its own. Unlike a device key it opens
 * nothing else on the server (not the app's API, not sync), and it sees only
 * the folders chosen for it: all notes, or some folders and what's inside
 * them. Notes in password-protected folders and in the trash are never
 * shown to it. Switching a key off takes effect at once. Only a hash of each
 * key is stored.
 */

export interface AgentKeyRow {
  id: string
  name: string
  /** every note (except locked folders); else only `folders` */
  all: boolean
  /** folder ids, each with its subfolders */
  folders: string[]
  /** may claim to-dos marked Ready for AI, finish them and write results */
  tasks: boolean
  /** may ask your AI (the models on this server) about the notes it may see */
  askAi: boolean
  /** may hand your AI text jobs (summarise, extract, draft…) */
  aiWork: boolean
  /** may pass to-dos on to your AI (with `tasks`) */
  aiTasks: boolean
  /** may add to notes and make notes, in the folders it sees */
  write: boolean
  createdAt: number
  lastSeen: number | null
  /** the last thing it did ("search_notes", "read_note"…) */
  lastTool: string | null
  revokedAt: number | null
}

interface Row {
  id: string
  name: string
  access: string
  created_at: number
  last_seen: number | null
  last_tool: string | null
  revoked_at: number | null
}

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')
const FOLDER_ID = /^[a-z0-9]{8,64}$/

/** what a key may do, besides reading (each off unless given) */
export const KEY_PERMISSIONS = ['tasks', 'askAi', 'aiWork', 'aiTasks', 'write'] as const
export type KeyPermission = (typeof KEY_PERMISSIONS)[number]
export type KeyAccess = { all: boolean; folders: string[] } & Record<KeyPermission, boolean>

function readAccess(s: string): KeyAccess {
  let a: Record<string, unknown> = {}
  try {
    a = JSON.parse(s) as Record<string, unknown>
  } catch {
    /* nothing allowed */
  }
  return accessOf(a)
}

const accessOf = (a: Record<string, unknown>): KeyAccess => ({
  all: a.all === true,
  folders: Array.isArray(a.folders) ? [...new Set(a.folders.map(String).filter((f) => FOLDER_ID.test(f)))].slice(0, 500) : [],
  ...(Object.fromEntries(KEY_PERMISSIONS.map((p) => [p, a[p] === true])) as Record<KeyPermission, boolean>),
})

const toRow = (r: Row): AgentKeyRow => ({
  id: r.id,
  name: r.name,
  ...readAccess(r.access),
  createdAt: r.created_at,
  lastSeen: r.last_seen,
  lastTool: r.last_tool,
  revokedAt: r.revoked_at,
})

export class AgentKeys {
  /** token hash → key id, for live keys */
  private byHash = new Map<string, string>()
  private seen = new Map<string, number>()

  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        access TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen INTEGER,
        last_tool TEXT,
        revoked_at INTEGER
      );
    `)
    this.reload()
  }

  private reload() {
    this.byHash.clear()
    const rows = this.store.db.prepare('SELECT id, token_hash FROM agent_keys WHERE revoked_at IS NULL').all() as { id: string; token_hash: string }[]
    for (const r of rows) this.byHash.set(r.token_hash, r.id)
  }

  /** The live key this token belongs to (null: none). */
  check(token: string): AgentKeyRow | null {
    if (!token) return null
    const id = this.byHash.get(hash(token))
    return id ? this.get(id) : null
  }

  get(id: string): AgentKeyRow | null {
    const r = this.store.db.prepare('SELECT * FROM agent_keys WHERE id = ?').get(id) as Row | undefined
    return r ? toRow(r) : null
  }

  /** Remember when it was last here and what it did (at most every few seconds). */
  used(id: string, tool: string) {
    const now = Date.now()
    if ((this.seen.get(id) ?? 0) > now - 5_000 && tool === 'connect') return
    this.seen.set(id, now)
    this.store.db.prepare('UPDATE agent_keys SET last_seen = ?, last_tool = ? WHERE id = ?').run(now, tool, id)
  }

  list(): AgentKeyRow[] {
    return (this.store.db.prepare('SELECT * FROM agent_keys ORDER BY revoked_at IS NOT NULL, created_at DESC').all() as Row[]).map(toRow)
  }

  /** A new key. The key itself is returned only now. */
  add(name: string, access: Partial<KeyAccess>): { key: AgentKeyRow; token: string } {
    const id = crypto.randomBytes(9).toString('hex')
    const token = `rna_${crypto.randomBytes(24).toString('base64url')}`
    const now = Date.now()
    this.store.db
      .prepare('INSERT INTO agent_keys (id, name, token_hash, access, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, clean(name), hash(token), accessJson(access), now)
    this.byHash.set(hash(token), id)
    return { key: this.get(id)!, token }
  }

  update(id: string, patch: { name?: string } & Partial<KeyAccess>): boolean {
    const cur = this.get(id)
    if (!cur) return false
    const name = patch.name === undefined ? cur.name : clean(patch.name)
    const next: Record<string, unknown> = { all: cur.all, folders: cur.folders }
    for (const p of KEY_PERMISSIONS) next[p] = cur[p]
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && k !== 'name') next[k] = v
    const access = accessJson(next)
    return this.store.db.prepare('UPDATE agent_keys SET name = ?, access = ? WHERE id = ?').run(name, access, id).changes > 0
  }

  revoke(id: string): boolean {
    const changed = this.store.db.prepare('UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id).changes > 0
    this.reload()
    return changed
  }

  /** Forget a switched-off key altogether. */
  remove(id: string): boolean {
    const removed = this.store.db.prepare('DELETE FROM agent_keys WHERE id = ? AND revoked_at IS NOT NULL').run(id).changes > 0
    this.reload()
    return removed
  }
}

const clean = (name: string) => String(name ?? '').trim().slice(0, 60) || 'AI app'
const accessJson = (a: Record<string, unknown>) => JSON.stringify(accessOf(a))
