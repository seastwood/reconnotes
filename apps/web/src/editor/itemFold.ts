import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'

/**
 * Long to-do items fold
 * =====================
 *
 * A to-do that runs long (a pasted prompt, a log, lines nested under it) gets a small "Collapse" under it.
 * Folded, it shows its first three lines and a "Show all" – the rest is hidden, not removed. The fold is
 * kept on the item (its `folded` attribute), so it stays folded on your other devices too.
 * In a read-only note the fold can't be changed in the note, so "Show all" opens it just here.
 */

/** this much text (or this many lines under the first) makes an item long enough to fold */
const LONG_CHARS = 280
const LONG_BLOCKS = 4

export const isLongItem = (node: PMNode) => {
  if (node.textContent.length > LONG_CHARS) return true
  let lines = 0
  node.descendants((n) => {
    if (n.isTextblock) lines++
    return !n.isTextblock
  })
  return lines > LONG_BLOCKS
}

interface FoldState {
  /** read-only notes: items opened here (by position) */
  opened: Set<number>
  decos: DecorationSet
}

const foldKey = new PluginKey<FoldState>('itemFold')

function build(doc: PMNode, sel: { from: number; to: number }, opened: Set<number>, editable: boolean): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'taskItem') return true
    const folded = Boolean(node.attrs.folded) && !opened.has(pos)
    // read only: only a folded item has a button (to open it here); editable: any long item can fold
    if (editable ? !node.attrs.folded && !isLongItem(node) : !node.attrs.folded) return true
    // the cursor in a hidden part (moved there with the keys): show it, or you'd type blind
    const first = node.firstChild
    const firstEnd = pos + 1 + (first?.nodeSize ?? 0)
    const hiddenCursor = sel.to > firstEnd && sel.from < pos + node.nodeSize
    const shut = folded && !hiddenCursor
    if (shut) decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'item-folded' }))
    decos.push(
      Decoration.widget(pos + node.nodeSize - 1, (view) => toggle(view, shut), {
        side: 1,
        ignoreSelection: true,
        key: `fold:${shut ? 'shut' : 'open'}`,
      }),
    )
    return true
  })
  return DecorationSet.create(doc, decos)
}

function toggle(view: EditorView, shut: boolean): HTMLElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'item-fold'
  b.contentEditable = 'false'
  b.textContent = shut ? 'Show all' : 'Collapse'
  b.title = shut ? 'Show the whole item' : 'Fold this long item to its first lines'
  b.addEventListener('mousedown', (e) => e.preventDefault())
  // on a phone the tap is handled here, so it doesn't put the cursor in the note (and bring up the keyboard)
  let start: { x: number; y: number } | null = null
  b.addEventListener('touchstart', (e) => (start = { x: e.touches[0].clientX, y: e.touches[0].clientY }), { passive: true })
  b.addEventListener('touchend', (e) => {
    const t = e.changedTouches[0]
    // a scroll that ends on it isn't a tap
    if (!start || !t || Math.hypot(t.clientX - start.x, t.clientY - start.y) > 10) return
    if (e.cancelable) e.preventDefault()
    e.stopPropagation()
    act()
  })
  b.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    act()
  })
  const act = () => {
    // where the item is now (the note may have changed since the button was drawn)
    const $at = view.state.doc.resolve(view.posAtDOM(b, 0))
    for (let d = $at.depth; d > 0; d--) {
      const n = $at.node(d)
      if (n.type.name !== 'taskItem') continue
      const pos = $at.before(d)
      if (!view.editable) {
        view.dispatch(view.state.tr.setMeta(foldKey, pos))
        return
      }
      const tr = view.state.tr.setNodeMarkup(pos, undefined, { ...n.attrs, folded: shut ? null : true })
      // folding with the cursor in a part that is about to hide: put it at the end of the first line
      if (!shut && n.firstChild) {
        const firstEnd = pos + 1 + n.firstChild.nodeSize
        if (view.state.selection.to > firstEnd && view.state.selection.from < pos + n.nodeSize) {
          tr.setSelection(TextSelection.create(tr.doc, firstEnd - 1))
        }
      }
      view.dispatch(tr)
      return
    }
  }
  return b
}

export function itemFoldPlugin(isEditable: () => boolean) {
  return new Plugin<FoldState>({
    key: foldKey,
    state: {
      init: (_, state) => ({ opened: new Set(), decos: build(state.doc, state.selection, new Set(), isEditable()) }),
      apply: (tr, old, _, state) => {
        const open = tr.getMeta(foldKey) as number | undefined
        if (open === undefined && !tr.docChanged && !tr.selectionSet) return old
        const editable = isEditable()
        let opened = old.opened
        if (tr.docChanged && opened.size) opened = new Set([...opened].map((p) => tr.mapping.map(p)))
        if (typeof open === 'number') {
          opened = new Set(opened)
          if (opened.has(open)) opened.delete(open)
          else opened.add(open)
        }
        return { opened, decos: build(state.doc, state.selection, opened, editable) }
      },
    },
    props: { decorations: (state) => foldKey.getState(state)?.decos },
  })
}
