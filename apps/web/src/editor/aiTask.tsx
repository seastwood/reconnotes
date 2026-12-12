import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { TaskItem } from '@tiptap/extension-task-item'
import type { Editor } from '@tiptap/react'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { Archive, ArrowLeft, Bot, CheckSquare, Cpu, CornerDownRight, Eye, ImagePlus, ListOrdered, Play, RotateCcw, Send, Square, X } from 'lucide-react'
import { AI_ATTRS, FINISHED_FOLDER, MESSAGE_PREFIX, PUT_AWAY_MARK, YOUR_AI, newId, parseAfter, type AiStatus } from '@reconnotes/core'
import { Popover } from '../components/Popover'
import { refreshAiApps, useYourAi } from '../lib/aiApps'
import { api } from '../lib/api'
import { showActionToast, showToast } from '../lib/toast'
import { watchAiWork } from '../lib/terminal'
import { isSyncConfigured } from '../lib/settings'
import { putAwayFinished } from '../lib/putAway'
import { addAttachment } from '../lib/attachments'
import { itemFoldPlugin } from './itemFold'
import { jobsStore, type RunningAutomation } from '../lib/jobs'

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
    // a long item folded to its first lines (itemFold.ts)
    extra.folded = { default: null, rendered: false, keepOnSplit: false }
    return { ...this.parent?.(), ...extra }
  },
  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), pillPlugin(), repliesPlugin(), putAwayLinePlugin(), itemFoldPlugin(() => this.editor.options.editable !== false)]
  },
})

const by = (a: Record<string, unknown>) => (a.aiBy as string | null) ?? 'AI'

/** What an item waits for, among the to-dos of its own note (one in another note can't be seen from here). */
interface Waits {
  /** the unfinished ones here, by their text */
  open: string[]
  /** links to to-dos in other notes */
  elsewhere: number
}
type Known = Map<string, { done: boolean; text: string }>

/** Every to-do with an id in the note: done (ticked, or done by AI) or not, and its text. */
function knownItems(doc: PMNode): Known {
  const out: Known = new Map()
  doc.descendants((n) => {
    if (n.type.name === 'taskItem' && n.attrs.aiId) out.set(n.attrs.aiId as string, { done: Boolean(n.attrs.checked) || n.attrs.aiStatus === 'done', text: n.firstChild?.textContent.trim() ?? '' })
    return true
  })
  return out
}

const afterOf = (a: Record<string, unknown>) => parseAfter(a.aiAfter)

function waitsOf(a: Record<string, unknown>, known: Known): Waits {
  const w: Waits = { open: [], elsewhere: 0 }
  for (const r of afterOf(a)) {
    if (r.includes(':')) w.elsewhere++
    else {
      const k = known.get(r)
      // one that's gone doesn't hold it up
      if (k && !k.done) w.open.push(k.text || 'a to-do')
    }
  }
  return w
}

const label = (a: Record<string, unknown>, now = Date.now(), waits: Waits = { open: [], elsewhere: 0 }): { text: string; cls: string; title: string } => {
  const l = baseLabel(a, now)
  const pri = a.aiPri === 'high' || a.aiPri === 'low' ? (a.aiPri as string) : ''
  if (l.cls === 'ready' && waits.open.length) {
    const n = waits.open.length
    return {
      text: `Waits · after ${n === 1 ? `“${clip(waits.open[0], 22)}”` : `${n} to-dos`}${pri ? ` · ${pri}` : ''}`,
      cls: 'waiting',
      title: `Starts once ${waits.open.map((t) => `“${clip(t, 60)}”`).join(', ')} ${n === 1 ? 'is' : 'are'} ticked or done – no agent picks it up before`,
    }
  }
  const elsewhere = waits.elsewhere ? ` (and only once the ${waits.elsewhere === 1 ? 'to-do' : `${waits.elsewhere} to-dos`} in another note it comes after ${waits.elsewhere === 1 ? 'is' : 'are'} finished)` : ''
  return { ...l, text: pri && (l.cls === 'ready' || l.cls === 'working') ? `${l.text} · ${pri}` : l.text, title: `${l.title}${l.cls === 'ready' ? elsewhere : ''}${pri ? ` · ${pri} priority` : ''}` }
}

