import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { addItemAtEnd } from './itemActions'

const key = new PluginKey('itemAddRow')

/**
 * A "+ Add item" row under each checklist (the outer ones: not under nested lists):
 * one tap puts a new empty item at the end of the list with the cursor in it, so
 * you don't have to get the cursor to the end of the last item and press Enter.
 * Hidden in read-only notes (styles.css: .item-add).
 */
export const ItemAddRow = Extension.create({
  name: 'itemAddRow',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key,
        props: {
          decorations(state) {
            const widgets: Decoration[] = []
            state.doc.descendants((node, pos, parent) => {
              if (node.type.name === 'taskList') {
                if (parent?.type.name !== 'taskItem') {
                  const end = pos + node.nodeSize
                  widgets.push(Decoration.widget(end, (view, getPos) => addRow(view, getPos), { side: -1, key: `item-add-${node.attrs.kind ?? ''}`, ignoreSelection: true }))
                }
                return false
              }
              return node.isBlock && !node.isTextblock
            })
            return DecorationSet.create(state.doc, widgets)
          },
        },
      }),
    ]
  },
})

function addRow(view: import('@tiptap/pm/view').EditorView, getPos: () => number | undefined) {
  const row = document.createElement('div')
  row.className = 'item-add'
  row.contentEditable = 'false'
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'item-add-button'
  b.setAttribute('aria-label', 'Add an item to this list')
  b.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg><span>Add item</span>'
  // keep the note's focus (and the phone's keyboard) while the finger is down
  b.addEventListener('mousedown', (e) => e.preventDefault())
  b.addEventListener('click', (e) => {
    e.preventDefault()
    if (!view.editable) return
    const end = getPos()
    if (end == null) return
    const tr = addItemAtEnd(view.state, end)
    if (!tr) return
    view.dispatch(tr)
    view.focus()
  })
  row.append(b)
  return row
}
