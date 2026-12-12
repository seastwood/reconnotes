import * as Y from 'yjs'
import { WORKSPACE_DOC, createFolder, createNote, extractNote, listFolders, moveNote, findAiTasks, getContent, noteDocName, setAiAttrs, updateNote, type AiStatus, type AiTask, type NoteData } from '@reconnotes/core'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import type { Notifier } from './notify'
import { markdownToNodes } from './importNotes'
import { snapshotNow } from './versions'
import { forgetNote } from './taskGraph'

/**
 * Writing an AI task's outcome into its note
 * ==========================================
 *
 * Shared by AI apps over MCP (mcp.ts) and your own AI on the server
 * (yourAi.ts): find the item, change it in one step (no other claim can slip
 * in between), and when it's finished put the outcome under it – with a
 * result note for a longer write-up, a version saved first, and a
 * notification.
 */

export class TaskError extends Error {}

interface Ctx {
  store: Store
  sync: SyncEngine
  notifier?: Notifier
}

export const itemLine = (t: AiTask) => (t.text.length > 80 ? t.text.slice(0, 79) + '…' : t.text) || 'a to-do'

/** Find a task and change it, in one step. `before`: save a version first, with this label. */
export async function changeTask<T>(ctx: Ctx, noteId: string, aiId: string, fn: (t: AiTask, doc: Y.Doc) => T, before?: string): Promise<T> {
  const name = noteDocName(noteId)
  if (before) {
    // what the note was like before the agent wrote in it: in its version history
    const d = ctx.sync.getDoc(name)
    if (d) snapshotNow(ctx.store, name, d, before)
  }
  let out: T | undefined
  let err: unknown = null
  await ctx.sync.change(name, (doc) => {
    const t = findAiTasks(doc).find((x) => x.id === aiId)
    if (!t) return void (err = new TaskError('That task is gone: the item was deleted, or the user took it back from AI.'))
    try {
      out = fn(t, doc)
    } catch (e) {
      err = e
    }
  })
  forgetNote(ctx.sync, noteId)
  if (err) throw err
  return out as T
}

/** Result notes go in a folder of their own, inside the task's folder, so they don't crowd the notes. */
export const RESULTS_FOLDER = 'AI results'

/** The task's folder's "AI results" folder (made the first time), or the folder itself when it is one. */
export function resultsFolder(ws: Y.Doc, folderId: string | null): string | null {
  const folders = listFolders(ws).filter((f) => !f.trashedAt)
  const here = folderId ? folders.find((f) => f.id === folderId) : null
  if (folderId && !here) return folderId // a folder that's gone: beside the note, as it is
  if (here?.name === RESULTS_FOLDER) return here.id
  const found = folders.find((f) => (f.parentId ?? null) === folderId && f.name === RESULTS_FOLDER)
  return found ? found.id : createFolder(ws, { name: RESULTS_FOLDER, parentId: folderId })
}

/**
 * Result notes written before a folder had its "AI results" folder: into it.
 * They're the "Result: …" notes the folder's AI to-dos link to, still beside them.
 */
export async function tidyResults(ctx: Pick<Ctx, 'sync'>, folderId: string | null, resultsId: string): Promise<number> {
  const meta = ctx.sync.noteMeta()
  const here = (n: NoteData | undefined): n is NoteData => Boolean(n && !n.trashedAt && (n.folderId ?? null) === folderId)
  const move = new Set<string>()
  const links = (el: Y.XmlElement, out: string[] = []) => {
    if (el.nodeName === 'noteLink' && el.getAttribute('noteId')) out.push(el.getAttribute('noteId') as string)
    for (const c of el.toArray()) if (c instanceof Y.XmlElement) links(c, out)
    return out
  }
  for (const n of meta.values()) {
    if (!here(n)) continue
    const doc = ctx.sync.getDoc(noteDocName(n.id))
    if (!doc) continue
    for (const t of findAiTasks(doc)) for (const id of links(t.el)) if (here(meta.get(id)) && meta.get(id)!.title.startsWith('Result: ')) move.add(id)
  }
  if (move.size) await ctx.sync.change(WORKSPACE_DOC, (ws) => move.forEach((id) => moveNote(ws, id, resultsId)))
  return move.size
}

/** A note's title, preview and tags in the list, after the server wrote in it (`edited`: and its time of last edit). */
export async function refreshMeta(ctx: Pick<Ctx, 'sync'>, noteId: string, edited = false) {
  const d = ctx.sync.getDoc(noteDocName(noteId))
  if (!d) return
  const ex = extractNote(d)
  await ctx.sync.change(WORKSPACE_DOC, (ws) =>
    updateNote(ws, noteId, { title: ex.title, snippet: ex.snippet, tags: ex.tags, links: ex.links, ...(edited ? { updatedAt: Date.now() } : {}) }),
  )
}

