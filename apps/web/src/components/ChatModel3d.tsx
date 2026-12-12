import { lazy, Suspense, useState } from 'react'
import { Box, Copy, Download, FilePlus2, Loader2, Rotate3d } from 'lucide-react'
import { newId } from '@reconnotes/core'
import { api } from '../lib/api'
import { showToast } from '../lib/toast'
import { useWorkspace } from '../lib/workspace'
import { downloadModel, useUrl } from '../editor/model3d'
import { writeTextClipboard } from '../editor/blockClipboard'

const Viewer3d = lazy(() => import('../editor/Viewer3d').then((m) => ({ default: m.Viewer3d })))

/** A 3D model made in a chat (server: models3d.ts `makeInChat`, askHistory.ts `ChatModel`). */
export interface ChatModel {
  job: string
  title: string
  maker: string
  script: string
  glb: string
  png: string | null
  version: { script: string; glb: string; png: string | null; request: string; at: number; by: string }
  placed?: string[]
}

/**
 * A 3D model made in the chat ("make a 3D model of…"): shown here – a picture, turn it round in
 * 3D, download it – and only put in a note if you want it: added to this note, a new note, or
 * copied to paste where you like.
 */
export function ChatModel3d({
  model: m,
  chatId,
  noteId,
  folderId,
  onOpen,
}: {
  model: ChatModel
  chatId: string
  /** the chat's note, when it may be changed ("Add to this note") */
  noteId: string | null
  /** where a new note goes */
  folderId: string | null
  onOpen: (noteId: string) => void
}) {
  const png = useUrl(m.png ?? '')
  const glb = useUrl(m.glb)
  const [turning, setTurning] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [placed, setPlaced] = useState<string[]>(m.placed ?? [])
  const notes = useWorkspace().notes
  const all = [...new Set([...(m.placed ?? []), ...placed])]

  const place = async (to: { noteId: string } | { folderId: string | null }, key: string) => {
    setBusy(key)
    try {
      const r = await api<{ noteId: string }>('POST', '/api/models3d/place', { chat: chatId, job: m.job, ...to })
      setPlaced((p) => [...p, r.noteId])
      showToast('noteId' in to ? 'Added to the end of this note.' : 'Put in a new note.')
      if (!('noteId' in to)) onOpen(r.noteId)
    } catch (e) {
      showToast((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  // as the note's own model block copies itself: pasted in any note, it's the model (a copy of its own)
  const copy = async () => {
    const el = document.createElement('div')
    Object.assign(el.dataset, { model3d: newId(), maker: m.maker, title: m.title, script: m.script, glb: m.glb, png: m.png ?? '', versions: JSON.stringify([m.version]) })
    const ok = await writeTextClipboard(el.outerHTML, `3D model: ${m.title}`)
    showToast(ok ? 'Copied – paste it into a note.' : 'Couldn’t copy it.')
  }
  const download = async () => {
    setBusy('stl')
    try {
      await downloadModel(m.script, m.title, 'stl')
    } catch (e) {
      showToast((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="model3d-card chat-model3d">
      <div className="model3d-head">
        <Box size={18} />
        <span className="model3d-title">{m.title}</span>
      </div>
      {turning && glb ? (
        <Suspense fallback={<div className="model3d-picture">Opening the 3D view…</div>}>
          <Viewer3d url={glb} />
        </Suspense>
      ) : png ? (
        <button className="model3d-picture" onClick={() => glb && setTurning(true)} title="Turn it round in 3D">
          <img src={png} alt={m.title} />
        </button>
      ) : (
        <p className="hint">
          <Loader2 size={14} className="spin" /> Getting the picture…
        </p>
      )}
      <div className="model3d-tools">
        {glb && (
          <button className={turning ? 'on' : ''} onClick={() => setTurning(!turning)}>
            <Rotate3d size={14} /> 3D
          </button>
        )}
        {noteId && (
          <button onClick={() => void place({ noteId }, 'here')} disabled={busy !== null}>
            {busy === 'here' ? <Loader2 size={14} className="spin" /> : <FilePlus2 size={14} />} Add to this note
          </button>
        )}
        <button onClick={() => void place({ folderId }, 'new')} disabled={busy !== null}>
          {busy === 'new' ? <Loader2 size={14} className="spin" /> : <FilePlus2 size={14} />} New note
        </button>
        <button onClick={() => void copy()}>
          <Copy size={14} /> Copy
        </button>
        <button onClick={() => void download()} disabled={busy !== null}>
          {busy === 'stl' ? <Loader2 size={14} className="spin" /> : <Download size={14} />} STL
        </button>
      </div>
      {all.length > 0 && (
        <p className="hint chat-model3d-placed">
          Added to{' '}
          {all.map((id, i) => (
            <span key={id}>
              {i > 0 && ', '}
              <button className="text" onClick={() => onOpen(id)}>
                {notes.find((n) => n.id === id)?.title || 'a note'}
              </button>
            </span>
          ))}
        </p>
      )}
    </div>
  )
}
