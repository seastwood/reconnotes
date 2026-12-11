import type { Node as PMNode } from '@tiptap/pm/model'
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'

/**
 * What the ⋯ menu of a checklist item does to it (ItemCopyButton): delete it,
 * duplicate it, move it up or down among its neighbours, add an item below.
 * `item` is the position just inside the item (as itemHere gives it). Each one
 * returns a transaction, or null when it can't be done there. Kept free of app
 * imports, so it can be tested on its own.
 */

/** an item's AI state (aiStatus, aiId…) isn't copied: a copy is a new to-do */
const AI_ATTR = /^ai[A-Z]/

interface At {
  node: PMNode
  /** the position before the item */
  from: number
  to: number
  list: PMNode
  /** the position before its list */
  listFrom: number
  index: number
}

export function itemAt(state: EditorState, item: number): At | null {
  if (item < 1 || item > state.doc.content.size) return null
  const from = item - 1
  const node = state.doc.nodeAt(from)
  if (!node || node.type.name !== 'taskItem') return null
  const $from = state.doc.resolve(from)
  const list = $from.parent
  if (list.type.name !== 'taskList') return null
  return { node, from, to: from + node.nodeSize, list, listFrom: $from.before(), index: $from.index() }
}

/** the cursor's offset into the item, to put it back where it was after a move */
function keepCursor(tr: Transaction, state: EditorState, at: At, newFrom: number) {
  const off = state.selection.from - at.from
  if (off <= 0 || off >= at.node.nodeSize) return tr
  return tr.setSelection(TextSelection.near(tr.doc.resolve(newFrom + off)))
}

/** The items nested under this one, which deleting it keeps (moved up into its place). */
export function itemsUnder(node: PMNode): PMNode[] {
  const kids: PMNode[] = []
  node.forEach((c) => {
    if (c.type.name === 'taskList') c.forEach((k) => void kids.push(k))
  })
  return kids
}

/**
 * Just the item: what's nested under it moves up one level into its place.
 * With nothing under it, its list goes too when it was the only item in it.
 */
export function deleteItem(state: EditorState, item: number): Transaction | null {
  const at = itemAt(state, item)
  if (!at) return null
  const tr = state.tr
  const kids = itemsUnder(at.node)
  if (kids.length) {
    tr.replaceWith(at.from, at.to, kids)
    return tr.setSelection(TextSelection.near(tr.doc.resolve(at.from + 2))).scrollIntoView()
  }
  if (at.list.childCount > 1) tr.delete(at.from, at.to)
  else {
    // a list can't be empty: the whole list goes – and if it was all the note had, an empty line stays
    const listTo = at.listFrom + at.list.nodeSize
    if (state.doc.childCount === 1 && at.listFrom === 0) tr.replaceWith(0, listTo, state.schema.nodes.paragraph.create())
    else tr.delete(at.listFrom, listTo)
  }
  const pos = Math.min(at.from, tr.doc.content.size)
  return tr.setSelection(TextSelection.near(tr.doc.resolve(pos), -1)).scrollIntoView()
}

/** A copy of the item (with what's under it) right after it, unticked, not handed to AI. */
export function duplicateItem(state: EditorState, item: number): Transaction | null {
  const at = itemAt(state, item)
  if (!at) return null
  const attrs: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(at.node.attrs)) attrs[k] = AI_ATTR.test(k) ? null : v
  attrs.checked = false
  const copy = at.node.type.create(attrs, at.node.content, at.node.marks)
  const tr = state.tr.insert(at.to, copy)
  return tr.setSelection(TextSelection.near(tr.doc.resolve(at.to + 2))).scrollIntoView()
}

/** Swap the item with the one above (-1) or below (1) it in its list. */
export function moveItem(state: EditorState, item: number, dir: -1 | 1): Transaction | null {
  const at = itemAt(state, item)
  if (!at) return null
  const j = at.index + dir
  if (j < 0 || j >= at.list.childCount) return null
  const other = at.list.child(j)
  if (dir < 0) {
    const otherFrom = at.from - other.nodeSize
    const tr = state.tr.replaceWith(otherFrom, at.to, [at.node, other])
    return keepCursor(tr, state, at, otherFrom).scrollIntoView()
  }
  const tr = state.tr.replaceWith(at.from, at.to + other.nodeSize, [other, at.node])
  return keepCursor(tr, state, at, at.from + other.nodeSize).scrollIntoView()
}

export const canMove = (state: EditorState, item: number, dir: -1 | 1) => {
  const at = itemAt(state, item)
  return !!at && at.index + dir >= 0 && at.index + dir < at.list.childCount
}

/** A new empty item right after this one (after what's under it), with the cursor in it. */
export function addItemBelow(state: EditorState, item: number): Transaction | null {
  const at = itemAt(state, item)
  if (!at) return null
  const { taskItem, paragraph } = state.schema.nodes
  const tr = state.tr.insert(at.to, taskItem.create({ checked: false }, paragraph.create()))
  return tr.setSelection(TextSelection.create(tr.doc, at.to + 2)).scrollIntoView()
}

/**
 * A new item at the end of the list that ends at `listEnd` (the position just after
 * it), with the cursor in it – or, when its last item is still empty, the cursor
 * there instead of a second empty one.
 */
export function addItemAtEnd(state: EditorState, listEnd: number): Transaction | null {
  if (listEnd < 1 || listEnd > state.doc.content.size) return null
  const list = state.doc.resolve(listEnd).nodeBefore
  if (!list || list.type.name !== 'taskList') return null
  const last = list.lastChild
  const inside = listEnd - 1 // just inside the list's end
  if (last && last.childCount === 1 && last.firstChild?.isTextblock && !last.firstChild.content.size) {
    return state.tr.setSelection(TextSelection.create(state.doc, inside - last.nodeSize + 2)).scrollIntoView()
  }
  const { taskItem, paragraph } = state.schema.nodes
  const tr = state.tr.insert(inside, taskItem.create({ checked: false }, paragraph.create()))
  return tr.setSelection(TextSelection.create(tr.doc, inside + 2)).scrollIntoView()
}