const baseLabel = (a: Record<string, unknown>, now = Date.now()): { text: string; cls: string; title: string } => {
  const status = a.aiStatus as AiStatus
  const by = (a.aiBy as string | null) ?? 'AI'
  const stale = status === 'working' && typeof a.aiLease === 'number' && a.aiLease < now
  switch (status) {
    case 'ready':
      return a.aiFor === YOUR_AI
        ? { text: 'Ready for your AI', cls: 'ready', title: (a.aiNote as string | null) || 'Your AI on your server answers it in the note in a moment: one reply, no tools or commands' }
        : { text: 'Ready for AI', cls: 'ready', title: 'Waiting for an agent to pick it up: an Automation (on Claude or your own Ollama model) or an AI app' }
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
  const known = knownItems(doc)
  doc.descendants((node, pos) => {
    if (node.type.name !== 'taskItem') return true
    const a = node.attrs as Record<string, unknown>
    const first = node.firstChild
    if (a.aiStatus && a.aiId && first?.isTextblock) {
      const l = label(a, Date.now(), waitsOf(a, known))
      // the pill goes below everything under the item (pictures, results, your messages), not counting the
      // to-dos inside it: what the AI has been given is all above it. A folded item is cut after a few
      // lines: its pill goes at the start, where it stays in view. Just one line: at its end.
      let lastEnd = pos + 1 + first.nodeSize
      node.forEach((c, off) => {
        if (!/List$/.test(c.type.name)) lastEnd = pos + 1 + off + c.nodeSize
      })
      const below = !a.folded && lastEnd > pos + 1 + first.nodeSize
      const at = a.folded ? pos + 2 : below ? lastEnd : pos + 1 + first.nodeSize - 1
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
            // an automation started for it (it may not have claimed it yet: loading its model, say)
            if (l.cls === 'working' || l.cls === 'ready') followRun(b, a.aiId as string, l)
            b.addEventListener('mousedown', (e) => e.preventDefault())
            b.addEventListener('click', (e) => {
              e.preventDefault()
              e.stopPropagation()
              b.dispatchEvent(new CustomEvent('ai-pill', { bubbles: true, detail: { aiId: a.aiId } }))
            })
            if (!below) return b
            const row = document.createElement('div')
            row.className = 'ai-pill-row'
            row.contentEditable = 'false'
            row.append(b)
            ;(row as HTMLElement & { stopFollowing?: () => void }).stopFollowing = () => (b as HTMLElement & { stopFollowing?: () => void }).stopFollowing?.()
            return row
          },
          {
            side: a.folded ? -1 : below ? -2 : 1,
            ignoreSelection: true,
            key: `ai:${a.aiId}:${l.cls}:${l.text}:${l.title}:${a.folded ? 'f' : below ? 'b' : ''}`,
            destroy: (n) => (n as HTMLElement & { stopFollowing?: () => void }).stopFollowing?.(),
          },
        ),
      )
      // your messages to it: has it read each one yet? (aiSeen counts those it has been shown: in its brief
      // when it claimed it, or at update_task / complete_task since)
      const seen = Number(a.aiSeen ?? 0) || 0
      let nth = 0
      node.forEach((c, off) => {
        if (c.type.name !== 'paragraph' || !c.textContent.trim().startsWith(MESSAGE_PREFIX)) return
        const i = nth++
        const read = i < seen && a.aiStatus !== 'ready'
        const text = read ? '✓ Seen' : a.aiStatus === 'working' ? 'Not read yet' : a.aiStatus === 'ready' ? 'Read when an AI picks it up' : 'Not read'
        const title = read
          ? `${by(a)} has been shown this message`
          : a.aiStatus === 'working'
            ? `${by(a)} is shown it at its next step (when it reports progress, or before it can finish)`
            : ''
        decos.push(
          Decoration.widget(
            pos + 1 + off + 1,
            () => {
              const sp = document.createElement('span')
              sp.className = `ai-seen${read ? ' read' : ''}`
              sp.contentEditable = 'false'
              sp.textContent = text
              if (title) sp.title = title
              return sp
            },
            { side: -1, ignoreSelection: true, key: `ai-seen:${a.aiId}:${i}:${text}` },
          ),
        )
      })
      // a box to write to it, built into the bottom of the item: answer its question, tell it more while it
      // works, or follow up on what it did
      const mode = chatMode(a, l.cls)
      if (mode)
        decos.push(
          Decoration.widget(pos + node.nodeSize - 1, () => chatBox(a.aiId as string, mode, by(a)), {
            side: -1,
            ignoreSelection: true,
            stopEvent: () => true,
            key: `ai-chat:${a.aiId}:${mode}:${by(a)}`,
          }),
        )
    }
    return true
  })
  return DecorationSet.create(doc, decos)
}

/** "Loading qwen3:8b into memory" → "loading the model": short enough for the pill */
function shortStep(step: string): string {
  if (/^Getting .* ready/.test(step)) return 'getting ready'
  if (/^Loading .* into memory/.test(step)) return 'loading the model'
  if (step.startsWith('Waiting for')) return step.includes('first word') ? 'reading its instructions' : 'thinking'
  if (step.startsWith('Running ')) return step.slice(8).replace(/^reconnotes: /, '')
  if (step === 'Choosing what to run') return 'choosing a tool'
  if (step === 'Getting the latest from git') return 'git pull'
  if (step === 'Starting Claude Code' || step === 'Starting') return 'starting'
  return step.toLowerCase()
}
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/**
 * A working pill whose to-do an automation runs for (on the server): it says live which AI and where
 * it is – "qwen3:8b · loading the model · 40s", "Claude · Bash · 3s" – so it never just says "working".
 */
function followRun(b: HTMLElement & { stopFollowing?: () => void }, aiId: string, l: { text: string; title: string }) {
  const find = (): RunningAutomation | undefined => jobsStore.get().automations?.find((r) => r.refs?.some((x) => x.endsWith(`:${aiId}`)))
  const draw = () => {
    const r = find()
    b.classList.toggle('live', Boolean(r))
    if (!r) {
      b.textContent = l.text
      b.title = l.title
      return
    }
    const step = r.step ? shortStep(r.step) : 'working'
    b.textContent = `${r.agent ?? 'AI'} · ${step}${r.stepAt && Date.now() - r.stepAt > 5000 ? ` · ${ago(r.stepAt)}` : ''}`
    b.title = `${r.agent ?? 'AI'} (automation “${r.name}”, running ${ago(r.since)}): ${r.step ?? 'working'}${r.detail ? ` – ${r.detail}` : ''}${r.stepAt ? `, for ${ago(r.stepAt)}` : ''}. Tap › Watch it work to see its terminal.`
  }
  draw()
  const off = jobsStore.subscribe(draw)
  const timer = setInterval(() => b.isConnected && find() && draw(), 1000)
  b.stopFollowing = () => {
    off()
    clearInterval(timer)
  }
}

type ChatMode = 'answer' | 'message' | 'reply'

/** What the box under an AI's to-do does: answer its question, tell it more while it works, or follow up. */
function chatMode(a: Record<string, unknown>, cls: string): ChatMode | null {
  if (a.aiStatus === 'question') return 'answer'
  // your AI writes one reply in seconds: nothing to tell it meanwhile
  if (a.aiStatus === 'working' && cls === 'working' && a.aiFor !== YOUR_AI) return 'message'
  if (a.aiStatus === 'done' || a.aiStatus === 'dropped') return 'reply'
  return null
}

