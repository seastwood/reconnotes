import * as Y from 'yjs'
import { WORKSPACE_DOC, effectiveFolderId, folderPaths, folderRules, listFolders, noteDocName, noteToMarkdown, plainOf, type NoteData } from '@reconnotes/core'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import { STOP, excerpt } from './ask'
import { noteFilter } from './access'
import { contextFor, contextMarkdown, headingTrail, linkedNotes, type ContextView } from './mcpContext'
import type { GraphItem, TaskGraph } from './taskGraph'

/**
 * A task's frame of reference
 * ===========================
 *
 * What an AI should know to do a to-do the way the user meant it, in one
 * compact package with a size budget – the same builder for an agent that
 * claims it over MCP (a big budget) and for your own AI on the server (a
 * small one), so a small model sees the same frame as Claude, only shorter.
 *
 * Most of it comes from the note's structure, which is cheap and exact:
 *  1. the item and what's under it (earlier replies, questions, answers);
 *  2. where it sits: the headings above it, the items it's part of, what's
 *     done and left around it;
 *  3. the graph: what it waited for, what it frees up, what it was found while doing;
 *  4. the user's #ai-context notes for its folder;
 *  5. the notes it links to, as short excerpts;
 *  6. a few passages from other notes closest in meaning (or in words, without an embedding model).
 * Parts are added in that order while they fit the budget; the first two always do.
 */

export interface BriefOptions {
  /** characters, all parts together (about 4 characters a token) */
  budget: number
  /** include the #ai-context notes (an MCP claim does; so does your AI) */
  context?: boolean
  /** how many related passages (0: none) */
  related?: number
}

interface Ctx {
  sync: SyncEngine
  store: Store
}

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t)
const firstLine = (el: Y.XmlElement) => {
  const first = el.toArray().find((x): x is Y.XmlElement => x instanceof Y.XmlElement)
  return first ? plainOf(first).replace(/\s+/g, ' ').trim() : ''
}
const ticked = (el: Y.XmlElement) => {
  const c = el.getAttribute('checked') as unknown
  return c === true || c === 'true' || el.getAttribute('aiStatus') === 'done'
}

/** The items an item is nested in, outermost first. */
function parentItems(el: Y.XmlElement): Y.XmlElement[] {
  const out: Y.XmlElement[] = []
  for (let p = el.parent; p instanceof Y.XmlElement; p = p.parent) if (p.nodeName === 'taskItem' || p.nodeName === 'listItem') out.unshift(p)
  return out
}

/** Where the item sits in its note. */
function position(note: NoteData, doc: Y.Doc, el: Y.XmlElement, folder: string): string[] {
  const out: string[] = [`In “${note.title || 'Untitled'}” (id: ${note.id}, ${folder})`]
  const trail = headingTrail(doc, el)
  if (trail.length) out.push(`under ${trail.map((h) => `“${h}”`).join(' › ')}`)
  const parents = parentItems(el)
  const lines = [out.join(', ') + '.']
  if (parents.length) lines.push(`It is part of: ${parents.map((p) => `“${clip(firstLine(p), 120)}”`).join(' › ')}.`)
  // the items beside it
  const list = el.parent instanceof Y.XmlElement ? el.parent : null
  const sibs = list ? list.toArray().filter((x): x is Y.XmlElement => x instanceof Y.XmlElement && x.nodeName === 'taskItem' && x !== el) : []
  if (sibs.length) {
    const done = sibs.filter(ticked)
    const left = sibs.filter((s) => !ticked(s))
    lines.push(`Beside it: ${done.length} done, ${left.length} still open.`)
    const show = [...left.slice(0, 6).map((s) => `- [ ] ${clip(firstLine(s), 100)}`), ...done.slice(-3).map((s) => `- [x] ${clip(firstLine(s), 100)}`)]
    if (show.length) lines.push(...show)
  }
  return lines
}

/** A to-do as an agent should see it: its id and words, or nothing of a note it may not read. */
export const itemName = (v: ContextView, g: GraphItem, here?: string) => {
  const n = v.meta.get(g.noteId)
  if (!n || !v.canRead(n)) return 'a to-do in a note you can’t see'
  return `${g.ref} “${clip(g.text, 100)}”${g.noteId === here ? '' : ` (in “${n.title || 'Untitled'}”)`}`
}

/** What the graph says about it. */
function links(v: ContextView, graph: TaskGraph, ref: string): string[] {
  const me = graph.get(ref)
  if (!me) return []
  const out: string[] = []
  const after = me.after.map((r) => graph.get(r)).filter((x): x is GraphItem => Boolean(x))
  if (after.length) out.push(`It comes after: ${after.map((a) => `${itemName(v, a, me.noteId)}${a.done ? ' – done' : ' – NOT done yet'}`).join('; ')}.`)
  const deps = graph.dependents(ref).filter((d) => !d.done)
  if (deps.length) out.push(`Waiting for it: ${deps.slice(0, 6).map((d) => itemName(v, d, me.noteId)).join('; ')}${deps.length > 6 ? ` and ${deps.length - 6} more` : ''}.`)
  if (me.from) {
    const f = graph.get(me.from)
    if (f) out.push(`Found while working on: ${itemName(v, f, me.noteId)}.`)
  }
  if (me.priority) out.push(`Priority: ${me.priority}.`)
  return out
}

