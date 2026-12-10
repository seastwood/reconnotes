import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { TaskItem } from '@tiptap/extension-task-item'
import type { Editor } from '@tiptap/react'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { Bot, Cpu, RotateCcw, Send, X } from 'lucide-react'
import { AI_ATTRS, YOUR_AI, newId, type AiStatus } from '@reconnotes/core'
import { Popover } from '../components/Popover'
import { useYourAi } from '../lib/aiApps'

/**
 * To-dos for AI (see core/aiTasks.ts)
 * ===================================
 *
 * A to-do item marked *Ready for AI* can be claimed by an AI app connected
 * over MCP – or, marked for *your AI* (aiFor), is done by the AI on your own
 * server (server/yourAi.ts). Its state is kept on the item; here it shows as a small pill at
 * the end of the item's line – Ready for AI, Claude Code working, Done by…,
 * a question – and the pill's menu takes it back or makes it ready again.
 */

const ATTR_NAMES = Object.values(AI_ATTRS)

/** To-do items with the AI task attributes (not copied with the item: a copy is a new to-do). */
export const AiTaskItem = TaskItem.extend({
  addAttributes() {
    const extra: Record<string, { default: null; rendered: false; keepOnSplit: false }> = {}
    for (const a of ATTR_NAMES) extra[a] = { default: null, rendered: false, keepOnSplit: false }
    return { ...this.parent?.(), ...extra }
  },
  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), pillPlugin()]
  },
})

const by = (a: Record<string, unknown>) => (a.aiBy as string | null) ?? 'AI'

const label = (a: Record<string, unknown>, now = Date.now()): { text: string; cls: string; title: string } => {
  const status = a.aiStatus as AiStatus
  const by = (a.aiBy as string | null) ?? 'AI'
  const stale = status === 'working' && typeof a.aiLease === 'number' && a.aiLease < now
  switch (status) {
    case 'ready':
      return a.aiFor === YOUR_AI
        ? { text: 'Ready for your AI', cls: 'ready', title: (a.aiNote as string | null) || 'Your AI on your server picks it up in a moment' }
        : { text: 'Ready for AI', cls: 'ready', title: 'Waiting for an AI app to pick it up' }
    case 'working':
      return stale
        ? { text: 'Ready for AI', cls: 'ready', title: `${by} stopped working on it – it can be picked up again` }
        : { text: `${by} working`, cls: 'working', title: (a.aiNote as string | null) ?? `${by} is working on it` }
    case 'done':
      return { text: `Done · ${by}`, cls: 'done', title: `Done by ${by}` }
    case 'dropped':
      return { text: `Dropped · ${by}`, cls: 'dropped', title: `${by} dropped it – the reason is under it` }
    case 'question':
      return { text: `${by} asks – answer`, cls: 'question', title: `${by} has a question – tap to answer` }
  }
  return { text: 'AI', cls: '', title: '' }
}

const pillKey = new PluginKey<DecorationSet>('aiPills')

function pills(doc: PMNode): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'taskItem') return true
    const a = node.attrs as Record<string, unknown>
    const first = node.firstChild
    if (a.aiStatus && a.aiId && first?.isTextblock) {
      const l = label(a)
      const at = pos + 1 + first.nodeSize - 1
      decos.push(
        Decoration.widget(
          at,
          () => {
            const b = document.createElement('button')
            b.type = 'button'
            b.className = `ai-pill ${l.cls}`
            b.contentEditable = 'false'
            b.textContent = l.text
            b.title = l.title
            b.dataset.aiId = a.aiId as string
            b.addEventListener('mousedown', (e) => e.preventDefault())
            b.addEventListener('click', (e) => {
              e.preventDefault()
              e.stopPropagation()
              b.dispatchEvent(new CustomEvent('ai-pill', { bubbles: true, detail: { aiId: a.aiId } }))
            })
            return b
          },
          { side: 1, ignoreSelection: true, key: `ai:${a.aiId}:${l.cls}:${l.text}:${l.title}` },
        ),
      )
    }
    return true
  })
  return DecorationSet.create(doc, decos)
}

