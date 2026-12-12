import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import { Node, mergeAttributes, type Editor } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react'
import { Box, Code2, Download, History, ImagePlus, Loader2, Rotate3d, Send, X } from 'lucide-react'
import { newId } from '@reconnotes/core'
import { api } from '../lib/api'
import { apiUrl, authHeaders } from '../lib/settings'
import { addAttachment, attachmentUrl, flushUploads } from '../lib/attachments'
import { saveBlob } from '../lib/files'
import { NoteContext } from '../drawing/DrawingNode'
import { tap } from './nodes'
import { isFinished, useJobs } from '../lib/jobs'
import { lastMaker, setLastMaker, useMakers } from '../lib/makers'

const Viewer3d = lazy(() => import('./Viewer3d').then((m) => ({ default: m.Viewer3d })))

/**
 * A 3D model in a note (server: models3d.ts, sculta.ts)
 * ======================================================
 *
 * Describe it, or a change to it, and your AI on the server writes a Sculta
 * script and Sculta builds it: a picture here, a model to turn round in 3D, and
 * files to print (STL, 3MF) or open in CAD (STEP). The script can be edited by
 * hand, and every version is kept – go back to any. It all lives in the note,
 * so it syncs and works offline (the files are attachments).
 */

interface Version {
  script: string
  glb: string
  png: string | null
  request: string
  at: number
  by: string
  /** the reference pictures it was made from */
  refs?: string[]
}

/** Reference pictures, at most (as the server takes). */
const MAX_REFS = 4

/** A reference picture kept with a version. */
function RefThumb({ id }: { id: string }) {
  const url = useUrl(id)
  return url ? <img className="model3d-ref" src={url} alt="Reference picture" /> : null
}

export const Model3dNode = Node.create({
  name: 'model3d',
  group: 'block',
  atom: true,
  draggable: true,
  addAttributes() {
    return {
      modelId: { default: null },
      /** who makes it ("Made by"): '' as Settings › AI says, an agent's id, or 'claude' (Claude Code on your plan) */
      maker: { default: '' },
      title: { default: '' },
      script: { default: '' },
      glb: { default: '' },
      png: { default: '' },
      status: { default: '' },
      /** when it started working (a job lost to a restart or cancelled before it ran mustn't lock it for ever) */
      since: { default: '' },
      /** the job making it now (its end – done, failed, cancelled – shows even if the note missed it) */
      job: { default: '' },
      error: { default: '' },
      /** what was asked last: shown while it works, and put back in the box if it fails */
      asked: { default: '' },
      versions: { default: '[]' },
    }
  },
  // copied and pasted (or cut and pasted): all of it comes along – as a model of its own (a new id), so a
  // change to the copy never rewrites the original; a job that was running stays with the original
  parseHTML() {
    return [
      {
        tag: 'div[data-model3d]',
        getAttrs: (el) => {
          const d = (el as HTMLElement).dataset
          return { modelId: newId(), maker: d.maker ?? '', title: d.title ?? '', script: d.script ?? '', glb: d.glb ?? '', png: d.png ?? '', versions: d.versions ?? '[]', status: '', since: '', job: '', error: '' }
        },
      },
    ]
  },
  renderHTML({ HTMLAttributes: h }) {
    return ['div', mergeAttributes({ 'data-model3d': h.modelId, 'data-maker': h.maker, 'data-title': h.title, 'data-script': h.script, 'data-glb': h.glb, 'data-png': h.png, 'data-versions': h.versions })]
  },
  addNodeView() {
    return ReactNodeViewRenderer(Model3dView, {
      stopEvent: ({ event }) => event.target instanceof Element && Boolean(event.target.closest('button, input, textarea, canvas, select')),
    })
  },
})

/** A new, empty model where the cursor is: describe it to make it. */
export function insertModel3d(editor: Editor) {
  editor
    .chain()
    .focus()
    .insertContent([{ type: 'model3d', attrs: { modelId: newId(), maker: lastMaker(), title: '', script: '', glb: '', png: '', status: '', error: '', versions: '[]' } }, { type: 'paragraph' }])
    .run()
}

export function useUrl(id: string) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    setUrl(null)
    if (!id) return
    let alive = true
    let retry: ReturnType<typeof setTimeout>
    const load = async () => {
      const u = await attachmentUrl(id)
      if (!alive) return
      if (u) setUrl(u)
      else retry = setTimeout(load, 10_000)
    }
    void load()
    return () => {
      alive = false
      clearTimeout(retry)
    }
  }, [id])
  return url
}

