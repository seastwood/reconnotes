import { api } from './api'
import { Store } from './store'
import { settings } from './settings'

/**
 * The workspace's side of the server (projects.ts): calls carry the unlock
 * the terminal's password gave, kept for this tab only (sessionStorage), and
 * forgotten when the server says it's locked again.
 */

export interface Project {
  id: string
  name: string
  dir: string
  folderId: string | null
  memoryNoteId: string | null
  keyId: string | null
  createdAt: number
}
export interface DirEntry {
  name: string
  dir: boolean
  size: number
  mtime: number
}
export interface FileData {
  path: string
  content: string | null
  binary: boolean
  size: number
  mtime: number
  tooBig: boolean
}
export interface GitStatus {
  git: boolean
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: { path: string; x: string; y: string; from?: string }[]
  remote: string | null
  web: string | null
  pr: { url: string; number: number; title: string; state: string } | null
}
export interface Session {
  name: string
  label: string
  windows: number
  attached: boolean
  created: number
}

const KEY = 'reconnotes.workspaceUnlock'
export const unlockState = new Store<{ token: string | null; until: number }>(read())

function read(): { token: string | null; until: number } {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { token: string; until: number } | null
    if (v && v.until > Date.now()) return v
  } catch {
    /* none */
  }
  return { token: null, until: 0 }
}

export function setUnlock(v: { token: string | null; until: number }) {
  unlockState.set(v)
  if (v.token) sessionStorage.setItem(KEY, JSON.stringify(v))
  else sessionStorage.removeItem(KEY)
}

export async function unlock(password: string) {
  setUnlock(await api<{ token: string; until: number }>('POST', '/api/terminal/unlock', { password }))
}

export async function lock() {
  const token = unlockState.get().token
  setUnlock({ token: null, until: 0 })
  if (token) await wapi('POST', '/api/terminal/lock').catch(() => {})
}

/** A workspace call: the server's JSON API, with the unlock. */
export async function wapi<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = unlockState.get().token ?? ''
  const res = await fetch(settings.get().serverUrl.replace(/\/$/, '') + path, {
    method,
    headers: { Authorization: `Bearer ${settings.get().token}`, 'X-Terminal-Unlock': token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const json = (await res.json().catch(() => ({}))) as { error?: string }
  if (res.status === 423) setUnlock({ token: null, until: 0 })
  if (!res.ok) throw Object.assign(new Error(json.error ?? `Server error ${res.status}`), { status: res.status })
  return json as T
}

export const q = (p: string) => encodeURIComponent(p)