function pillPlugin() {
  return new Plugin<DecorationSet>({
    key: pillKey,
    state: {
      init: (_, state) => pills(state.doc),
      apply: (tr, old) => (tr.docChanged ? pills(tr.doc) : old),
    },
    props: { decorations: (state) => pillKey.getState(state) },
  })
}

/** Change the AI attributes of the item with this task id. */
function patchItem(editor: Editor, aiId: string, patch: Record<string, unknown>) {
  const { state } = editor
  let found = -1
  state.doc.descendants((n, pos) => {
    if (found >= 0) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) found = pos
    return true
  })
  if (found < 0) return
  const node = state.doc.nodeAt(found)!
  editor.view.dispatch(state.tr.setNodeMarkup(found, undefined, { ...node.attrs, ...patch }))
}

const cleared = () => Object.fromEntries(ATTR_NAMES.map((a) => [a, null]))
const readyAgain = (attrs: Record<string, unknown>) => ({
  aiStatus: 'ready',
  aiId: (attrs.aiId as string | null) ?? newId(),
  aiAt: Date.now(),
  aiLease: null,
  aiKey: null,
  aiNote: null,
  checked: false,
})

/** The AI's question on this item (the last ❓ line under it). */
function questionOf(editor: Editor, aiId: string): string {
  let q = ''
  editor.state.doc.descendants((n) => {
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) {
      n.forEach((c) => {
        const t = c.textContent.trim()
        if (t.startsWith('❓')) q = t.replace(/^❓\s*/, '')
      })
      return false
    }
    return true
  })
  return q
}

/** Answer the AI's question: the answer goes under it (the AI reads it when it claims the item again), and it's ready for AI again. */
function answerItem(editor: Editor, aiId: string, answer: string) {
  const { state } = editor
  let found = -1
  state.doc.descendants((n, pos) => {
    if (found >= 0) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) found = pos
    return true
  })
  if (found < 0) return
  const node = state.doc.nodeAt(found)!
  const para = state.schema.nodes.paragraph.create(null, state.schema.text(`💬 Answer: ${answer}`))
  const tr = state.tr.insert(found + node.nodeSize - 1, para)
  tr.setNodeMarkup(found, undefined, { ...node.attrs, ...readyAgain(node.attrs) })
  editor.view.dispatch(tr)
}

/** Is this item a to-do (not in a checklist you tick through), and not handed to AI yet? */
export function canHandToAi(editor: Editor, itemPos: number): boolean {
  const $p = editor.state.doc.resolve(itemPos)
  const item = $p.parent
  if (item.type.name !== 'taskItem' || item.attrs.aiStatus) return false
  const list = $p.node($p.depth - 1)
  return list?.type.name === 'taskList' && list.attrs.kind !== 'list'
}

/** Mark the to-do item at this position (inside it) Ready for AI – any AI app's, or your AI's. */
export function handToAi(editor: Editor, itemPos: number, yourAi = false) {
  const $p = editor.state.doc.resolve(itemPos)
  const at = $p.before($p.depth)
  const node = editor.state.doc.nodeAt(at)
  if (!node || node.type.name !== 'taskItem') return
  editor.view.dispatch(editor.state.tr.setNodeMarkup(at, undefined, { ...node.attrs, ...readyAgain({}), aiFor: yourAi ? YOUR_AI : null }))
}

/** Every open to-do in the note (not in checklists) not handed to AI yet: Ready for AI (or your AI). Returns how many. */
export function handAllToAi(editor: Editor, yourAi = false): number {
  const { state } = editor
  const tr = state.tr
  let n = 0
  state.doc.descendants((node, pos, parent) => {
    if (node.type.name === 'taskList' && node.attrs.kind === 'list') return false
    if (node.type.name === 'taskItem' && parent?.type.name === 'taskList' && !node.attrs.checked && !node.attrs.aiStatus && node.firstChild?.textContent.trim()) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...readyAgain({}), aiFor: yourAi ? YOUR_AI : null })
      n++
    }
    return true
  })
  if (n) editor.view.dispatch(tr)
  return n
}