/** What's typed in a to-do's box, kept while the box is drawn again (the AI changed the item meanwhile). */
const drafts = new Map<string, string>()
/** The to-do whose box has the cursor (it gets it back when drawn again); a finished one's box, opened. */
let chatFocus: string | null = null
const chatOpened = new Set<string>()

export interface ChatSend {
  aiId: string
  mode: ChatMode
  text: string
  /** pictures pasted or picked: the dialog opens with them */
  files?: File[]
  /** open the dialog (to add pictures) */
  dialog?: boolean
}

const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

/**
 * The box at the bottom of an AI's to-do: one line that grows as you write, a picture button and a send button.
 * A finished to-do shows only a small "Follow up" button until it's tapped, so done lists stay calm.
 */
function chatBox(aiId: string, mode: ChatMode, who: string): HTMLElement {
  const row = document.createElement('div')
  row.className = `ai-chat ${mode}`
  row.contentEditable = 'false'
  const send = (detail: Omit<ChatSend, 'aiId' | 'mode'>) => row.dispatchEvent(new CustomEvent('ai-chat', { bubbles: true, detail: { aiId, mode, ...detail } }))

  const box = document.createElement('div')
  box.className = 'ai-chat-box'
  const input = document.createElement('textarea')
  input.rows = 1
  input.enterKeyHint = 'send'
  input.placeholder = mode === 'answer' ? `Answer ${who}…` : mode === 'message' ? `Message ${who} while it works…` : `Follow up with ${who}…`
  input.setAttribute('aria-label', input.placeholder.replace('…', ''))
  input.value = drafts.get(aiId) ?? ''
  const pic = document.createElement('button')
  pic.type = 'button'
  pic.className = 'ai-chat-pic'
  pic.title = 'Add a picture or screenshot'
  pic.setAttribute('aria-label', pic.title)
  pic.innerHTML = ICON_IMAGE
  const go = document.createElement('button')
  go.type = 'button'
  go.className = 'ai-chat-send'
  go.title = mode === 'answer' ? 'Send your answer' : mode === 'message' ? `Send – ${who} reads it before it finishes` : 'Send – it becomes a new to-do under this one, Ready for AI'
  go.setAttribute('aria-label', go.title)
  go.innerHTML = ICON_SEND
  const sync = () => {
    drafts.set(aiId, input.value)
    if (!input.value) drafts.delete(aiId)
    go.disabled = !input.value.trim()
    // one line that grows with what's written (up to a few lines, then it scrolls). Not while the box is hidden
    // (a finished to-do's, until Follow up is tapped): it measures 0 there, and a 0px box cut its text off
    input.style.height = 'auto'
    if (!input.getClientRects().length) return
    const h = input.scrollHeight
    if (h > 0) input.style.height = `${Math.min(h, 160)}px`
  }
  const submit = () => {
    const text = input.value.trim()
    if (!text) return
    drafts.delete(aiId)
    chatOpened.delete(aiId)
    input.value = ''
    sync()
    input.blur()
    send({ text })
  }
  input.addEventListener('input', sync)
  input.addEventListener('focus', () => ((chatFocus = aiId), sync()))
  input.addEventListener('blur', () => {
    if (chatFocus === aiId) chatFocus = null
    // a follow-up box left empty folds back to its button
    if (mode === 'reply' && !input.value.trim())
      setTimeout(() => {
        if (document.activeElement !== input && !input.value.trim()) (chatOpened.delete(aiId), row.classList.remove('opened'))
      }, 150)
  })
  input.addEventListener('keydown', (e) => {
    // Enter sends (Shift+Enter: a new line); on a phone Enter is a new line, the button sends
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse()) (e.preventDefault(), submit())
    if (e.key === 'Escape') input.blur()
  })
  input.addEventListener('paste', (e) => {
    const files = imagesIn(e.clipboardData?.items)
    if (!files.length) return
    e.preventDefault()
    const t = e.clipboardData?.getData('text/plain') ?? ''
    const text = input.value + (t && !/^https?:\/\/\S+$/.test(t.trim()) ? t : '')
    drafts.delete(aiId)
    input.value = ''
    sync()
    send({ text, files, dialog: true })
  })
  for (const b of [pic, go]) b.addEventListener('mousedown', (e) => e.preventDefault())
  // pick pictures in the tap itself (iOS only opens the picker from a tap), then on to the dialog with them
  const picker = document.createElement('input')
  picker.type = 'file'
  picker.accept = 'image/*'
  picker.multiple = true
  picker.hidden = true
  picker.addEventListener('change', () => {
    const files = imagesIn(picker.files)
    picker.value = ''
    if (!files.length) return
    const text = input.value
    drafts.delete(aiId)
    input.value = ''
    sync()
    send({ text, files, dialog: true })
  })
  pic.addEventListener('click', (e) => (e.preventDefault(), picker.click()))
  go.addEventListener('click', (e) => (e.preventDefault(), submit()))
  box.append(input, pic, go, picker)

  if (mode === 'reply') {
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'ai-chat-open'
    open.innerHTML = `${ICON_REPLY}<span>Follow up</span>`
    open.title = `Reply to ${who}: your follow-up becomes a new to-do under this one`
    open.addEventListener('mousedown', (e) => e.preventDefault())
    open.addEventListener('click', (e) => {
      e.preventDefault()
      chatOpened.add(aiId)
      row.classList.add('opened')
      sync()
      input.focus()
    })
    row.append(open)
    if (chatOpened.has(aiId) || input.value) row.classList.add('opened')
  }
  row.append(box)
  requestAnimationFrame(() => {
    sync()
    if (chatFocus === aiId && document.activeElement !== input) input.focus({ preventScroll: true })
  })
  return row
}

