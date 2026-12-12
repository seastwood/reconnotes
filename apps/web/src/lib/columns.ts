import { Store, useStore, safeLocalGet, safeLocalSet } from './store'
import { showToast } from './toast'

/**
 * Stacked columns
 * ===============
 *
 * On a computer or iPad the folders, the notes list and the chat can share one
 * column, one above the other, so the note keeps its width when they're all
 * open. Drag a column by its header onto the top or bottom half of another
 * column; drop it on the note to give it its own column again. Every move can
 * be undone (toast), and "Put the columns side by side again" resets it all.
 *
 * `left` is the columns left of the note, left to right, each one its panels
 * top to bottom. The chat isn't in `left` when it sits on its own at the right
 * of the note (the usual place). Kept on this device.
 */

export type PanelId = 'folders' | 'notes' | 'chat'
export type Drop = 'above' | 'below'

export interface ColumnLayout {
  left: PanelId[][]
  /** how much of its column's height each panel takes (relative; 1 = an equal share) */
  weights: Partial<Record<PanelId, number>>
}

const KEY = 'reconnotes.columnLayout'
export const DEFAULT_LAYOUT: ColumnLayout = { left: [['folders'], ['notes']], weights: {} }
export const PANEL_NAME: Record<PanelId, string> = { folders: 'Folders', notes: 'Notes', chat: 'Chat' }

/** A saved layout made sound again: each of folders/notes exactly once, the chat at most once, no empty columns. */
export function cleanLayout(v: unknown): ColumnLayout {
  const raw = v && typeof v === 'object' ? (v as Partial<ColumnLayout>) : {}
  const seen = new Set<PanelId>()
  const left: PanelId[][] = []
  for (const col of Array.isArray(raw.left) ? raw.left : []) {
    if (!Array.isArray(col)) continue
    const c = col.filter((p): p is PanelId => (p === 'folders' || p === 'notes' || p === 'chat') && !seen.has(p) && (seen.add(p), true))
    // the chat alone at the left of the note: it goes back to its place at the right
    if (c.length && !(c.length === 1 && c[0] === 'chat')) left.push(c)
  }
  if (!seen.has('notes')) left.push(['notes'])
  if (!seen.has('folders')) left.unshift(['folders'])
  const weights: ColumnLayout['weights'] = {}
  for (const [k, w] of Object.entries(raw.weights ?? {})) if (typeof w === 'number' && w > 0.05 && w < 20) weights[k as PanelId] = w
  return { left, weights }
}

export const columnLayout = new Store<ColumnLayout>(cleanLayout(safeLocalGet<unknown>(KEY, DEFAULT_LAYOUT)))
export const useColumnLayout = () => useStore(columnLayout, (s) => s)

export function setColumnLayout(next: ColumnLayout) {
  const clean = cleanLayout(next)
  columnLayout.set(clean)
  safeLocalSet(KEY, clean)
}

/** the layout with `p` taken out (an emptied column goes too) */
function without(l: ColumnLayout, p: PanelId): PanelId[][] {
  return l.left.map((c) => c.filter((x) => x !== p)).filter((c) => c.length)
}

/** `p` put above or below `target`, in target's column */
export function stackPanel(l: ColumnLayout, p: PanelId, target: PanelId, where: Drop): ColumnLayout {
  if (p === target) return l
  const left = without(l, p)
  let col = left.find((c) => c.includes(target))
  if (!col) {
    // the target is the chat at the right: it joins the left columns, with p, after the notes
    col = [target]
    left.push(col)
  }
  const i = col.indexOf(target)
  col.splice(where === 'above' ? i : i + 1, 0, p)
  return { ...l, left }
}

/** `p` in a column of its own again: folders first, notes after them, the chat back at the right */
export function unstackPanel(l: ColumnLayout, p: PanelId): ColumnLayout {
  const left = without(l, p)
  if (p === 'folders') left.unshift(['folders'])
  else if (p === 'notes') {
    const f = left.findIndex((c) => c.includes('folders'))
    left.splice(f + 1, 0, ['notes'])
  }
  const weights = { ...l.weights }
  delete weights[p]
  return { left, weights }
}

/** the column `p` is in (null: the chat at the right) */
export const columnOf = (l: ColumnLayout, p: PanelId) => l.left.find((c) => c.includes(p)) ?? null
/** shares its column with another panel (or is the chat moved to the left) */
export const isStacked = (l: ColumnLayout, p: PanelId) => {
  const c = columnOf(l, p)
  return Boolean(c && (c.length > 1 || p === 'chat'))
}
export const hasStacks = (l: ColumnLayout) => l.left.some((c) => c.length > 1) || l.left.some((c) => c.includes('chat'))

/** "Folders and Notes" */
export function sayColumn(c: PanelId[]) {
  const n = c.map((p) => PANEL_NAME[p])
  return n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`
}

/** a change of layout the user made, with Undo on the toast */
export function moveColumns(next: ColumnLayout, text: string) {
  const before = columnLayout.get()
  setColumnLayout(next)
  showToast(text, () => setColumnLayout(before))
}
