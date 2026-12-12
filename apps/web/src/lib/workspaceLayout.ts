import { Store, useStore, safeLocalGet, safeLocalSet } from './store'
import { showToast } from './toast'

/**
 * Where the workspace sits, and how it's laid out inside
 * ======================================================
 *
 * Big screens (1100px+): the workspace can sit over the notes (full screen) or
 * be docked beside them – along the bottom (the usual), at the right or the
 * left. Drag its top bar to move it (ColumnDrag), or use the palette.
 *
 * Inside it (900px+): the side panel (Files, Git, Notes, Auto) is at the left
 * of the terminal tabs, or at their right, above or below them. Drag the side
 * panel's tab row onto a half of the tabs.
 *
 * Kept on this device.
 */

export type WsPlace = 'right' | 'left' | 'bottom'
export type WsSide = 'left' | 'right' | 'top' | 'bottom'

export interface WsLayout {
  /** beside the notes (big screens), not over them */
  docked: boolean
  place: WsPlace
  side: WsSide
}

const KEY = 'reconnotes.workspaceLayout'
/** where "docked" was kept before the layout had more in it */
const OLD_DOCKED = 'reconnotes.workspaceDocked'

export function cleanWsLayout(v: unknown): WsLayout {
  const raw = v && typeof v === 'object' ? (v as Partial<WsLayout>) : {}
  return {
    // docked along the bottom unless the user chose otherwise
    docked: raw.docked !== false,
    place: raw.place === 'left' || raw.place === 'right' ? raw.place : 'bottom',
    side: raw.side === 'right' || raw.side === 'top' || raw.side === 'bottom' ? raw.side : 'left',
  }
}

function initial(): WsLayout {
  const saved = safeLocalGet<unknown>(KEY, null)
  if (saved) return cleanWsLayout(saved)
  // the old setting was only "beside the notes" (always at the right); without it, the new default
  if (safeLocalGet<{ v: boolean } | null>(OLD_DOCKED, null)?.v === true) return cleanWsLayout({ docked: true, place: 'right' })
  return cleanWsLayout({})
}

/** Big screens: was the workspace showing when the app was last left? It opens again (the first time too). */
const SHOWN = 'reconnotes.workspaceShown'
export const wasWorkspaceShown = () => safeLocalGet<{ v: boolean }>(SHOWN, { v: true }).v
export const rememberWorkspaceShown = (v: boolean) => safeLocalSet(SHOWN, { v })

export const wsLayout = new Store<WsLayout>(initial())
export const useWsLayout = () => useStore(wsLayout, (s) => s)

export function setWsLayout(patch: Partial<WsLayout>) {
  const next = cleanWsLayout({ ...wsLayout.get(), ...patch })
  wsLayout.set(next)
  safeLocalSet(KEY, next)
  // terminals fit themselves to their new size
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
}

/** a move the user made, with Undo on the toast */
export function moveWorkspace(patch: Partial<WsLayout>, text: string) {
  const before = wsLayout.get()
  setWsLayout(patch)
  showToast(text, () => setWsLayout(before))
}

export const PLACE_TEXT: Record<WsPlace, string> = {
  right: 'Workspace at the right of the notes',
  left: 'Workspace at the left of the notes',
  bottom: 'Workspace along the bottom',
}
export const SIDE_TEXT: Record<WsSide, string> = {
  left: 'Files, Git… at the left of the tabs',
  right: 'Files, Git… at the right of the tabs',
  top: 'Files, Git… above the tabs',
  bottom: 'Files, Git… below the tabs',
}