// lucide's icons, as markup for the box (it's plain DOM, drawn by the editor)
const svg = (d: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const ICON_SEND = svg('<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>')
const ICON_IMAGE = svg('<path d="M16 5h6"/><path d="M19 2v6"/><path d="M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7.5"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/><circle cx="9" cy="9" r="2"/>')
const ICON_REPLY = svg('<path d="M15 10 20 15 15 20"/><path d="M4 4v7a4 4 0 0 0 4 4h12"/>')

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

/**
 * The lines under an AI's to-do (its ✅ result, ❓ question, 🚫 reason, your 💬 answers) can run long: each shows two
 * lines, and opens in full when you tap it or put the cursor in it (a read-only note: a tap opens and closes it).
 */
const REPLY = /^(✅|❓|💬|🚫|↩)/
const repliesKey = new PluginKey<{ opened: Set<string>; decos: DecorationSet }>('aiReplies')

function replies(doc: PMNode, sel: { from: number; to: number }, opened: Set<string>): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'taskItem') return true
    const aiId = node.attrs.aiId as string | null
    if (!aiId) return true
    node.forEach((child, offset, i) => {
      if (i === 0 || child.type.name !== 'paragraph' || !REPLY.test(child.textContent.trim())) return
      const from = pos + 1 + offset
      const to = from + child.nodeSize
      const inside = sel.from < to && sel.to > from
      const open = inside || opened.has(`${aiId}:${i}`)
      decos.push(Decoration.node(from, to, { class: open ? 'ai-reply open' : 'ai-reply', 'data-ai-reply': `${aiId}:${i}` }))
    })
    return true
  })
  return DecorationSet.create(doc, decos)
}

let tapStart: { x: number; y: number } | null = null

/** A tap on a closed reply while the note isn't being typed in: open it, and don't focus the note. */
function openWithoutKeyboard(view: EditorView, e: Event): boolean {
  if (!view.editable || view.hasFocus()) return false
  const el = e.target as HTMLElement
  if (el.closest('a, button')) return false
  const reply = el.closest<HTMLElement>('[data-ai-reply]')
  if (!reply || reply.classList.contains('open') || !reply.dataset.aiReply) return false
  e.preventDefault()
  view.dispatch(view.state.tr.setMeta(repliesKey, reply.dataset.aiReply))
  return true
}

function repliesPlugin() {
  return new Plugin<{ opened: Set<string>; decos: DecorationSet }>({
    key: repliesKey,
    state: {
      init: (_, state) => ({ opened: new Set(), decos: replies(state.doc, state.selection, new Set()) }),
      apply: (tr, old, _, state) => {
        const toggle = tr.getMeta(repliesKey) as string | undefined
        if (!toggle && !tr.docChanged && !tr.selectionSet) return old
        let opened = old.opened
        if (toggle) {
          opened = new Set(opened)
          if (opened.has(toggle)) opened.delete(toggle)
          else opened.add(toggle)
        }
        return { opened, decos: replies(state.doc, state.selection, opened) }
      },
    },
    props: {
      decorations: (state) => repliesKey.getState(state)?.decos,
      handleDOMEvents: {
        // a tap on a closed reply, with the keyboard down, only opens it: no cursor, so the phone's keyboard
        // stays down (a second tap, in the open reply, puts the cursor there to type)
        touchstart: (_view, e) => {
          const t = e.touches[0]
          tapStart = t && e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null
          return false
        },
        touchend: (view, e) => {
          const start = tapStart
          tapStart = null
          const t = e.changedTouches[0]
          if (!start || !t || Math.hypot(t.clientX - start.x, t.clientY - start.y) > 10) return false
          return openWithoutKeyboard(view, e)
        },
        mousedown: (view, e) => openWithoutKeyboard(view, e),
      },
      // a read-only note has no cursor to open it: a tap does (links in it still work)
      handleClick: (view, _pos, e) => {
        if (view.editable || (e.target as HTMLElement).closest('a')) return false
        const key = (e.target as HTMLElement).closest<HTMLElement>('[data-ai-reply]')?.dataset.aiReply
        if (!key) return false
        view.dispatch(view.state.tr.setMeta(repliesKey, key))
        return true
      },
    },
  })
}

/**
 * The "📦 Put away: …" line left where finished AI to-dos were put away (lib/putAway.ts): an × at its end removes
 * the line (the put-away notes stay in their folder).
 */
const putAwayKey = new PluginKey<DecorationSet>('aiPutAway')

function putAwayLines(doc: PMNode): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'paragraph') return true
    if (!node.textContent.startsWith(PUT_AWAY_MARK)) return false
    let links = false
    node.forEach((c) => (links ||= c.type.name === 'noteLink'))
    if (!links) return false
    decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'ai-put-away' }))
    decos.push(
      Decoration.widget(
        pos + node.nodeSize - 1,
        (view) => {
          const b = document.createElement('button')
          b.type = 'button'
          b.className = 'ai-put-away-remove'
          b.contentEditable = 'false'
          b.textContent = '×'
          b.title = `Remove this line (the to-dos stay in “${FINISHED_FOLDER}”)`
          b.setAttribute('aria-label', 'Remove this line')
          b.addEventListener('mousedown', (e) => e.preventDefault())
          b.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            if (!view.editable) return
            // where the line is now (the note may have changed since it was drawn)
            const at = view.posAtDOM(b, 0)
            const $at = view.state.doc.resolve(at)
            for (let d = $at.depth; d > 0; d--) {
              const n = $at.node(d)
              if (n.type.name === 'paragraph' && n.textContent.startsWith(PUT_AWAY_MARK)) {
                view.dispatch(view.state.tr.delete($at.before(d), $at.after(d)))
                return
              }
            }
          })
          return b
        },
        { side: 1, ignoreSelection: true, key: `putaway:${pos}` },
      ),
    )
    return false
  })
  return DecorationSet.create(doc, decos)
}

