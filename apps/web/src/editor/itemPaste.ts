import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'

/**
 * Text with line breaks pasted into a checklist item's line (or a list item's)
 * stays in that item: each line becomes a line break (as Shift+Enter makes),
 * not a paragraph of its own that sits under the item without a checkbox.
 * Only for text – paragraphs and headings; a paste with lists, pictures,
 * tables… goes in as it is. One line needs nothing done.
 */
export function pasteIntoItemLine(view: EditorView, slice: Slice | null, text: string): boolean {
  const { $from, $to } = view.state.selection
  if (!$from.sameParent($to) || !$from.parent.isTextblock || $from.depth < 2) return false
  const item = $from.node(-1)
  if ((item.type.name !== 'taskItem' && item.type.name !== 'listItem') || $from.index(-1) !== 0) return false
  const schema = view.state.schema
  const br = schema.nodes.hardBreak
  if (!br) return false
  // the lines, each as inline content (empty: a blank line)
  let lines: Fragment[]
  if (slice) {
    const blocks: PMNode[] = []
    let ok = true
    slice.content.forEach((n) => {
      if (n.isTextblock && n.type.name !== 'codeBlock') blocks.push(n)
      else ok = false
    })
    if (!ok) return false
    lines = blocks.map((b) => b.content)
  } else {
    lines = text.replace(/\r\n?/g, '\n').split('\n').map((l) => (l ? Fragment.from(schema.text(l)) : Fragment.empty))
  }
  // no blank lines at either end, and never two in a row
  while (lines.length && !lines[0].size) lines.shift()
  while (lines.length && !lines[lines.length - 1].size) lines.pop()
  lines = lines.filter((l, i) => l.size || lines[i - 1]?.size)
  if (lines.length < 2) return false
  const inline: PMNode[] = []
  lines.forEach((l, i) => {
    if (i) inline.push(br.create())
    l.forEach((n) => {
      if ($from.parent.type.allowsMarks(n.marks)) inline.push(n)
      else inline.push(n.mark([]))
    })
  })
  const tr = view.state.tr.replaceSelection(new Slice(Fragment.from(inline), 0, 0))
  view.dispatch(tr.scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'))
  return true
}
