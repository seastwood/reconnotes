import { api } from './api'
import { Store } from './store'
import { settings } from './settings'
import { biometricSecrets } from './biometric'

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
  log: { hash: string; subject: string; author: string; at: number; pushed: boolean }[]
  branches: string[]
  defaultBranch: string | null
  github: 'ok' | 'signed-out' | 'missing' | null
  /** git knows who commits */
  identity: boolean
}
/** Connect GitHub in the app (server: githubLogin.ts) */
export type GithubLogin =
  | { state: 'idle' }
  | { state: 'waiting'; code: string; url: string; expiresAt: number }
  | { state: 'finishing' }
  | { state: 'done'; login: string | null; identity: string | null }
  | { state: 'failed'; error: string }
export interface Session {
  name: string
  label: string
  windows: number
  attached: boolean
  created: number
}

/*
 * Where the unlock is kept:
 *  - for this visit (sessionStorage) – the usual;
 *  - remembered on this device (30 days unused): in the iPhone / iPad app behind
 *    Face ID in the Keychain, so opening takes a glance; in a browser in
 *    localStorage. The server accepts it only with this device's own key, and a
 *    new terminal password, Lock, or Forget (Settings › Sync › Terminal) ends it.
 */
const KEY = 'reconnotes.workspaceUnlock'
const REMEMBERED = 'reconnotes.workspaceRemembered'
const BIO_KEY = 'terminal:unlock'
type Unlock = { token: string | null; until: number }
export const unlockState = new Store<Unlock>(read())

function parse(raw: string | null): Unlock | null {
  try {
    const v = JSON.parse(raw ?? 'null') as { token: string | null; until: number } | null
    if (v && v.until > Date.now()) return v
  } catch {
    /* none */
  }
  return null
}

function read(): Unlock {
  try {
    const r = parse(localStorage.getItem(REMEMBERED))
    if (r?.token) return r
    return parse(sessionStorage.getItem(KEY)) ?? { token: null, until: 0 }
  } catch {
    return { token: null, until: 0 }
  }
}

export function setUnlock(v: Unlock) {
  unlockState.set(v)
  try {
    if (v.token) sessionStorage.setItem(KEY, JSON.stringify(v))
    else {
      sessionStorage.removeItem(KEY)
      localStorage.removeItem(REMEMBERED)
    }
  } catch {
    /* private mode */
  }
}

/** Is there a remembered unlock behind Face ID to ask for? */
export const rememberedWithFaceId = () => {
  const r = parse(localStorage.getItem(REMEMBERED))
  return Boolean(r && !r.token)
}

/** The remembered unlock, after Face ID. */
export async function unlockWithFaceId(): Promise<boolean> {
  const r = parse(localStorage.getItem(REMEMBERED))
  if (!r) return false
  const token = await biometricSecrets.read(BIO_KEY, 'Open the workspace')
  if (!token) return false
  setUnlock({ token, until: r.until })
  return true
}

export async function unlock(password: string, remember: boolean) {
  const r = await api<{ token: string; until: number; remembered: boolean }>('POST', '/api/terminal/unlock', { password, remember })
  setUnlock({ token: r.token, until: r.until })
  if (!r.remembered) return
  if (await biometricSecrets.available()) {
    // the token in the Keychain behind Face ID; here only that there is one
    await biometricSecrets.save(BIO_KEY, r.token)
    localStorage.setItem(REMEMBERED, JSON.stringify({ token: null, until: r.until }))
  } else localStorage.setItem(REMEMBERED, JSON.stringify({ token: r.token, until: r.until }))
}

export async function lock() {
  const token = unlockState.get().token
  setUnlock({ token: null, until: 0 })
  void biometricSecrets.remove(BIO_KEY)
  if (token) await wapi('POST', '/api/terminal/lock', undefined, token).catch(() => {})
}

/** A workspace call: the server's JSON API, with the unlock. */
export async function wapi<T>(method: string, path: string, body?: unknown, unlockToken?: string): Promise<T> {
  const token = unlockToken ?? unlockState.get().token ?? ''
  const res = await fetch(settings.get().serverUrl.replace(/\/$/, '') + path, {
    method,
    headers: { Authorization: `Bearer ${settings.get().token}`, 'X-Terminal-Unlock': token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const json = (await res.json().catch(() => ({}))) as { error?: string }
  if (res.status === 423) {
    setUnlock({ token: null, until: 0 })
    void biometricSecrets.remove(BIO_KEY)
  }
  if (!res.ok) throw Object.assign(new Error(json.error ?? `Server error ${res.status}`), { status: res.status })
  return json as T
}

export const q = (p: string) => encodeURIComponent(p)