function putAwayLinePlugin() {
  return new Plugin<DecorationSet>({
    key: putAwayKey,
    state: {
      init: (_, state) => putAwayLines(state.doc),
      apply: (tr, old) => (tr.docChanged ? putAwayLines(tr.doc) : old),
    },
    props: { decorations: (state) => putAwayKey.getState(state) },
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

/** No longer for AI: its state goes, but not its id, order or priority (other to-dos may wait for it). */
const KEPT: string[] = [AI_ATTRS.id, AI_ATTRS.after, AI_ATTRS.priority, AI_ATTRS.from]
const cleared = () => Object.fromEntries(ATTR_NAMES.filter((a) => !KEPT.includes(a)).map((a) => [a, null]))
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
const questionOf = (editor: Editor, aiId: string) => lastLine(editor, aiId, /^❓\s*/)
/** The AI's last reply on this item (✅ done, 🚫 dropped). */
const replyOf = (editor: Editor, aiId: string) => lastLine(editor, aiId, /^(✅|🚫)\s*/)

function lastLine(editor: Editor, aiId: string, re: RegExp): string {
  let q = ''
  editor.state.doc.descendants((n) => {
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) {
      n.forEach((c) => {
        const t = c.textContent.trim()
        if (re.test(t)) q = t.replace(re, '')
      })
      return false
    }
    return true
  })
  return q
}

/** Answer the AI's question: the answer goes under it (the AI reads it when it claims the item again), and it's ready for AI again. */
function answerItem(editor: Editor, aiId: string, answer: string, pictures: PMNode[] = []) {
  const { state } = editor
  let found = -1
  state.doc.descendants((n, pos) => {
    if (found >= 0) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) found = pos
    return true
  })
  if (found < 0) return
  const node = state.doc.nodeAt(found)!
  const para = state.schema.nodes.paragraph.create(null, [state.schema.text('💬 Answer: '), ...lines(state.schema, answer || '(the pictures below)')])
  const tr = state.tr.insert(found + node.nodeSize - 1, [para, ...pictures])
  tr.setNodeMarkup(found, undefined, { ...node.attrs, ...readyAgain(node.attrs) })
  editor.view.dispatch(tr)
}

/** Tell the agent working on it something: a 💬 Message line under it (update_task and complete_task show it to the agent). */
function messageItem(editor: Editor, aiId: string, text: string, pictures: PMNode[] = []) {
  const { state } = editor
  let found = -1
  state.doc.descendants((n, pos) => {
    if (found >= 0) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) found = pos
    return true
  })
  if (found < 0) return
  const node = state.doc.nodeAt(found)!
  const para = state.schema.nodes.paragraph.create(null, [state.schema.text(`${MESSAGE_PREFIX} `), ...lines(state.schema, text || '(the pictures below)')])
  editor.view.dispatch(state.tr.insert(found + node.nodeSize - 1, [para, ...pictures]))
}

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t)

/** Text with line breaks as a paragraph's content (hardBreaks between the lines). */
function lines(schema: Editor['state']['schema'], text: string) {
  const out: PMNode[] = []
  text.split(/\r?\n/).forEach((l, i) => {
    if (i) out.push(schema.nodes.hardBreak.create())
    if (l) out.push(schema.text(l))
  })
  return out
}

/**
 * Reply to what the AI did: a new to-do right after its item, Ready for AI (for the same AI), with a "↩ Follow-up
 * to" line under it that quotes the item and the AI's last reply – so whoever claims it knows what it follows.
 */
function followUp(editor: Editor, aiId: string, reply: string, pictures: PMNode[] = []) {
  const { state } = editor
  let found = -1
  state.doc.descendants((n, pos) => {
    if (found >= 0) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) found = pos
    return true
  })
  if (found < 0) return
  const node = state.doc.nodeAt(found)!
  const { schema } = state
  let last = ''
  node.forEach((c, _o, i) => {
    const t = c.textContent.trim()
    if (i > 0 && /^(✅|🚫|❓)/.test(t)) last = t
  })
  const context = `↩ Follow-up to “${clip(node.firstChild?.textContent.trim() ?? '', 160)}”${last ? ` – ${by(node.attrs)} replied: ${clip(last, 400)}` : ''}`
  const item = schema.nodes.taskItem.create({ ...readyAgain({}), aiFor: node.attrs.aiFor ?? null }, [
    schema.nodes.paragraph.create(null, lines(schema, reply || 'See the pictures below.')),
    schema.nodes.paragraph.create(null, schema.text(context)),
    ...pictures,
  ])
  const at = found + node.nodeSize
  const tr = state.tr.insert(at, item)
  editor.view.dispatch(tr.scrollIntoView())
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
  editor.view.dispatch(editor.state.tr.setNodeMarkup(at, undefined, { ...node.attrs, ...readyAgain(node.attrs), aiFor: yourAi ? YOUR_AI : null }))
}

/** Every open to-do in the note (not in checklists) not handed to AI yet: Ready for AI (or your AI). Returns how many. */
export function handAllToAi(editor: Editor, yourAi = false): number {
  const { state } = editor
  const tr = state.tr
  let n = 0
  state.doc.descendants((node, pos, parent) => {
    if (node.type.name === 'taskList' && node.attrs.kind === 'list') return false
    if (node.type.name === 'taskItem' && parent?.type.name === 'taskList' && !node.attrs.checked && !node.attrs.aiStatus && node.firstChild?.textContent.trim()) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...readyAgain(node.attrs), aiFor: yourAi ? YOUR_AI : null })
      n++
    }
    return true
  })
  if (n) editor.view.dispatch(tr)
  return n
}

/** Start the automations waiting for Ready for AI to-dos now, instead of at their next look (once a minute). */
export async function startNow() {
  try {
    const r = await api<{ started: string[]; running: string[] }>('POST', '/api/automations/check')
    if (r.started.length) showToast(`Started: ${r.started.join(', ')}`)
    else if (r.running.length) showToast(`Already running: ${r.running.join(', ')} – it picks this up when it gets to it, or on its next run`)
    else showToast('No automation is waiting for it: make one in the Workspace (Auto), or let a connected AI app pick it up')
  } catch (e) {
    showToast(`Couldn’t start it: ${(e as Error).message}`)
  }
}