/** The menu of a tapped pill. */
export function AiPillMenu({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState<{ aiId: string; rect: DOMRect } | null>(null)
  // answering a question: a dialog of its own (a menu closes when the keyboard scrolls the page)
  const [answering, setAnswering] = useState<{ aiId: string; question: string; by: string } | null>(null)
  const yourAi = useYourAi()
  const anchor = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const dom = editor.view.dom
    const on = (e: Event) => {
      const t = e.target as HTMLElement
      setOpen({ aiId: (e as CustomEvent).detail.aiId, rect: t.getBoundingClientRect() })
    }
    dom.addEventListener('ai-pill', on)
    return () => dom.removeEventListener('ai-pill', on)
  }, [editor])
  const dialog = answering && <AnswerDialog {...answering} onClose={() => setAnswering(null)} onSend={(text) => (answerItem(editor, answering.aiId, text), setAnswering(null))} />
  if (!open) return dialog || null
  let attrs: Record<string, unknown> | null = null
  editor.state.doc.descendants((n) => {
    if (attrs) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === open.aiId) attrs = n.attrs
    return true
  })
  if (!attrs) return dialog || null
  const a = attrs as Record<string, unknown>
  const l = label(a)
  const status = a.aiStatus as AiStatus
  const close = () => setOpen(null)
  const editable = editor.isEditable
  const act = (patch: Record<string, unknown>) => {
    patchItem(editor, open.aiId, patch)
    close()
  }
  return (
    <>
      <span ref={anchor} style={{ position: 'fixed', left: open.rect.left, top: open.rect.top, width: open.rect.width, height: open.rect.height, pointerEvents: 'none' }} />
      <Popover anchorRef={anchor} align="left" onClose={close} keepFocus>
        <div className="menu-label">{l.title}</div>
        {editable && status === 'question' && (
          <>
            <button onClick={() => (setAnswering({ aiId: open.aiId, question: questionOf(editor, open.aiId), by: by(a) }), close())}>
              <Send size={16} /> Answer the question…
            </button>
            <button onClick={() => act(readyAgain(a))}>
              <RotateCcw size={16} /> Answered in the note – ready for AI again
            </button>
          </>
        )}
        {editable && (status === 'done' || status === 'dropped' || l.cls === 'ready') && status !== 'ready' && (
          <button onClick={() => act(readyAgain(a))}>
            <RotateCcw size={16} /> Ready for AI again
          </button>
        )}
        {editable && status === 'working' && l.cls === 'working' && (
          <button onClick={() => act(readyAgain(a))}>
            <RotateCcw size={16} /> Take it back, ready for another agent
          </button>
        )}
        {editable && yourAi && (status === 'ready' || l.cls === 'ready' || status === 'question' || status === 'dropped') && (
          <button onClick={() => act({ ...readyAgain(a), aiFor: a.aiFor === YOUR_AI ? null : YOUR_AI })}>
            {a.aiFor === YOUR_AI ? <Bot size={16} /> : <Cpu size={16} />} {a.aiFor === YOUR_AI ? 'Give it to AI apps instead' : 'Give it to your AI'}
          </button>
        )}
        {editable && (
          <button onClick={() => act(cleared())}>
            <X size={16} /> {status === 'ready' ? 'Not for AI' : status === 'working' ? 'Take it back from AI' : 'Clear the AI status'}
          </button>
        )}
        {!editable && (
          <div className="menu-label">
            <Bot size={14} /> This note is read only.
          </div>
        )}
      </Popover>
      {dialog}
    </>
  )
}

/** The AI's question, and a box for your answer – over the whole app, so the keyboard can't close it. */
function AnswerDialog({ question, by, onClose, onSend }: { question: string; by: string; onClose: () => void; onSend: (text: string) => void }) {
  const [text, setText] = useState('')
  return createPortal(
    <div className="dialog-backdrop" onClick={onClose}>
      <form
        className="dialog ai-answer"
        role="dialog"
        aria-label={`${by}’s question`}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          if (text.trim()) onSend(text.trim())
        }}
      >
        <h2>{by} asks</h2>
        {question && <p className="ai-answer-q">{question}</p>}
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder="Your answer…" aria-label="Your answer" autoFocus />
        <div className="row">
          <button type="submit" className="primary" disabled={!text.trim()}>
            <Send size={15} /> Send
          </button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
        <p className="hint">Your answer goes under the question, and the to-do is ready for AI again: {by} picks it up with your answer.</p>
      </form>
    </div>,
    document.body,
  )
}
