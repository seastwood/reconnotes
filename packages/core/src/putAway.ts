import * as Y from 'yjs'
import { getContent, getNotes, listFolders, readNote } from './schema'
import { createFolder, createNote } from './workspace'
import { readAiTask, type AiTask } from './aiTasks'

/**
 * Putting away finished AI to-dos
 * ===============================
 *
 * A note used as the home for your AI prompts grows long. Its finished AI
 * to-dos (done or dropped), with everything under them, can be put away: they
 * move to a note per day – the day each was finished – in a "Finished AI
 * prompts" folder inside the note's folder. In their place the note keeps one
 * short line, "📦 Put away: [Thu 10 Dec] [Wed 9 Dec]", linking to those notes;
 * the line can be removed (the put-away notes stay).
 */

export const FINISHED_FOLDER = 'Finished AI prompts'
export const PUT_AWAY_MARK = '📦'
const LINE_TEXT = `${PUT_AWAY_MARK} Put away: `

/** The finished AI to-dos (done or dropped) in a note – `ids`: only these – leaving out ones inside another that goes. */
export function finishedAiTasks(doc: Y.Doc, ids?: string[]): AiTask[] {
  const want = ids ? new Set(ids) : null
  const out: AiTask[] = []
  const walk = (el: Y.XmlElement | Y.XmlFragment) => {
    for (const c of el.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue
      if (c.nodeName === 'taskItem') {
        const t = readAiTask(c)
        if (t && (t.status === 'done' || t.status === 'dropped') && (!want || want.has(t.id))) {
          out.push(t)
          continue // what's inside it goes with it
        }
      }
      walk(c)
    }
  }
  walk(getContent(doc))
  return out
}

/** The local day of a time, e.g. "2026-12-10" (to group by). */
export function dayKey(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** "Thu 10 Dec 2026" (`year`: false → "Thu 10 Dec"). */
export function dayLabel(at: number, year = true): string {
  return new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) })
}

export const dayNoteTitle = (at: number) => `${FINISHED_FOLDER} · ${dayLabel(at)}`

/** The "Finished AI prompts" folder inside this folder (made the first time). Null: the folder is one already. */
export function finishedFolder(ws: Y.Doc, folderId: string | null): string | null {
  const folders = listFolders(ws).filter((f) => !f.trashedAt)
  if (folderId && folders.find((f) => f.id === folderId)?.name === FINISHED_FOLDER) return null
  const found = folders.find((f) => (f.parentId ?? null) === folderId && f.name === FINISHED_FOLDER)
  return found ? found.id : createFolder(ws, { name: FINISHED_FOLDER, parentId: folderId })
}

/** The note with this title in the folder (made when there's none: `made`). */
export function dayNote(ws: Y.Doc, folderId: string, title: string): { id: string; made: boolean } {
  let id: string | null = null
  getNotes(ws).forEach((m) => {
    const n = readNote(m)
    if (!id && !n.trashedAt && n.folderId === folderId && n.title === title) id = n.id
  })
  return id ? { id, made: false } : { id: createNote(ws, { folderId, title }), made: true }
}

const el = (name: string, attrs: Record<string, unknown> = {}, kids: (Y.XmlElement | Y.XmlText)[] = []) => {
  const e = new Y.XmlElement(name)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as string)
  if (kids.length) e.insert(0, kids)
  return e
}
const linkTo = (noteId: string, title: string, label?: string) => el('noteLink', { noteId, title, ...(label ? { label } : {}) })

/** The note a "From [[…]]" paragraph links to. */
const linkedIn = (p: Y.XmlElement | undefined): string[] => {
  if (!p || p.nodeName !== 'paragraph') return []
  return p.toArray().flatMap((c) => (c instanceof Y.XmlElement && c.nodeName === 'noteLink' ? [c.getAttribute('noteId') as string] : []))
}

/**
 * Copies of the items at the end of a day's note: under "From [[source]]" (the last batch from the same note: added to it).
 * An empty note gets its title first.
 */
export function appendPutAway(target: Y.Doc, title: string, from: { id: string; title: string }, items: Y.XmlElement[]) {
  const content = getContent(target)
  const copies = items.map((i) => i.clone())
  const kids = content.toArray()
  const last = kids[kids.length - 1]
  const before = kids[kids.length - 2]
  if (last instanceof Y.XmlElement && last.nodeName === 'taskList' && before instanceof Y.XmlElement && linkedIn(before).includes(from.id)) {
    last.push(copies)
    return
  }
  const add: Y.XmlElement[] = []
  if (!kids.length || (kids.length === 1 && kids[0] instanceof Y.XmlElement && !(kids[0] as Y.XmlElement).length)) {
    if (kids.length) content.delete(0, 1)
    add.push(el('heading', { level: 1 }, [new Y.XmlText(title)]))
  }
  add.push(el('paragraph', {}, [new Y.XmlText('From '), linkTo(from.id, from.title || 'Untitled')]))
  add.push(el('taskList', {}, copies))
  content.push(add)
}

/** Is this a "📦 Put away: …" line? */
export function isPutAwayLine(p: Y.XmlElement): boolean {
  if (p.nodeName !== 'paragraph') return false
  const first = p.toArray()[0]
  return first instanceof Y.XmlText && first.toString().startsWith(PUT_AWAY_MARK)
}

/**
 * Take the items out of the note, and leave a "📦 Put away: …" line linking to where they went: after the list the
 * first one was in (where the list was, when it's left empty). A put-away line already there takes the new links.
 */
export function removePutAway(doc: Y.Doc, items: Y.XmlElement[], links: { noteId: string; title: string; label: string }[]) {
  if (!items.length) return
  const anchor = items[0].parent as Y.XmlElement
  for (const item of items) {
    const list = item.parent as Y.XmlElement | null
    if (!list) continue
    const i = list.toArray().indexOf(item)
    if (i >= 0) list.delete(i, 1)
  }
  const home = (anchor?.parent ?? null) as Y.XmlElement | Y.XmlFragment | null
  if (!home) return
  let at = home.toArray().indexOf(anchor)
  if (at < 0) return
  if (!anchor.length) home.delete(at, 1)
  else at++
  // a put-away line right there already: one line, with the links of both
  const next = home.toArray()[at]
  const old: { noteId: string; title: string; label: string }[] = []
  if (next instanceof Y.XmlElement && isPutAwayLine(next)) {
    for (const c of next.toArray())
      if (c instanceof Y.XmlElement && c.nodeName === 'noteLink')
        old.push({ noteId: c.getAttribute('noteId') as string, title: (c.getAttribute('title') as string) ?? '', label: (c.getAttribute('label') as string) ?? '' })
    home.delete(at, 1)
  }
  const all = [...links, ...old].filter((l, i, a) => a.findIndex((x) => x.noteId === l.noteId) === i)
  const kids: (Y.XmlElement | Y.XmlText)[] = [new Y.XmlText(LINE_TEXT)]
  all.forEach((l, i) => {
    if (i) kids.push(new Y.XmlText(' '))
    kids.push(linkTo(l.noteId, l.title, l.label || undefined))
  })
  home.insert(at, [el('paragraph', {}, kids)])
}
