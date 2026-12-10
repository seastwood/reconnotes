import { Extension } from '@tiptap/core'
import type { EditorState } from '@tiptap/pm/state'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

/**
 * The checklist item the cursor is in (the innermost, with text on its first line):
 * where ItemCopyButton shows its Copy button – and, when it can be handed to AI,
 * the Ready for AI button beside it. `item` is the position just inside the item.
 */
export function itemHere(state: EditorState): { item: number; end: number; ai: boolean } | null {
  const { selection } = state
  if (!selection.empty) return null
  const $pos = selection.$from
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d)
    if (node.type.name !== 'taskItem') continue
    const first = node.firstChild
    if (!first?.isTextblock || !first.content.size) return null
    const list = $pos.node(d - 1)
    const ai = !node.attrs.aiStatus && list?.type.name === 'taskList' && list.attrs.kind !== 'list'
    const item = $pos.start(d)
    return { item, end: item + first.nodeSize - 1, ai }
  }
  return null
}

const key = new PluginKey('itemButtonsRoom')

/**
 * Room for the item's buttons on its first line only (styles.css: li.item-here): the
 * rest of the item – and every other item – runs to the right edge of the note.
 */
export const ItemButtonsRoom = Extension.create({
  name: 'itemButtonsRoom',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key,
        props: {
          decorations(state) {
            const at = itemHere(state)
            if (!at) return null
            const from = at.item - 1
            const node = state.doc.nodeAt(from)
            if (!node) return null
            return DecorationSet.create(state.doc, [Decoration.node(from, from + node.nodeSize, { class: at.ai ? 'item-here two' : 'item-here' })])
          },
        },
      }),
    ]
  },
})
