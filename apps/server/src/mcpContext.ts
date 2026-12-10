import * as Y from 'yjs'
import { effectiveFolderId, getContent, noteDocName, noteToMarkdown, plainOf, type FolderData, type NoteData } from '@reconnotes/core'
import type { SyncEngine } from './sync'

/**
 * Context for AI apps
 * ===================
 *
 * A note tagged #ai-context tells AI apps what they should know before they
 * work: who you are, where a project's code lives, how you like things done.
 * One in a folder applies to that folder and every folder inside it; one in
 * no folder applies everywhere. An app is only ever given the ones it may
 * read. They go into what the server says when an app connects, come back
 * with each task an app takes, and get_context gives them for any folder.
 *
 * And for a task: where in its note it sits (the headings above it) and the
 * notes its text links to, so the app starts with what the user meant.
 */

export const CONTEXT_TAG = 'ai-context'
const MAX_PER_NOTE = 6_000
const MAX_TOTAL = 16_000

/** What mcp.ts knows about what a key may see. */
export interface ContextView {
  folders: Map<string, { folder: FolderData; path: string }>
  canRead: (n: NoteData) => boolean
  meta: Map<string, NoteData>
  liveFolders: Set<string>
}

export interface ContextNote {
  note: NoteData
  /** the folder it applies to (null: everything) */
  folderId: string | null
  /** shown as: "everything" or the folder's path */
  scope: string
  text: string
}

/** A folder and the folders it's inside, nearest first (only those the app may see). */
function upFrom(v: ContextView, folderId: string | null): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let id = folderId; id && v.folders.has(id) && !seen.has(id); id = v.folders.get(id)!.folder.parentId) {
    seen.add(id)
    out.push(id)
  }
  return out
}

function contextText(sync: SyncEngine, n: NoteData): string {
  const doc = sync.getDoc(noteDocName(n.id))
  if (!doc) return ''
  let md = noteToMarkdown(doc, { attachmentText: false }).trim()
  // its title is said separately; the tag says nothing to the app
  const lines = md.split('\n')
  if (lines[0]?.replace(/^#+\s*/, '').trim() === n.title.trim()) lines.shift()
  md = lines.join('\n').replace(new RegExp(`(^|\\s)#${CONTEXT_TAG}\\b`, 'gi'), '$1').trim()
  return md.length > MAX_PER_NOTE ? md.slice(0, MAX_PER_NOTE) + '\n…(the rest of this note was left out)' : md
}

/** Every context note the app may read, everywhere first, then by folder. */
export function allContext(sync: SyncEngine, v: ContextView): ContextNote[] {
  const out: ContextNote[] = []
  for (const n of v.meta.values()) {
    if (!n.tags.includes(CONTEXT_TAG) || !v.canRead(n)) continue
    const folderId = effectiveFolderId(n, v.liveFolders)
    out.push({ note: n, folderId, scope: folderId ? (v.folders.get(folderId)?.path ?? '') : 'everything', text: '' })
  }
  out.sort((a, b) => Number(Boolean(a.folderId)) - Number(Boolean(b.folderId)) || a.scope.localeCompare(b.scope) || a.note.title.localeCompare(b.note.title))
  return fill(sync, out)
}

/** The context notes for work in this folder: everywhere's, then each enclosing folder's, the nearest last. */
export function contextFor(sync: SyncEngine, v: ContextView, folderId: string | null): ContextNote[] {
  const chain = upFrom(v, folderId).reverse()
  const rank = (f: string | null) => (f === null ? -1 : chain.indexOf(f))
  return fill(
    sync,
    allContext(sync, v)
      .filter((c) => c.folderId === null || chain.includes(c.folderId))
      .sort((a, b) => rank(a.folderId) - rank(b.folderId)),
  )
}

function fill(sync: SyncEngine, list: ContextNote[]): ContextNote[] {
  let total = 0
  const out: ContextNote[] = []
  for (const c of list) {
    const text = c.text || contextText(sync, c.note)
    if (!text) continue
    if (total + text.length > MAX_TOTAL) break
    total += text.length
    out.push({ ...c, text })
  }
  return out
}

/** Context notes as Markdown for an app to read. */
export function contextMarkdown(list: ContextNote[]): string {
  return list.map((c) => `### ${c.note.title || 'Untitled'} (id: ${c.note.id}) – for ${c.scope === 'everything' ? 'everything' : `“${c.scope}”`}\n\n${c.text}`).join('\n\n')
}

/** The headings above a block in its note, outermost first ("Plans › This week"). */
export function headingTrail(doc: Y.Doc, el: Y.XmlElement): string[] {
  const root = getContent(doc)
  let top: Y.XmlElement | null = el
  while (top && top.parent !== root) top = top.parent instanceof Y.XmlElement ? top.parent : null
  if (!top) return []
  const trail: { level: number; text: string }[] = []
  for (const c of root.toArray()) {
    if (c === top) break
    if (!(c instanceof Y.XmlElement) || c.nodeName !== 'heading') continue
    const level = Number(c.getAttribute('level')) || 1
    while (trail.length && trail[trail.length - 1].level >= level) trail.pop()
    const text = plainOf(c).trim()
    if (text) trail.push({ level, text })
  }
  return trail.map((t) => t.text)
}

/** Notes an element links to ([[links]] in it and what's nested under it), that the app may read. */
export function linkedNotes(v: ContextView, el: Y.XmlElement): NoteData[] {
  const ids = new Set<string>()
  const walk = (e: Y.XmlElement) => {
    if (e.nodeName === 'noteLink' && e.getAttribute('noteId')) ids.add(e.getAttribute('noteId') as string)
    for (const c of e.toArray()) if (c instanceof Y.XmlElement) walk(c)
  }
  walk(el)
  return [...ids].map((id) => v.meta.get(id)).filter((n): n is NoteData => Boolean(n && v.canRead(n)))
}
