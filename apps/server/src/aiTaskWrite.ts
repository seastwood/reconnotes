import * as Y from 'yjs'
import { WORKSPACE_DOC, createFolder, createNote, extractNote, listFolders, findAiTasks, getContent, noteDocName, setAiAttrs, updateNote, type AiStatus, type AiTask, type NoteData } from '@reconnotes/core'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import type { Notifier } from './notify'
import { markdownToNodes } from './importNotes'
import { snapshotNow } from './versions'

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
  const text = md.trim().slice(0, 4000) + (link ? ` → [[${link.title}]]` : '')
  return markdownToNodes(text, { attach: () => null, noteFor: (t) => (link && t === link.title ? link.id : null) })
    .filter((b) => b.nodeName === 'paragraph')
    .slice(0, 4)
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
    await ctx.sync.change(WORKSPACE_DOC, (ws) => void (id = createNote(ws, { title, folderId: resultsFolder(ws, note.folderId) })))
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
    t.el.push(resultBlocks(`${mark} ${o.words}`, link))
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
