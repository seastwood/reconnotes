import * as Y from 'yjs'
import { getContent } from './schema'

/**
 * To-dos for AI agents
 * ====================
 *
 * Any to-do item can be handed to an AI agent: mark it *Ready for AI* and an
 * AI app connected with a key that may work on tasks (Claude Code over MCP,
 * say) can claim it, work on it, and finish it – done, dropped, or with a
 * question back to you. The state lives on the item itself (attributes of
 * its taskItem), so it syncs, merges and shows wherever the note is open:
 *
 *   ready → working (who, until when) → done / dropped / question
 *
 * A claim is a lease: if the agent goes quiet past `aiLease`, the item is
 * free to be claimed again, so nothing is done twice or lost.
 */

export const AI_STATUSES = ['ready', 'working', 'done', 'dropped', 'question'] as const
export type AiStatus = (typeof AI_STATUSES)[number]

/** the taskItem attributes */
export const AI_ATTRS = {
  status: 'aiStatus',
  id: 'aiId',
  /** the agent (its key's name) working on it or that finished it */
  by: 'aiBy',
  /** the key's id, for the lease */
  key: 'aiKey',
  /** when the status last changed (ms) */
  at: 'aiAt',
  /** a claim holds until (ms) */
  lease: 'aiLease',
  /** the latest progress line from the agent */
  note: 'aiNote',
  /** who may take it: empty = any AI app; `your-ai` = only the AI on your own server */
  for: 'aiFor',
} as const

/** `aiFor` for a to-do meant for the AI models on your own Reconnotes server */
export const YOUR_AI = 'your-ai'
/** the name it works under (in the note's tag) */
export const YOUR_AI_NAME = 'Your AI'

export const AI_STATUS_LABELS: Record<AiStatus, string> = {
  ready: 'Ready for AI',
  working: 'AI working',
  done: 'Done by AI',
  dropped: 'Dropped by AI',
  question: 'AI has a question',
}

export interface AiTask {
  el: Y.XmlElement
  id: string
  status: AiStatus
  /** working, but its lease ran out: free to claim */
  stale: boolean
  by: string | null
  key: string | null
  at: number | null
  lease: number | null
  note: string | null
  /** who may take it (YOUR_AI), or null for any AI app */
  for: string | null
  checked: boolean
  /** the item's own line */
  text: string
  /** what's nested under it (sub-items, notes), as plain lines */
  details: string[]
}

const isStatus = (s: unknown): s is AiStatus => typeof s === 'string' && (AI_STATUSES as readonly string[]).includes(s)
const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v ? Number(v) : null)

/** The text of a block, without formatting. */
export function plainOf(el: Y.XmlElement | Y.XmlText): string {
  if (el instanceof Y.XmlText) return (el.toDelta() as { insert: unknown }[]).map((d) => (typeof d.insert === 'string' ? d.insert : '')).join('')
  if (el.nodeName === 'dueDate') return `!${el.getAttribute('date') ?? ''}`
  if (el.nodeName === 'noteLink') return `[[${el.getAttribute('title') ?? 'note'}]]`
  if (el.nodeName === 'hardBreak') return '\n'
  return el
    .toArray()
    .map((c) => (c instanceof Y.XmlElement || c instanceof Y.XmlText ? plainOf(c) : ''))
    .join('')
}

/** Is this taskItem in a to-do list (not a checklist you tick through)? */
export const isTodoItem = (el: Y.XmlElement) => el.nodeName === 'taskItem' && (el.parent as Y.XmlElement | null)?.getAttribute?.('kind') !== 'list'

export function readAiTask(el: Y.XmlElement, now = Date.now()): AiTask | null {
  const status = el.getAttribute(AI_ATTRS.status) as unknown
  const id = el.getAttribute(AI_ATTRS.id) as unknown
  if (!isStatus(status) || typeof id !== 'string' || !id) return null
  const lease = num(el.getAttribute(AI_ATTRS.lease))
  const kids = el.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement)
  const details: string[] = []
  const walk = (e: Y.XmlElement, depth: number) => {
    if (e.nodeName === 'paragraph' || e.nodeName === 'heading' || e.nodeName === 'codeBlock') {
      const t = plainOf(e).trim()
      if (t) details.push(`${'  '.repeat(depth)}${t}`)
      return
    }
    if (e.nodeName === 'taskItem') {
      const c = e.getAttribute('checked') as unknown
      const [first, ...rest] = e.toArray().filter((x): x is Y.XmlElement => x instanceof Y.XmlElement)
      details.push(`${'  '.repeat(depth)}- [${c === true || c === 'true' ? 'x' : ' '}] ${first ? plainOf(first).trim() : ''}`)
      rest.forEach((r) => walk(r, depth + 1))
      return
    }
    if (e.nodeName === 'listItem') {
      const [first, ...rest] = e.toArray().filter((x): x is Y.XmlElement => x instanceof Y.XmlElement)
      details.push(`${'  '.repeat(depth)}- ${first ? plainOf(first).trim() : ''}`)
      rest.forEach((r) => walk(r, depth + 1))
      return
    }
    for (const c of e.toArray()) if (c instanceof Y.XmlElement) walk(c, depth)
  }
  kids.slice(1).forEach((k) => walk(k, 0))
  const checked = el.getAttribute('checked') as unknown
  return {
    el,
    id,
    status,
    stale: status === 'working' && lease !== null && lease < now,
    by: (el.getAttribute(AI_ATTRS.by) as string | undefined) ?? null,
    key: (el.getAttribute(AI_ATTRS.key) as string | undefined) ?? null,
    at: num(el.getAttribute(AI_ATTRS.at)),
    lease,
    note: (el.getAttribute(AI_ATTRS.note) as string | undefined) ?? null,
    for: (el.getAttribute(AI_ATTRS.for) as string | undefined) || null,
    checked: checked === true || checked === 'true',
    text: kids[0] ? plainOf(kids[0]).trim() : '',
    details,
  }
}

/** Every item in the note handed to AI, in order. */
export function findAiTasks(doc: Y.Doc, now = Date.now()): AiTask[] {
  const out: AiTask[] = []
  const walk = (el: Y.XmlElement | Y.XmlFragment) => {
    for (const c of el.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue
      if (c.nodeName === 'taskItem') {
        const t = readAiTask(c, now)
        if (t) out.push(t)
      }
      walk(c)
    }
  }
  walk(getContent(doc))
  return out
}

/** Set (or clear, with null) task attributes on an item. */
export function setAiAttrs(el: Y.XmlElement, patch: Partial<Record<keyof typeof AI_ATTRS, string | number | null>>) {
  for (const [k, v] of Object.entries(patch) as [keyof typeof AI_ATTRS, string | number | null][]) {
    if (v === null || v === undefined) el.removeAttribute(AI_ATTRS[k])
    else el.setAttribute(AI_ATTRS[k], v as unknown as string)
  }
}
