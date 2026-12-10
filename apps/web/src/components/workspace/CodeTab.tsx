import { useEffect, useRef, useState } from 'react'
import { Bot, RotateCw, Save } from 'lucide-react'
import { EditorView, basicSetup } from 'codemirror'
import { Compartment, EditorState } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { oneDark } from '@codemirror/theme-one-dark'
import { q, wapi, type FileData } from '../../lib/workspaceApi'

/**
 * A file of the project: read, edited and saved (refused when it changed on
 * the server meanwhile – Claude or a terminal may be at work on it too). A
 * selection, or the whole file, can be handed to Claude in a terminal tab.
 */

export function CodeTab({
  project,
  path,
  visible,
  onDirty,
  onSendToClaude,
}: {
  project: string
  path: string
  visible: boolean
  onDirty: (dirty: boolean) => void
  /** "@path#L3-9 " typed into a terminal running Claude */
  onSendToClaude: (ref: string) => void
}) {
  const host = useRef<HTMLDivElement | null>(null)
  const view = useRef<EditorView | null>(null)
  const saved = useRef('')
  const mtime = useRef<number | null>(null)
  const [file, setFile] = useState<FileData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [sel, setSel] = useState<{ from: number; to: number } | null>(null)
  const lang = useRef(new Compartment())

  const load = async () => {
    setError(null)
    setStatus(null)
    try {
      const f = await wapi<FileData>('GET', `/api/projects/${project}/file?path=${q(path)}`)
      setFile(f)
      mtime.current = f.mtime
      saved.current = f.content ?? ''
      const v = view.current
      if (v && f.content !== null) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: f.content } })
      setDirty(false)
      onDirty(false)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const save = async () => {
    const v = view.current
    if (!v) return
    setStatus('Saving…')
    try {
      const text = v.state.doc.toString()
      const r = await wapi<{ mtime: number }>('PUT', `/api/projects/${project}/file?path=${q(path)}`, { content: text, mtime: mtime.current })
      mtime.current = r.mtime
      saved.current = text
      setDirty(false)
      onDirty(false)
      setStatus('Saved')
      setTimeout(() => setStatus((s) => (s === 'Saved' ? null : s)), 1500)
    } catch (e) {
      setStatus(`❌ ${(e as Error).message}`)
    }
  }
  const saveRef = useRef(save)
  saveRef.current = save

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, path])

  // the editor, once there's text to show
  useEffect(() => {
    if (!host.current || !file || file.content === null || view.current) return
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: file.content,
        extensions: [
          basicSetup,
          oneDark,
          lang.current.of([]),
          EditorView.lineWrapping,
          keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (void saveRef.current(), true) }]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              const d = u.state.doc.toString() !== saved.current
              setDirty(d)
              onDirty(d)
            }
            if (u.selectionSet || u.docChanged) {
              const r = u.state.selection.main
              setSel(r.empty ? null : { from: r.from, to: r.to })
            }
          }),
        ],
      }),
    })
    view.current = v
    // its language, loaded when needed
    const desc = LanguageDescription.matchFilename(languages, path)
    if (desc) void desc.load().then((support) => v.dispatch({ effects: lang.current.reconfigure(support) }))
    return () => {
      v.destroy()
      view.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file === null || file.content === null])

  const send = () => {
    const v = view.current
    let ref = `@${path}`
    if (v && sel) {
      const a = v.state.doc.lineAt(sel.from).number
      const b = v.state.doc.lineAt(sel.to).number
      ref += a === b ? `#L${a}` : `#L${a}-${b}`
    }
    onSendToClaude(`${ref} `)
  }

  return (
    <div className="ws-code" style={{ display: visible ? undefined : 'none' }}>
      <div className="ws-code-bar">
        <span className="ws-code-path" title={path}>
          {path}
          {dirty && ' •'}
        </span>
        {status && <span className="ws-code-status">{status}</span>}
        <button onClick={send} title={sel ? 'Send the selected lines to Claude' : 'Send this file to Claude'}>
          <Bot size={14} /> {sel ? 'Lines to Claude' : 'To Claude'}
        </button>
        <button onClick={() => void load()} title="Reload from the server">
          <RotateCw size={14} />
        </button>
        <button className={dirty ? 'primary' : undefined} onClick={() => void save()} disabled={!dirty} title="Save (⌘S)">
          <Save size={14} /> Save
        </button>
      </div>
      {error && <p className="ws-empty">❌ {error}</p>}
      {file?.binary && <p className="ws-empty">This file isn’t text ({Math.round(file.size / 1024)} KB).</p>}
      {file?.tooBig && <p className="ws-empty">This file is too big to open here ({(file.size / 1024 / 1024).toFixed(1)} MB). Open it in a terminal tab.</p>}
      <div className="ws-code-editor" ref={host} />
    </div>
  )
}