/** Paragraphs (from Markdown) to put under an item. */
export function resultBlocks(md: string, link?: { id: string; title: string }): Y.XmlElement[] {
  const text = flatLines(md.trim().slice(0, 4000)) + (link ? ` → [[${link.title}]]` : '')
  return markdownToNodes(text, { attach: () => null, noteFor: (t) => (link && t === link.title ? link.id : null) })
    .filter((b) => b.nodeName === 'paragraph')
    .slice(0, 8)
}

/**
 * Only paragraphs go under a to-do, so lists, headings and quotes would be
 * lost (a question like "I need two things:\n1. …\n2. …" showed only its
 * first line). Every line becomes a paragraph of its own: list markers stay
 * as text ("• ", "1."), heading and quote marks and code fences go.
 */
export function flatLines(md: string): string {
  return md
    .split('\n')
    .filter((l) => !/^\s*(```|~~~)/.test(l))
    .map((l) =>
      l
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*#{1,6}\s+/, '')
        .replace(/^\s*[-*+]\s+(\[[ xX]\]\s+)?/, '• ')
        .replace(/^\s*(\d+)[.)]\s+/, '$1\\. ')
        .trim(),
    )
    .filter(Boolean)
    .join('\n\n')
}

/**
 * Finish a task: done (ticked, with a summary), dropped (with the reason) or a question for you.
 * `details`: a longer write-up, as a result note in the "AI results" folder inside the task's folder, linked from the item.
 * `guard` is checked before anything is written and again as the outcome goes in.
 */
export async function writeOutcome(
  ctx: Ctx,
  note: NoteData,
  aiId: string,
  o: { status: Extract<AiStatus, 'done' | 'dropped' | 'question'>; words: string; details?: string; by: string; key: string; guard: (t: AiTask) => void },
): Promise<{ item: string; link?: { id: string; title: string } }> {
  const item = await changeTask(
    ctx,
    note.id,
    aiId,
    (t) => {
      o.guard(t)
      return itemLine(t)
    },
    `Before ${o.by} wrote in it`,
  )
  let link: { id: string; title: string } | undefined
  const details = o.details?.trim()
  if (details) {
    const title = `Result: ${item}`.slice(0, 120)
    let id = ''
    let results: string | null = null
    let made = false
    await ctx.sync.change(WORKSPACE_DOC, (ws) => {
      const before = listFolders(ws).length
      results = resultsFolder(ws, note.folderId)
      made = listFolders(ws).length > before
      id = createNote(ws, { title, folderId: results })
    })
    // the folder's first: the results written before it go in with it
    if (made && results) await tidyResults(ctx, note.folderId ?? null, results)
    await ctx.sync.change(noteDocName(id), (doc) => {
      const head = markdownToNodes(`# ${title}`, { attach: () => null, noteFor: () => null })
      const body = markdownToNodes(`${details.slice(0, 200_000)}\n\n*Written by ${o.by} for* [[${note.title || 'Untitled'}]]`, {
        attach: () => null,
        noteFor: (t) => (t === (note.title || 'Untitled') ? note.id : null),
      })
      getContent(doc).insert(0, [...head, ...body])
    })
    await refreshMeta(ctx, id)
    link = { id, title }
  }
  const mark = o.status === 'done' ? '✅' : o.status === 'dropped' ? '🚫 Dropped:' : '❓'
  await changeTask(ctx, note.id, aiId, (t) => {
    o.guard(t)
    setAiAttrs(t.el, { status: o.status, at: Date.now(), lease: null, note: null, by: o.by, key: o.key })
    if (o.status === 'done') t.el.setAttribute('checked', true as unknown as string)
    // stamped with who did it: the AI that really worked on it ("qwen3:8b – reconnotes"), so every answer says so
    t.el.push(resultBlocks(`${mark} *${o.by}:* ${o.words}`, link))
  })
  await refreshMeta(ctx, note.id)
  ctx.notifier?.aiTask(
    {
      title: o.status === 'done' ? `Done: ${item}` : o.status === 'dropped' ? `Dropped: ${item}` : `${o.by} has a question`,
      message: (o.status === 'question' ? `${item}: ${o.words}` : o.words).slice(0, 400),
      link: `reconnotes://open?note=${note.id}`,
      failed: false,
    },
    note.id,
  )
  return { item, link }
}