/** A model's script as a file (.stl, .3mf, .step…), built by the server and saved. */
export async function downloadModel(script: string, title: string, format: string) {
  const res = await fetch(apiUrl('/api/models3d/export'), {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ script, format, name: title || 'model' }),
  })
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Server error ${res.status}`)
  await saveBlob(await res.blob(), `${(title || 'model').replace(/[^\w -]+/g, '').trim() || 'model'}.${format}`)
}

export const FORMATS = [
  { f: 'stl', label: 'STL (3D printing)' },
  { f: '3mf', label: '3MF (3D printing)' },
  { f: 'step', label: 'STEP (CAD)' },
  { f: 'glb', label: 'GLB (3D viewers)' },
  { f: 'obj', label: 'OBJ' },
]

function Model3dView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const ctx = useContext(NoteContext)
  const a = node.attrs as { modelId: string; maker: string; title: string; script: string; glb: string; png: string; status: string; since: string; job: string; error: string; asked: string; versions: string }
  // a read-only note: look, turn round and download – no changes
  const editable = editor.isEditable
  const job = useJobs((s) => (a.job ? (s.jobs.find((j) => j.id === a.job) ?? null) : null))
  const versions = (() => {
    try {
      return JSON.parse(a.versions || '[]') as Version[]
    } catch {
      return []
    }
  })()
  const png = useUrl(a.png)
  const glb = useUrl(a.glb)
  const [request, setRequest] = useState('')
  // pictures of what it should look like, for the next request (already kept as attachments)
  const [refs, setRefs] = useState<{ id: string; url: string }[]>([])
  const picker = useRef<HTMLInputElement>(null)
  const addRefs = async (files: File[]) => {
    const pics = files.filter((f) => f.type.startsWith('image/')).slice(0, MAX_REFS - refs.length)
    if (!pics.length) return
    const added = await Promise.all(pics.map(async (f) => ({ id: await addAttachment(f, f.name), url: URL.createObjectURL(f) })))
    setRefs((r) => [...r, ...added].slice(0, MAX_REFS))
  }
  const makers = useMakers()
  const [panel, setPanel] = useState<'3d' | 'script' | 'versions' | 'files' | null>(null)
  const [script, setScript] = useState(a.script)
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => setScript(a.script), [a.script])
  const empty = !a.glb && !a.script
  // working – unless it's been at it so long the job must be gone (then it can be asked again)
  // its job ended without the note hearing (cancelled while it waited): not working
  const ended = a.status === 'working' && job !== null && isFinished(job) && job.status !== 'done'
  const stalled = a.status === 'working' && !ended && Date.now() - (Number(a.since) || 0) > 10 * 60_000
  const working = a.status === 'working' && !stalled && !ended
  const failed = a.status === 'error' || stalled || ended
  // it didn't work: what you asked goes back in the box, to send again or change
  useEffect(() => {
    if (failed && a.asked) setRequest((r) => r || a.asked)
  }, [failed, a.asked])

  const send = async (body: { request?: string; script?: string }) => {
    setErr(null)
    if (!ctx?.noteId) return
    const withRefs = body.request !== undefined && refs.length > 0
    updateAttributes({ status: 'working', since: String(Date.now()), error: '', asked: body.request ?? '' })
    try {
      // the pictures on the server before the job looks for them
      if (withRefs) await flushUploads()
      const r = await api<{ jobId: string }>('POST', '/api/models3d/change', { noteId: ctx.noteId, modelId: a.modelId, title: a.title, maker: a.maker, ...body, ...(withRefs ? { refs: refs.map((x) => x.id) } : {}) })
      updateAttributes({ job: r.jobId })
      setRequest('')
      if (withRefs) setRefs([])
    } catch (e) {
      updateAttributes({ status: 'error', error: `Couldn’t reach the server: ${(e as Error).message}` })
    }
  }

  const download = async (format: string) => {
    setBusy(format)
    setErr(null)
    try {
      await downloadModel(a.script, a.title, format)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <NodeViewWrapper className="model3d-block" data-drag-handle="">
      <div className="model3d-card">
        <div className="model3d-head">
          <Box size={18} />
          <input className="model3d-title" value={a.title} onChange={(e) => updateAttributes({ title: e.target.value })} placeholder="3D model" aria-label="Model name" readOnly={!editable} />
          {working && (
            <span className="model3d-status">
              <Loader2 size={14} className="spin" /> {empty ? 'Making it…' : 'Changing it…'}
            </span>
          )}
        </div>
        {panel === '3d' && glb ? (
          <Suspense fallback={<div className="model3d-picture">Opening the 3D view…</div>}>
            <Viewer3d url={glb} />
          </Suspense>
        ) : png ? (
          <button className="model3d-picture" {...tap(() => glb && setPanel('3d'))} title="Turn it round in 3D">
            <img src={png} alt={a.title || '3D model'} />
          </button>
        ) : (
          !working && empty && <p className="model3d-hint">Describe what to make – with sizes – and your AI on the server designs it. For example: “a phone stand, 80 mm wide, leaning back 15°”. You can add pictures of what it should look like, too.</p>
        )}
        {working && a.asked && <p className="model3d-asked">“{a.asked}”</p>}
        {a.status === 'error' && a.error && <p className="model3d-error">❌ {a.error}</p>}
        {stalled && <p className="model3d-error">This is taking much longer than it should – the job may have stopped. Ask again below.</p>}
        {ended && <p className="model3d-error">{job?.status === 'cancelled' ? 'Cancelled.' : `It didn’t finish${job?.error ? `: ${job.error}` : '.'}`} Ask again below.</p>}
        {err && <p className="model3d-error">❌ {err}</p>}
        {editable && (
        <form
          className="model3d-ask"
          onSubmit={(e) => {
            e.preventDefault()
            if (request.trim()) void send({ request: request.trim() })
          }}
        >
          <input
            value={request}
            onChange={(e) => setRequest(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))
              if (!files.length) return
              e.preventDefault()
              void addRefs(files)
            }}
            placeholder={empty ? 'What should it be?' : 'Describe a change: “make it 10 mm taller”'}
            disabled={working}
          />
          <input
            ref={picker}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              void addRefs([...(e.target.files ?? [])])
              e.target.value = ''
            }}
          />
          <button type="button" {...tap(() => picker.current?.click())} disabled={working || refs.length >= MAX_REFS} aria-label="Add a picture of what it should look like" title="Add a picture of what it should look like">
            <ImagePlus size={15} />
          </button>
          <button type="submit" disabled={!request.trim() || working} aria-label={empty ? 'Make it' : 'Change it'}>
            <Send size={15} />
          </button>
        </form>
        )}
        {editable && refs.length > 0 && (
          <div className="model3d-refs">
            {refs.map((r) => (
              <span key={r.id} className="model3d-ref-pick">
                <img className="model3d-ref" src={r.url} alt="Reference picture" />
                <button type="button" aria-label="Remove this picture" {...tap(() => setRefs((all) => all.filter((x) => x.id !== r.id)))}>
                  <X size={12} />
                </button>
              </span>
            ))}
            <small>Your AI for pictures describes {refs.length > 1 ? 'them' : 'it'}, and the model is made to look like {refs.length > 1 ? 'them' : 'it'}.</small>
          </div>
        )}
        {editable && makers && makers.length > 0 && (
          <label className="model3d-maker">
            Made by
            <select
              value={a.maker}
              disabled={working}
              onChange={(e) => {
                updateAttributes({ maker: e.target.value })
                setLastMaker(e.target.value)
              }}
            >
              <option value="">Your AI (as in Settings › AI)</option>
              {makers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                  {m.model ? ` · ${m.model}` : ''}
                </option>
              ))}
              {a.maker && !makers.some((m) => m.id === a.maker) && <option value={a.maker}>(gone – pick another)</option>}
            </select>
          </label>
        )}
        {!empty && (
          <div className="model3d-tools">
            {glb && (
              <button className={panel === '3d' ? 'on' : ''} {...tap(() => setPanel(panel === '3d' ? null : '3d'))}>
                <Rotate3d size={14} /> 3D
              </button>
            )}
            <button className={panel === 'script' ? 'on' : ''} {...tap(() => setPanel(panel === 'script' ? null : 'script'))}>
              <Code2 size={14} /> Script
            </button>
            <button className={panel === 'versions' ? 'on' : ''} {...tap(() => setPanel(panel === 'versions' ? null : 'versions'))}>
              <History size={14} /> Versions ({versions.length})
            </button>
            <button className={panel === 'files' ? 'on' : ''} {...tap(() => setPanel(panel === 'files' ? null : 'files'))}>
              <Download size={14} /> Files
            </button>
          </div>
        )}
        {panel === 'script' && (
          <div className="model3d-script">
            <textarea value={script} onChange={(e) => setScript(e.target.value)} rows={Math.min(16, Math.max(4, script.split('\n').length + 1))} spellCheck={false} readOnly={!editable} />
            {editable && (
              <button {...tap(() => void send({ script }))} disabled={working || script === a.script}>
                Build this script
              </button>
            )}
          </div>
        )}
        {panel === 'versions' && (
          <ul className="model3d-versions">
            {[...versions].reverse().map((v, i) => (
              <li key={v.at}>
                <span>
                  {new Date(v.at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })} – {v.request}
                  <small> ({v.by})</small>
                  {v.refs && v.refs.length > 0 && (
                    <span className="model3d-refs">
                      {v.refs.map((id) => (
                        <RefThumb key={id} id={id} />
                      ))}
                    </span>
                  )}
                </span>
                {v.glb === a.glb ? (
                  <small>shown</small>
                ) : !editable ? null : (
                  <button className="text" {...tap(() => updateAttributes({ script: v.script, glb: v.glb, png: v.png ?? '' }))}>
                    {i === 0 ? 'Show' : 'Go back to this'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {panel === 'files' && (
          <div className="model3d-files">
            {FORMATS.map((x) => (
              <button key={x.f} {...tap(() => void download(x.f))} disabled={busy !== null}>
                {busy === x.f ? <Loader2 size={14} className="spin" /> : <Download size={14} />} {x.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </NodeViewWrapper>
  )
}
