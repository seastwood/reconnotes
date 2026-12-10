import type { FolderData } from '@reconnotes/core'
import { api } from './api'
import { isSyncConfigured } from './settings'
import { Store, useStore } from './store'

/**
 * The AI apps that may read your notes over MCP (Settings › AI agents › AI
 * apps), kept here so the folder list can say which of them see a folder.
 * The server decides access the same way (mcp.ts, viewFor).
 */
export interface AiApp {
  id: string
  name: string
  all: boolean
  folders: string[]
  tasks: boolean
  askAi: boolean
  aiWork: boolean
  aiTasks: boolean
  createdAt: number
  lastSeen: number | null
  lastTool: string | null
  revokedAt: number | null
}

export const aiAppsStore = new Store<{ apps: AiApp[]; yourAi: boolean }>({ apps: [], yourAi: false })
export const useAiApps = () => useStore(aiAppsStore, (s) => s.apps)
/** Does the server have an AI of its own (Settings › AI agents) that can take to-dos? */
export const useYourAi = () => useStore(aiAppsStore, (s) => s.yourAi)

export function setAiApps(apps: AiApp[]) {
  aiAppsStore.set({ ...aiAppsStore.get(), apps })
}

export async function refreshAiApps(): Promise<void> {
  if (!isSyncConfigured()) return
  try {
    setAiApps((await api<{ keys: AiApp[] }>('GET', '/api/agent-keys')).keys)
  } catch {
    /* offline, or an older server: as it was */
  }
  try {
    const health = await api<{ yourAi?: boolean }>('GET', '/api/health')
    aiAppsStore.set({ ...aiAppsStore.get(), yourAi: Boolean(health.yourAi) })
  } catch {
    /* as it was */
  }
}

export interface FolderAccess {
  app: AiApp
  /** shared with it by name (not through a folder it's in, or All notes) */
  direct: boolean
  /** how: "All notes", "this folder", "through Projects" */
  via: string
}

/** Which live AI apps can see this folder, and how. */
export function aiAccessTo(folderId: string, folders: Pick<FolderData, 'id' | 'name' | 'parentId' | 'lock' | 'noSearch'>[], apps: AiApp[]): FolderAccess[] {
  const byId = new Map(folders.map((f) => [f.id, f]))
  // the folder and the ones it's in, innermost first
  const chain: typeof folders = []
  const seen = new Set<string>()
  for (let cur = byId.get(folderId); cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
    seen.add(cur.id)
    chain.push(cur)
  }
  // password-protected (it or a folder it's in): never shared
  if (chain.some((f) => f.lock)) return []
  const out: FolderAccess[] = []
  for (const app of apps) {
    if (app.revokedAt) continue
    const hit = chain.find((f) => app.folders.includes(f.id))
    if (hit) out.push({ app, direct: hit.id === folderId, via: hit.id === folderId ? 'this folder' : `through “${hit.name || 'Untitled folder'}”` })
    else if (app.all && !chain.some((f) => f.noSearch)) out.push({ app, direct: false, via: 'All notes' })
  }
  return out
}
