import { useMemo, useState } from 'react'
import * as Y from 'yjs'
import { Bot, Brain, FileText, ListTodo, Plus, Sparkles } from 'lucide-react'
import { createNote, getContent, noteDocName, updateNote, type FolderData } from '@reconnotes/core'
import { useWorkspace, workspaceDoc } from '../../lib/workspace'
import { sync } from '../../lib/sync'
import type { Project } from '../../lib/workspaceApi'

/**
 * The project's notes beside its code: its memory (what Claude learned), its
 * context notes (#ai-context: what Claude should always know), and the rest.
 * Any of them can be handed to Claude, and a new one made without leaving.
 */

const block = (name: string, text: string, attrs: Record<string, unknown> = {}) => {
  const el = new Y.XmlElement(name)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as string)
  if (text) el.insert(0, [new Y.XmlText(text)])
  return el
}

async function makeNote(folderId: string | null, title: string, body: string[]): Promise<string> {
  const id = createNote(workspaceDoc, { folderId, title })
  const { handle, close } = sync.open(noteDocName(id))
  await handle.loaded
  handle.doc.transact(() => getContent(handle.doc).insert(0, [block('heading', title, { level: 1 }), ...body.map((t) => block('paragraph', t))]))
  setTimeout(close, 3000)
  const tags = [...new Set(body.join(' ').match(/#[\w-]+/g)?.map((t) => t.slice(1)) ?? [])]
  if (tags.length) updateNote(workspaceDoc, id, { tags })
  return id
}

function inFolder(folders: FolderData[], root: string | null): Set<string | null> {
  const out = new Set<string | null>([root])
  if (!root) return out
  let grew = true
  while (grew) {
    grew = false
    for (const f of folders) if (f.parentId && out.has(f.parentId) && !out.has(f.id) && !f.trashedAt) (out.add(f.id), (grew = true))
  }
  return out
}

export function NotesPanel({ project, onOpenNote, onSendToClaude }: { project: Project; onOpenNote: (id: string) => void; onSendToClaude: (text: string) => void }) {
  const ws = useWorkspace()
  const [title, setTitle] = useState('')
  const folder = project.folderId ? ws.folders.find((f) => f.id === project.folderId) : null
  const notes = useMemo(() => {
    const ids = inFolder(ws.folders, project.folderId)
    return ws.notes.filter((n) => !n.trashedAt && !n.template && ids.has(n.folderId ?? null)).sort((a, b) => b.updatedAt - a.updatedAt)
  }, [ws.notes, ws.folders, project.folderId])
  const memory = notes.find((n) => n.id === project.memoryNoteId)
  const context = notes.filter((n) => n.tags.includes('ai-context'))
  const rest = notes.filter((n) => n !== memory && !context.includes(n))
  const where = folder ? `the Reconnotes folder “${folder.name}”` : 'Reconnotes'

  const ask = (n: { id: string; title: string }) => onSendToClaude(`Read the Reconnotes note “${n.title || 'Untitled'}” (id: ${n.id}) with read_note, then `)

  const row = (n: (typeof notes)[number], icon: React.ReactNode) => (
    <li key={n.id}>
      <div className="ws-tree-row">
        <button className="ws-tree-name" onClick={() => onOpenNote(n.id)} title={n.title}>
          {icon}
          <span>
            {n.title || 'Untitled'}
            <small> {new Date(n.updatedAt).toLocaleDateString()}</small>
          </span>
        </button>
        <button className="ws-tree-ai" onClick={() => ask(n)} title="Send to Claude">
          <Bot size={13} />
        </button>
      </div>
    </li>
  )

  return (
    <div className="ws-notes">
      <div className="ws-side-head">
        <span className="ws-side-title">
          <FileText size={14} /> {folder?.name ?? 'Notes'}
        </span>
      </div>
      <div className="ws-side-body">
        <div className="ws-quick">
          <button onClick={() => onSendToClaude(`Work on the to-dos marked Ready for AI in ${where}: list_tasks, then claim, do and complete each one (ask_user if one needs my decision).\r`)}>
            <ListTodo size={14} /> Work on its Ready for AI to-dos
          </button>
          <button onClick={() => onSendToClaude(`Add what we learned and decided in this session to the project's memory note${memory ? ` (id: ${memory.id})` : ''} with append_to_note.\r`)}>
            <Brain size={14} /> Save to memory
          </button>
        </div>
        <ul className="ws-tree">
          {memory && row(memory, <Brain size={14} />)}
          {context.map((n) => row(n, <Sparkles size={14} />))}
          {!context.length && (
            <li>
              <div className="ws-tree-row">
                <button
                  className="ws-tree-name muted"
                  onClick={() =>
                    void makeNote(project.folderId, `${project.name} – context`, [
                      'What Claude should always know about this project: conventions, how to test, where things live, what not to touch.',
                      '#ai-context',
                    ]).then(onOpenNote)
                  }
                >
                  <Plus size={14} /> <span>A context note for Claude</span>
                </button>
              </div>
            </li>
          )}
          {rest.map((n) => row(n, <FileText size={14} />))}
        </ul>
        <form
          className="ws-new-note"
          onSubmit={(e) => {
            e.preventDefault()
            const t = title.trim()
            if (!t) return
            setTitle('')
            void makeNote(project.folderId, t, ['']).then(onOpenNote)
          }}
        >
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New note in this project" />
          <button type="submit" disabled={!title.trim()} aria-label="Make the note">
            <Plus size={14} />
          </button>
        </form>
      </div>
    </div>
  )
}