/** The to-dos of the note this one could come after (not itself), and whether it already does. */
function orderChoices(editor: Editor, aiId: string): { pos: number; id: string | null; text: string; done: boolean; chosen: boolean; loops: boolean }[] {
  const { doc } = editor.state
  let self: PMNode | null = null
  const all: { pos: number; node: PMNode }[] = []
  doc.descendants((n, pos) => {
    if (n.type.name !== 'taskItem') return true
    if (n.attrs.aiId === aiId) self = n
    else if (n.firstChild?.textContent.trim()) all.push({ pos, node: n })
    return true
  })
  if (!self) return []
  const after = new Set(afterOf((self as PMNode).attrs))
  // what each to-do here comes after: one that (however far down) comes after this one would make a loop
  const edges = new Map<string, string[]>()
  doc.descendants((n) => {
    if (n.type.name === 'taskItem' && n.attrs.aiId) edges.set(n.attrs.aiId as string, afterOf(n.attrs).filter((r) => !r.includes(':')))
    return true
  })
  const reaches = (from: string) => {
    const seen = new Set<string>()
    const stack = [from]
    while (stack.length) {
      const cur = stack.pop()!
      if (cur === aiId) return true
      if (seen.has(cur)) continue
      seen.add(cur)
      stack.push(...(edges.get(cur) ?? []))
    }
    return false
  }
  return all
    .map(({ pos, node }) => {
      const id = (node.attrs.aiId as string | null) ?? null
      return { pos, id, text: node.firstChild!.textContent.trim(), done: Boolean(node.attrs.checked) || node.attrs.aiStatus === 'done', chosen: Boolean(id && after.has(id)), loops: Boolean(id && reaches(id)) }
    })
    .filter((c) => c.chosen || !c.done)
}

/** Make the item come after the to-do at `pos` (giving that one an id if it has none), or no longer. */
function toggleAfter(editor: Editor, aiId: string, pos: number) {
  const { state } = editor
  const target = state.doc.nodeAt(pos)
  if (!target || target.type.name !== 'taskItem') return
  const tr = state.tr
  let tid = target.attrs.aiId as string | null
  if (!tid) {
    tid = newId()
    tr.setNodeMarkup(pos, undefined, { ...target.attrs, aiId: tid })
  }
  let selfPos = -1
  state.doc.descendants((n, p) => {
    if (selfPos >= 0) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === aiId) selfPos = p
    return true
  })
  if (selfPos < 0) return
  const self = state.doc.nodeAt(selfPos)!
  const list = afterOf(self.attrs)
  const next = list.includes(tid) ? list.filter((r) => r !== tid) : [...list, tid]
  tr.setNodeMarkup(selfPos, undefined, { ...self.attrs, aiAfter: next.length ? next.join(' ') : null })
  editor.view.dispatch(tr)
}

