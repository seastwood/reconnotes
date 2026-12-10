import { Store } from './store'

/** Open the terminal on the server from anywhere (Settings, the command list): App.tsx listens. */
export const openTerminal = () => window.dispatchEvent(new Event('reconnotes:terminal'))

/** Open the workspace (projects: code, terminals and notes) from anywhere: App.tsx listens. */
export const openWorkspace = () => window.dispatchEvent(new Event('reconnotes:workspace'))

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
