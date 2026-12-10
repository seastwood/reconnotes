import * as Y from 'yjs'
import {
  FINISHED_FOLDER,
  appendPutAway,
  dayKey,
  dayLabel,
  dayNote,
  dayNoteTitle,
  finishedAiTasks,
  finishedFolder,
  getContent,
  getNotes,
  listFolders,
  noteDocName,
  readNote,
  removePutAway,
  trashFolder,
  updateNote,
  type AiTask,
} from '@reconnotes/core'
import { sync } from './sync'
import { workspaceDoc } from './workspace'
import { refuseIfReadOnly } from './readOnly'
import { showToast } from './toast'

/**
 * Put away a note's finished AI to-dos (core/putAway.ts): to a note per day in
 * "Finished AI prompts", leaving a "📦 Put away: …" line – with Undo.
 */

const ORIGIN = { putAway: true }

/** How many finished AI to-dos (done or dropped) the note has. */
export function countFinished(doc: Y.Doc): number {
  return finishedAiTasks(doc).length
}

/** Put away the note's finished AI to-dos (`ids`: just these). Returns how many went. */
export async function putAwayFinished(noteId: string, ids?: string[]): Promise<number> {
  if (refuseIfReadOnly(noteId)) return 0
  const meta = getNotes(workspaceDoc).get(noteId)
  if (!meta) return 0
  const note = readNote(meta)
  const src = sync.open(noteDocName(noteId))
  const opened: (() => void)[] = [src.close]
  const undos: Y.UndoManager[] = []
  let closed = false
  const closeAll = () => {
    if (closed) return
    closed = true
    undos.forEach((u) => u.destroy())
    opened.forEach((c) => c())
  }
  try {
    await src.handle.loaded
    const tasks = finishedAiTasks(src.handle.doc, ids)
    if (!tasks.length) {
      closeAll()
      showToast('No finished AI to-dos to put away – they go once they’re done or dropped')
      return 0
    }
    const foldersBefore = new Set(listFolders(workspaceDoc).map((f) => f.id))
    const folderId = finishedFolder(workspaceDoc, note.folderId ?? null)
    if (!folderId) {
      closeAll()
      showToast(`This note is in “${FINISHED_FOLDER}” already`)
      return 0
    }
    const madeFolder = !foldersBefore.has(folderId)
    // a note per day: the day each was finished
    const days = new Map<string, { at: number; tasks: AiTask[] }>()
    for (const t of tasks) {
      const at = t.at ?? Date.now()
      const k = dayKey(at)
      if (!days.has(k)) days.set(k, { at, tasks: [] })
      days.get(k)!.tasks.push(t)
    }
    const links: { noteId: string; title: string; label: string }[] = []
    const made: string[] = []
    for (const { at, tasks: group } of days.values()) {
      const title = dayNoteTitle(at)
      const { id, made: isNew } = dayNote(workspaceDoc, folderId, title)
      if (isNew) made.push(id)
      const day = sync.open(noteDocName(id))
      opened.push(day.close)
      await day.handle.loaded
      const doc = day.handle.doc
      undos.push(new Y.UndoManager(getContent(doc), { trackedOrigins: new Set([ORIGIN]), captureTimeout: 0 }))
      doc.transact(() => appendPutAway(doc, title, { id: noteId, title: note.title }, group.map((t) => t.el)), ORIGIN)
      links.push({ noteId: id, title, label: dayLabel(at, new Date(at).getFullYear() !== new Date().getFullYear()) })
    }
    const doc = src.handle.doc
    undos.push(new Y.UndoManager(getContent(doc), { trackedOrigins: new Set([ORIGIN]), captureTimeout: 0 }))
    doc.transact(() => removePutAway(doc, tasks.map((t) => t.el), links), ORIGIN)

    let undone = false
    const timer = setTimeout(closeAll, 30_000)
    const n = tasks.length
    showToast(
      `Put away ${n === 1 ? '1 finished to-do' : `${n} finished to-dos`} in “${FINISHED_FOLDER}”`,
      () => {
        if (undone) return
        undone = true
        clearTimeout(timer)
        undos.forEach((u) => u.undo())
        workspaceDoc.transact(() => {
          made.forEach((id) => updateNote(workspaceDoc, id, { trashedAt: Date.now() }))
          if (madeFolder) trashFolder(workspaceDoc, folderId)
        })
        // let the notes write their changes before they close
        setTimeout(closeAll, 2000)
      },
      8000,
    )
    return n
  } catch (e) {
    closeAll()
    showToast(`Couldn’t put them away: ${(e as Error).message}`)
    return 0
  }
}