/** The menu of a tapped pill. */
export function AiPillMenu({ editor, noteId }: { editor: Editor; noteId: string }) {
  const [open, setOpen] = useState<{ aiId: string; rect: DOMRect } | null>(null)
  // answering a question: a dialog of its own (a menu closes when the keyboard scrolls the page)
  const [answering, setAnswering] = useState<{ aiId: string; question: string; by: string; mode: ChatMode; text?: string; files?: File[] } | null>(null)
  // the menu's second page: priority and what it comes after
  const [ordering, setOrdering] = useState(false)
  const [, redraw] = useState(0)
  const yourAi = useYourAi()
  const anchor = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const dom = editor.view.dom
    const on = (e: Event) => {
      const t = e.target as HTMLElement
      setOpen({ aiId: (e as CustomEvent).detail.aiId, rect: t.getBoundingClientRect() })
      setOrdering(false)
      // your AI may have been set up (or the app opened offline) since it last asked
      void refreshAiApps()
    }
    // the box under the item: sent straight from there, or on to the dialog (pictures)
    const onChat = (e: Event) => {
      if (!editor.isEditable) return
      const c = (e as CustomEvent<ChatSend>).detail
      let a: Record<string, unknown> | null = null
      editor.state.doc.descendants((n) => {
        if (a) return false
        if (n.type.name === 'taskItem' && n.attrs.aiId === c.aiId) a = n.attrs
        return true
      })
      if (!a) return
      if (c.dialog) {
        const question = c.mode === 'answer' ? questionOf(editor, c.aiId) : c.mode === 'reply' ? replyOf(editor, c.aiId) : ''
        setAnswering({ aiId: c.aiId, question, by: by(a), mode: c.mode, text: c.text, files: c.files })
      } else void sendChat(editor, c.aiId, c.mode, by(a), c.text)
    }
    dom.addEventListener('ai-pill', on)
    dom.addEventListener('ai-chat', onChat)
    return () => {
      dom.removeEventListener('ai-pill', on)
      dom.removeEventListener('ai-chat', onChat)
    }
  }, [editor])
  const dialog = answering && (
    <AnswerDialog
      {...answering}
      onClose={() => setAnswering(null)}
      onSend={async (text, files) => {
        await sendChat(editor, answering.aiId, answering.mode, answering.by, text, await picturesFor(editor, files))
        setAnswering(null)
      }}
    />
  )
  if (!open) return dialog || null
  let attrs: Record<string, unknown> | null = null
  editor.state.doc.descendants((n) => {
    if (attrs) return false
    if (n.type.name === 'taskItem' && n.attrs.aiId === open.aiId) attrs = n.attrs
    return true
  })
  if (!attrs) return dialog || null
  const a = attrs as Record<string, unknown>
  const waits = waitsOf(a, knownItems(editor.state.doc))
  const l = label(a, Date.now(), waits)
  const pri = a.aiPri === 'high' || a.aiPri === 'low' ? (a.aiPri as 'high' | 'low') : null
  const status = a.aiStatus as AiStatus
  const close = () => setOpen(null)
  const editable = editor.isEditable
  let finished = 0
  editor.state.doc.descendants((n) => {
    if (n.type.name !== 'taskItem' || !n.attrs.aiId) return true
    if (n.attrs.aiStatus !== 'done' && n.attrs.aiStatus !== 'dropped') return true
    finished++
    return false // what's inside it goes with it
  })
  const act = (patch: Record<string, unknown>) => {
    patchItem(editor, open.aiId, patch)
    close()
  }
  return (
    <>
      <span ref={anchor} style={{ position: 'fixed', left: open.rect.left, top: open.rect.top, width: open.rect.width, height: open.rect.height, pointerEvents: 'none' }} />
      <Popover anchorRef={anchor} align="left" onClose={close} keepFocus>
        {ordering ? (
          <>
            <button onClick={() => setOrdering(false)}>
              <ArrowLeft size={16} /> Back
            </button>
            <div className="menu-label">Priority (agents take high first, low last)</div>
            <div className="ai-order-pri" role="radiogroup" aria-label="Priority">
              {([['high', 'High'], [null, 'Normal'], ['low', 'Low']] as const).map(([v, name]) => (
                <button key={name} role="radio" aria-checked={pri === v} className={pri === v ? 'on' : ''} onClick={() => (patchItem(editor, open.aiId, { aiPri: v }), redraw((x) => x + 1))}>
                  {name}
                </button>
              ))}
            </div>
            <div className="menu-label">Comes after (no agent starts it before these are ticked or done)</div>
            {(() => {
              const choices = orderChoices(editor, open.aiId)
              if (!choices.length) return <div className="menu-label">No other open to-dos in this note.</div>
              return choices.map((c) => (
                <button
                  key={c.pos}
                  role="menuitemcheckbox"
                  aria-checked={c.chosen}
                  disabled={c.loops && !c.chosen}
                  title={c.loops && !c.chosen ? 'That one already comes after this one' : undefined}
                  onClick={() => (toggleAfter(editor, open.aiId, c.pos), redraw((x) => x + 1))}
                >
                  {c.chosen ? <CheckSquare size={16} /> : <Square size={16} />} <span className="ai-order-text">{clip(c.text, 70)}</span>
                </button>
              ))
            })()}
            {waits.elsewhere > 0 && <div className="menu-label">And {waits.elsewhere === 1 ? 'a to-do' : `${waits.elsewhere} to-dos`} in another note (set by an agent).</div>}
          </>
        ) : (
          <>
        <div className="menu-label">{l.title}</div>
        {editable && status === 'question' && (
          <>
            <button onClick={() => (setAnswering({ aiId: open.aiId, question: questionOf(editor, open.aiId), by: by(a), mode: 'answer' }), close())}>
              <Send size={16} /> Answer the question…
            </button>
            <button onClick={() => act(readyAgain(a))}>
              <RotateCcw size={16} /> Answered in the note – ready for AI again
            </button>
          </>
        )}
        {status === 'working' && l.cls === 'working' && a.aiFor !== YOUR_AI && isSyncConfigured() && (
          <button onClick={() => (close(), watchAiWork({ key: (a.aiKey as string | null) ?? null, by: by(a), task: open.aiId }))}>
            <Eye size={16} /> Watch it work
          </button>
        )}
        {editable && (status === 'done' || status === 'dropped') && (
          <button onClick={() => (setAnswering({ aiId: open.aiId, question: replyOf(editor, open.aiId), by: by(a), mode: 'reply' }), close())}>
            <CornerDownRight size={16} /> Reply with a follow-up…
          </button>
        )}
        {l.cls === 'ready' && a.aiFor !== YOUR_AI && (
          <button onClick={() => (close(), void startNow())}>
            <Play size={16} /> Start now
          </button>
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
        {editable && (yourAi || a.aiFor === YOUR_AI) && (status === 'ready' || l.cls === 'ready' || status === 'question' || status === 'dropped') && (
          <button onClick={() => act({ ...readyAgain(a), aiFor: a.aiFor === YOUR_AI ? null : YOUR_AI })}>
            {a.aiFor === YOUR_AI ? <Bot size={16} /> : <Cpu size={16} />} {a.aiFor === YOUR_AI ? 'Give it to an agent instead (Automations, AI apps)' : 'Give it to your AI (a reply in the note, no tools)'}
          </button>
        )}
        {editable && !yourAi && a.aiFor !== YOUR_AI && isSyncConfigured() && l.cls === 'ready' && (
          <div className="menu-label">
            <Cpu size={14} /> To give it to your own AI, set one up for Ask or Compile in Settings › AI agents
          </div>
        )}
        {editable && (status === 'done' || status === 'dropped') && (
          <button onClick={() => (close(), void putAwayFinished(noteId, [open.aiId]))} title={`Moves it, with everything under it, to “${FINISHED_FOLDER}”; a link stays here`}>
            <Archive size={16} /> Put it away
          </button>
        )}
        {editable && (status === 'done' || status === 'dropped') && finished > 1 && (
          <button onClick={() => (close(), void putAwayFinished(noteId))} title={`Moves every done or dropped AI to-do in this note to “${FINISHED_FOLDER}”`}>
            <Archive size={16} /> Put away all {finished} finished
          </button>
        )}
        {editable && (
          <button onClick={() => act(cleared())}>
            <X size={16} /> {status === 'ready' ? 'Not for AI' : status === 'working' ? 'Take it back from AI' : 'Clear the AI status'}
          </button>
        )}
        {editable && status !== 'done' && status !== 'dropped' && (
          <button onClick={() => setOrdering(true)}>
            <ListOrdered size={16} /> Priority and order…{pri || afterOf(a).length ? <span className="menu-hint">{[pri && `${pri}`, afterOf(a).length && `after ${afterOf(a).length}`].filter(Boolean).join(' · ')}</span> : null}
          </button>
        )}
        {!editable && (
          <div className="menu-label">
            <Bot size={14} /> This note is read only.
          </div>
        )}
          </>
        )}
      </Popover>
      {dialog}
    </>
  )
}

/** What's written in an AI to-do's box (or its dialog), put in the note. */
async function sendChat(editor: Editor, aiId: string, mode: ChatMode, who: string, text: string, pictures: PMNode[] = []) {
  if (mode === 'answer') {
    answerItem(editor, aiId, text, pictures)
    showToast(`Answer sent – the to-do is Ready for AI again, for ${who} to pick up`)
  } else if (mode === 'message') {
    messageItem(editor, aiId, text, pictures)
    showToast(`Sent – ${who} reads it before it finishes`)
  } else {
    followUp(editor, aiId, text, pictures)
    showActionToast('Follow-up added under it, Ready for AI', 'Start now', () => void startNow())
  }
}

/** Pictures for an answer: stored like any picture in a note (synced up later), as image nodes. */
async function picturesFor(editor: Editor, files: File[]): Promise<PMNode[]> {
  const out: PMNode[] = []
  const image = editor.state.schema.nodes.image
  if (!image) return out
  for (const f of files) {
    const attachmentId = await addAttachment(f, f.name)
    out.push(image.create({ attachmentId, alt: f.name.replace(/\.[^.]+$/, '') || 'picture' }))
  }
  return out
}

const imagesIn = (list: FileList | DataTransferItemList | null | undefined): File[] => {
  if (!list) return []
  const out: File[] = []
  for (const x of Array.from(list as ArrayLike<File | DataTransferItem>)) {
    const f = x instanceof File ? x : x.kind === 'file' ? x.getAsFile() : null
    if (f && f.type.startsWith('image/')) out.push(f.name ? f : new File([f], `picture.${f.type.split('/')[1] || 'png'}`, { type: f.type }))
  }
  return out
}

/** The AI's question, and a box for your answer – with pictures, pasted or picked – over the whole app, so the keyboard can't close it. */
function AnswerDialog({
  question,
  by,
  mode,
  text: startText = '',
  files: startFiles = [],
  onClose,
  onSend,
}: {
  question: string
  by: string
  mode: ChatMode
  text?: string
  files?: File[]
  onClose: () => void
  onSend: (text: string, files: File[]) => Promise<void> | void
}) {
  const reply = mode === 'reply'
  const message = mode === 'message'
  const [text, setText] = useState(startText)
  const [pics, setPics] = useState<{ file: File; url: string }[]>(() => startFiles.map((file) => ({ file, url: URL.createObjectURL(file) })))
  const [sending, setSending] = useState(false)
  const pick = useRef<HTMLInputElement>(null)
  const latest = useRef(pics)
  latest.current = pics
  useEffect(() => () => latest.current.forEach((p) => URL.revokeObjectURL(p.url)), [])
  const add = (files: File[]) => files.length && setPics((ps) => [...ps, ...files.map((file) => ({ file, url: URL.createObjectURL(file) }))])
  const ready = (text.trim() || pics.length) && !sending
  return createPortal(
    <div className="dialog-backdrop" onClick={onClose}>
      <form
        className="dialog ai-answer"
        role="dialog"
        aria-label={reply ? `Reply to ${by}` : message ? `Message ${by}` : `${by}’s question`}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          const files = imagesIn(e.dataTransfer?.files)
          if (files.length) e.preventDefault(), add(files)
        }}
        onSubmit={async (e) => {
          e.preventDefault()
          if (!ready) return
          setSending(true)
          try {
            await onSend(text.trim(), pics.map((p) => p.file))
          } catch {
            setSending(false)
            showToast('Couldn’t add the pictures – try again')
          }
        }}
      >
        <h2>{reply ? `Reply to ${by}` : message ? `Message ${by}` : `${by} asks`}</h2>
        {question && <p className="ai-answer-q">{question}</p>}
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = imagesIn(e.clipboardData?.items)
            if (!files.length) return
            e.preventDefault()
            add(files)
            const t = e.clipboardData.getData('text/plain')
            if (t && !/^https?:\/\/\S+$/.test(t.trim())) setText((v) => v + t)
          }}
          rows={6}
          wrap="soft"
          placeholder={reply ? 'What should happen next…' : message ? 'Something to add or clarify… (you can paste a picture too)' : 'Your answer… (you can paste a picture too)'}
          aria-label={reply ? 'Your follow-up' : message ? 'Your message' : 'Your answer'}
          autoFocus
        />
        {pics.length > 0 && (
          <div className="ai-answer-pics">
            {pics.map((p, i) => (
              <span key={p.url}>
                <img src={p.url} alt={p.file.name} />
                <button type="button" aria-label="Remove this picture" onClick={() => (URL.revokeObjectURL(p.url), setPics((ps) => ps.filter((_, j) => j !== i)))}>
                  <X size={14} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="row">
          <button type="submit" className="primary" disabled={!ready}>
            <Send size={15} /> Send
          </button>
          <button type="button" onClick={() => pick.current?.click()} title="Add a picture or screenshot">
            <ImagePlus size={15} /> Picture
          </button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <input
            ref={pick}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              add(imagesIn(e.target.files))
              e.target.value = ''
            }}
          />
        </div>
        <p className="hint">
          {reply
            ? `Your follow-up becomes a new to-do right under this one, Ready for AI, with a line saying what it follows up – so ${by} picks it up knowing what it replied.`
            : message
              ? `Your message goes under the to-do. ${by} is shown it at its next step, and before it can finish.`
              : `Your answer goes under the question, and the to-do is ready for AI again: ${by} picks it up with your answer.`}
        </p>
      </form>
    </div>,
    document.body,
  )
}