/** Short excerpts of the notes it links to. */
function linked(ctx: Ctx, v: ContextView, el: Y.XmlElement, words: string[], each: number): { ids: Set<string>; text: string[] } {
  const ids = new Set<string>()
  const text: string[] = []
  for (const n of linkedNotes(v, el).slice(0, 4)) {
    const doc = ctx.sync.getDoc(noteDocName(n.id))
    if (!doc) continue
    ids.add(n.id)
    const md = noteToMarkdown(doc, { attachmentText: true }).trim()
    text.push(`### ${n.title || 'Untitled'} (id: ${n.id})\n${excerpt(md, words, each)}`)
  }
  return { ids, text }
}

/** Passages of other notes about the same thing: by meaning when there's an embedding model, else by words. */
async function related(ctx: Ctx, v: ContextView, query: string, words: string[], skip: Set<string>, limit: number, each: number): Promise<string[]> {
  const ok = (id: string) => {
    const n = v.meta.get(id)
    return Boolean(n && !n.trashedAt && v.canRead(n) && !skip.has(id))
  }
  const out: string[] = []
  const seen = new Set<string>()
  const meaning = ctx.sync.meaning
  if (meaning?.available) {
    for (const h of await meaning.searchPassages(query, 40)) {
      if (out.length >= limit) break
      if (h.score < 0.5 || seen.has(h.noteId) || !ok(h.noteId)) continue
      seen.add(h.noteId)
      out.push(`### ${v.meta.get(h.noteId)!.title || 'Untitled'} (id: ${h.noteId})\n${clip(h.passage.trim(), each)}`)
    }
    if (out.length) return out
  }
  if (!words.length) return out
  for (const h of ctx.store.searchAny(words, 30)) {
    if (out.length >= limit) break
    if (seen.has(h.noteId) || !ok(h.noteId)) continue
    seen.add(h.noteId)
    const doc = ctx.sync.getDoc(noteDocName(h.noteId))
    if (!doc) continue
    out.push(`### ${v.meta.get(h.noteId)!.title || 'Untitled'} (id: ${h.noteId})\n${excerpt(noteToMarkdown(doc, { attachmentText: true }), words, each)}`)
  }
  return out
}

/** What your own AI on the server may see: every note but locked ones and those left out of search. */
export function ownView(sync: SyncEngine): ContextView {
  const ws = sync.getDoc(WORKSPACE_DOC)
  const all = ws ? listFolders(ws).filter((f) => !f.trashedAt) : []
  const rules = folderRules(all)
  const paths = folderPaths(all)
  const allowed = noteFilter(sync)
  const folders = new Map(all.filter((f) => !rules.get(f.id)?.lockedBy).map((f) => [f.id, { folder: f, path: (paths.get(f.id) ?? [f.name]).join(' / ') }]))
  return { folders, canRead: (n) => allowed(n.id), meta: sync.noteMeta(), liveFolders: new Set(rules.keys()) }
}

export const taskWords = (text: string) => [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length >= 3 && !STOP.has(w)))].slice(0, 16)

/**
 * The brief for the to-do `el` (with this task id) in `note`, as Markdown sections. `item` is the item's own
 * part (its line and what's under it), which always goes in.
 */
export async function taskBrief(
  ctx: Ctx,
  v: ContextView,
  graph: TaskGraph,
  a: { note: NoteData; doc: Y.Doc; el: Y.XmlElement; aiId: string; item: string; folder: string },
  opts: BriefOptions,
): Promise<string> {
  const ref = `${a.note.id}:${a.aiId}`
  const parts: string[] = [a.item, position(a.note, a.doc, a.el, a.folder).join('\n')]
  const g = links(v, graph, ref)
  if (g.length) parts.push(`## How it fits with other to-dos\n\n${g.join('\n')}`)
  let used = parts.join('\n\n').length
  const add = (title: string, body: string[], min = 200) => {
    if (!body.length) return
    let text = `## ${title}\n\n${body.join('\n\n')}`
    const room = opts.budget - used - 2
    if (room < min) return
    if (text.length > room) text = text.slice(0, room - 2).trimEnd() + '\n…'
    parts.push(text)
    used += text.length + 2
  }
  if (opts.context) {
    const c = contextFor(ctx.sync, v, effectiveFolderId(a.note, v.liveFolders))
    if (c.length) add('Context from the user (#ai-context notes)', [contextMarkdown(c)], 400)
  }
  const plain = plainOf(a.el)
  const words = taskWords(plain)
  const each = Math.max(300, Math.min(1500, Math.floor(opts.budget / 16)))
  const l = linked(ctx, v, a.el, words, each)
  add('Notes it links to', l.text)
  if (opts.related) {
    const skip = new Set([a.note.id, ...l.ids])
    add('Passages from other notes that may be related', await related(ctx, v, clip(plain, 1000), words, skip, opts.related, each))
  }
  return parts.join('\n\n')
}
