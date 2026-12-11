import { Store } from './store'

/** Open the terminal on the server from anywhere (Settings, the command list): App.tsx listens. */
export const openTerminal = () => window.dispatchEvent(new Event('reconnotes:terminal'))

/** Open the workspace (projects: code, terminals and notes) from anywhere: App.tsx listens. */
export const openWorkspace = () => window.dispatchEvent(new Event('reconnotes:workspace'))

/** A to-do an AI is working on, to watch in the workspace: the agent key that claimed it (aiKey) and its name. */
export interface WatchRequest {
  key: string | null
  by: string
  /** or straight to this project (a running automation's) */
  project?: string
  /** the to-do (its aiId): the run started for it is the one to watch */
  task?: string
}
let pendingWatch: WatchRequest | null = null
/** Open the workspace on the work of the AI that claimed a to-do: its project, and the automation's terminal if one is running. */
export function watchAiWork(w: WatchRequest) {
  pendingWatch = w
  openWorkspace()
  // already open (or hidden): it takes the request now; just mounted: it takes it when it starts
  window.dispatchEvent(new Event('reconnotes:watch-ai'))
}
/** Open the workspace on a running automation's terminal. */
export function watchAutomation(a: { name: string; projectId: string }) {
  watchAiWork({ key: null, by: a.name, project: a.projectId })
}
/** Workspace.tsx: the waiting request, once. */
export function takeWatch(): WatchRequest | null {
  const w = pendingWatch
  pendingWatch = null
  return w
}

const HIDE = 'reconnotes.hideWorkspace'
const read = () => {
  try {
    return localStorage.getItem(HIDE) === '1'
  } catch {
    return false
  }
}
/** Workspace in the sidebar: shown unless hidden (from its setup checklist; Settings › Sync › Terminal shows it again). */
export const workspaceHidden = new Store<{ hidden: boolean }>({ hidden: read() })
export function hideWorkspace(hidden: boolean) {
  try {
    if (hidden) localStorage.setItem(HIDE, '1')
    else localStorage.removeItem(HIDE)
  } catch {
    /* private mode: for now only */
  }
  workspaceHidden.set({ hidden })
}
