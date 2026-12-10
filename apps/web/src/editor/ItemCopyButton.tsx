import { useEffect, useRef, useState } from 'react'
import { useEditorState, type Editor } from '@tiptap/react'
import { ArrowDown, ArrowUp, Bot, Check, Copy, CopyPlus, Cpu, IndentDecrease, IndentIncrease, MoreHorizontal, Plus, Trash2 } from 'lucide-react'
import type { Transaction } from '@tiptap/pm/state'
import type * as Y from 'yjs'
import { copyChecklistItem } from './checklistCopy'
import { handToAi, startNow } from './aiTask'
import { itemHere } from './itemButtonsRoom'
import { addItemBelow, canMove, deleteItem, duplicateItem, itemAt, moveItem } from './itemActions'
import { Popover } from '../components/Popover'
import { useYourAi } from '../lib/aiApps'
import { showActionToast } from '../lib/toast'

/**
 * A small ⋯ button next to the checklist item the cursor is in, with the item's
 * menu: copy it (a plain tap, which iOS lets copy – pressing and holding the
 * checkbox does too, where it can), add an item below, duplicate, move up or
 * down, indent or outdent, give it to your AI, delete it with what's under it. It sits at the right edge, level with the item's first line,
 * in room kept free beside that line only (itemButtonsRoom.ts) – so it doesn't
 * move as you type and is never over what you're reading or editing, while the
 * rest of the item still uses the note's whole width.
 */
export function ItemCopyButton({ editor, doc }: { editor: Editor; doc: Y.Doc | null }) {
  const at = useEditorState({
    editor,
    selector: ({ editor: e }) => (e.isFocused && e.isEditable ? itemHere(e.state) : null),
    equalityFn: (a, b) => a?.item === b?.item && a?.end === b?.end && a?.ai === b?.ai,
  })
  const focused = useEditorState({ editor, selector: ({ editor: e }) => e.isFocused })
  // the note losing focus hides it – but not under a tap already on its way (iOS can blur first):
  // the item it was at is kept a moment. While you're typing it's always where the text is now
  // (never a frame behind, where the text was before a backspace), and gone at once out of an item.
  const [kept, setKept] = useState(at)
  useEffect(() => {
    if (at) return setKept(at)
    if (focused) return setKept(null)
    const t = setTimeout(() => setKept(null), 600)
    return () => clearTimeout(t)
  }, [at, focused])
  const shown = at ?? (focused ? null : kept)
  // a tick for a moment once it's copied
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onCopied = (ok: boolean) => {
    if (!ok) return
    setCopied(true)
    clearTimeout(copiedTimer.current)
    copiedTimer.current = setTimeout(() => setCopied(false), 1400)
  }
  useEffect(() => () => clearTimeout(copiedTimer.current), [])
  useEffect(() => setCopied(false), [shown?.item])
  const copy = (item: number) => copyChecklistItem(editor.view, item, doc, onCopied)
  // the item's menu: kept open for the item it was opened on, even when the note loses focus
  const [menu, setMenu] = useState<{ item: number; rect: DOMRect } | null>(null)
  const yourAi = useYourAi()
  // a tap on ⋯ while its menu is open closes it (the menu already closed itself as the finger went down)
  const closedAt = useRef(0)
  const closeMenu = () => ((closedAt.current = Date.now()), setMenu(null))
  const toggleMenu = (item: number) => {
    if (menu || Date.now() - closedAt.current < 500) return closeMenu()
    if (button.current) setMenu({ item, rect: button.current.getBoundingClientRect() })
  }
  const toggleRef = useRef(toggleMenu)
  toggleRef.current = toggleMenu
  // a touch is the button's own: the note keeps its focus (and keyboard), the menu opens as the finger lifts
  const button = useRef<HTMLButtonElement | null>(null)
  const latest = useRef(shown)
  latest.current = shown
  useEffect(() => {
    const b = button.current
    if (!b) return
    let down: { x: number; y: number } | null = null
    const start = (e: TouchEvent) => {
      e.preventDefault()
      down = { x: e.touches[0].clientX, y: e.touches[0].clientY }
    }
    const end = (e: TouchEvent) => {
      e.preventDefault()
      const t = e.changedTouches[0]
      const d = down
      down = null
      if (!d || !latest.current || Math.hypot(t.clientX - d.x, t.clientY - d.y) > 12) return
      toggleRef.current(latest.current.item)
    }
    b.addEventListener('touchstart', start, { passive: false })
    b.addEventListener('touchend', end, { passive: false })
    return () => {
      b.removeEventListener('touchstart', start)
      b.removeEventListener('touchend', end)
    }
  }, [Boolean(shown), editor, doc])
  // follow the text as the note scrolls or the keyboard moves things
  const [, redraw] = useState(0)
  useEffect(() => {
    if (!shown) return
    const r = () => redraw((n) => n + 1)
    window.addEventListener('scroll', r, { capture: true, passive: true })
    window.addEventListener('resize', r)
    window.visualViewport?.addEventListener('resize', r)
    return () => {
      window.removeEventListener('scroll', r, { capture: true })
      window.removeEventListener('resize', r)
      window.visualViewport?.removeEventListener('resize', r)
    }
  }, [shown])
  const menuEl = menu && <ItemMenu editor={editor} item={menu.item} rect={menu.rect} yourAi={yourAi} onCopy={copy} onClose={closeMenu} />
  if (!shown) return menuEl || null
  let pos: { left: number; top: number }
  try {
    const view = editor.view
    // (kept for a tap after the note lost focus: only while it still points at that item's text)
    if (shown.end > view.state.doc.content.size || view.state.doc.resolve(shown.item).parent.type.name !== 'taskItem') return menuEl || null
    // level with the item's first line, in the room kept free at its right end
    // (styles.css: li.item-here): it stays put while you type, never over the text
    const first = view.coordsAtPos(shown.item + 1)
    const box = view.dom.getBoundingClientRect()
    const pad = parseFloat(getComputedStyle(view.dom).paddingRight) || 0
    const right = box.right - pad
    pos = { left: right - 28, top: (first.top + first.bottom) / 2 - 14 }
    // never over the toolbar above the note (or past its bottom): the item is scrolled out of sight
    const scroller = view.dom.closest('.editor-scroll')?.getBoundingClientRect()
    if (scroller && (pos.top < scroller.top || pos.top + 28 > scroller.bottom)) return menuEl || null
  } catch {
    return menuEl || null
  }
  // ⋯ at the right end of the line; Ready for AI, when offered, just left of it
  return (
    <>
      {shown.ai && (
        <button
          className="item-copy item-ai"
          style={{ left: pos.left - 32, top: pos.top }}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            handToAi(editor, shown.item)
            showActionToast('Ready for AI: an automation or a connected AI app picks it up within a minute', 'Start now', () => void startNow())
          }}
          aria-label="Ready for AI"
          title="Ready for AI – hand this to-do to an AI app"
        >
          <Bot size={15} />
        </button>
      )}
      <button
        ref={button}
        className={copied ? 'item-copy copied' : menu ? 'item-copy open' : 'item-copy'}
        style={{ left: pos.left, top: pos.top }}
        // keep the cursor (and the keyboard) where they are
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => toggleMenu(shown.item)}
        aria-label={copied ? 'Copied' : 'Item menu: copy, move, delete…'}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        title={copied ? 'Copied' : 'Copy, move, delete…'}
      >
        {copied ? <Check size={15} strokeWidth={3} /> : <MoreHorizontal size={16} />}
      </button>
      {menuEl}
    </>
  )
}

/** The ⋯ menu of a checklist item. */
function ItemMenu({
  editor,
  item,
  rect,
  yourAi,
  onCopy,
  onClose,
}: {
  editor: Editor
  item: number
  rect: DOMRect
  yourAi: boolean
  onCopy: (item: number) => void
  onClose: () => void
}) {
  const anchor = useRef<HTMLSpanElement>(null)
  const state = editor.state
  const at = itemAt(state, item)
  if (!at) return null
  const run = (tr: Transaction | null) => {
    if (tr) editor.view.dispatch(tr)
    editor.view.focus()
  }
  // indent and outdent work on the item the cursor is in: put it there if it has moved away
  const inItem = () => {
    const { from } = editor.state.selection
    return from > at.from && from < at.to ? editor.chain() : editor.chain().setTextSelection(item + 1)
  }
  const canSink = editor.can().chain().setTextSelection(item + 1).sinkListItem('taskItem').run()
  const canLift = editor.can().chain().setTextSelection(item + 1).liftListItem('taskItem').run()
  const toDo = !at.node.attrs.aiStatus && at.list.attrs.kind !== 'list'
  const nested = at.node.childCount > 1
  return (
    <>
      <span ref={anchor} style={{ position: 'fixed', left: rect.left, top: rect.top, width: rect.width, height: rect.height, pointerEvents: 'none' }} />
      <Popover anchorRef={anchor} align="right" onClose={onClose} keepFocus>
        <button onClick={() => onCopy(item)}>
          <Copy size={16} /> Copy
        </button>
        <button onClick={() => run(addItemBelow(editor.state, item))}>
          <Plus size={16} /> Add an item below
        </button>
        <button onClick={() => run(duplicateItem(editor.state, item))}>
          <CopyPlus size={16} /> Duplicate
        </button>
        {canMove(state, item, -1) && (
          <button onClick={() => run(moveItem(editor.state, item, -1))}>
            <ArrowUp size={16} /> Move up
          </button>
        )}
        {canMove(state, item, 1) && (
          <button onClick={() => run(moveItem(editor.state, item, 1))}>
            <ArrowDown size={16} /> Move down
          </button>
        )}
        {canSink && (
          <button onClick={() => inItem().focus().sinkListItem('taskItem').run()}>
            <IndentIncrease size={16} /> Indent
          </button>
        )}
        {canLift && (
          <button onClick={() => inItem().focus().liftListItem('taskItem').run()}>
            <IndentDecrease size={16} /> Outdent
          </button>
        )}
        {toDo && yourAi && (
          <button
            onClick={() => {
              handToAi(editor, item, true)
              showActionToast('Your AI is on it – it reports back under the item', 'Undo', () => void editor.commands.undo())
            }}
          >
            <Cpu size={16} /> Give it to your AI
          </button>
        )}
        <button
          className="danger"
          onClick={() => {
            run(deleteItem(editor.state, item))
            showActionToast(nested ? 'Deleted the item and what was under it' : 'Deleted the item', 'Undo', () => void editor.commands.undo())
          }}
        >
          <Trash2 size={16} /> Delete{nested ? ' with what’s under it' : ''}
        </button>
      </Popover>
    </>
  )
}
