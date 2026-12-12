import { Extension, type Editor } from '@tiptap/core'
import { Plugin } from '@tiptap/pm/state'
import { NodeSelection } from '@tiptap/pm/state'
import { Slice, type Node as PMNode } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import * as Y from 'yjs'
import { getDrawingMeta, getStrokes, getTranscripts, newId, transcriptSourceKey, wordsKey, type Stroke } from '@reconnotes/core'
import { blocksToText } from './checklistCopy'
import { showToast } from '../lib/toast'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { attachmentBlob } from '../lib/attachments'

/**
 * Copying handwriting, pictures, recordings and files
 * ===================================================
 *
 * A drawing's ink lives in its note (beside the text), so a plain copy would
 * paste an empty drawing – or, in the same note, a second view of the same
 * ink. When a copy includes drawings, pictures, recordings or files, the
 * clipboard also gets everything needed to rebuild them: the ink, drawing
 * heights and recognised text. Pasting (in any note, on any device sharing
 * the clipboard) makes independent copies with new drawing ids. Pictures,
 * recordings and files are stored once on the server and simply referenced.
 */

const ATOMS = new Set(['drawing', 'image', 'audio', 'file'])
const MARK = 'data-reconnotes-blocks'

interface InkCopy {
  strokes: Stroke[]
  height?: number
  transcripts: Record<string, string>
}
interface Payload {
  v: 1
  slice: ReturnType<Slice['toJSON']>
  inks: Record<string, InkCopy>
  /** recognised text of pictures and recordings (att:…, words:att:…) */
  texts: Record<string, string>
}

function hasAtoms(slice: Slice): boolean {
  let found = false
  slice.content.descendants((n) => {
    if (ATOMS.has(n.type.name)) found = true
    return !found
  })
  return found
}

/** Everything needed to rebuild the slice in another note. */
function payloadFor(slice: Slice, doc: Y.Doc): Payload {
  const inks: Record<string, InkCopy> = {}
  const texts: Record<string, string> = {}
  const tr = getTranscripts(doc)
  slice.content.descendants((n) => {
    const drawingId = n.attrs?.drawingId as string | undefined
    if (drawingId && !inks[drawingId]) {
      const transcripts: Record<string, string> = {}
      for (const k of [drawingId, transcriptSourceKey(drawingId)]) {
        const v = tr.get(k)
        if (v) transcripts[k] = v
      }
      inks[drawingId] = { strokes: getStrokes(doc, drawingId).toArray(), height: getDrawingMeta(doc).get(drawingId)?.height, transcripts }
    }
    const att = n.attrs?.attachmentId as string | undefined
    if (att) {
      for (const k of [`att:${att}`, wordsKey(att)]) {
        const v = tr.get(k)
        if (v) texts[k] = v
      }
    }
    return true
  })
  // results an AI job wrote stay with that job: a copy is just text
  const json = slice.toJSON() ?? { content: [] }
  const strip = (n: { attrs?: Record<string, unknown>; content?: unknown[] }) => {
    if (n.attrs && 'job' in n.attrs) n.attrs = { ...n.attrs, job: null }
    ;(n.content as (typeof n)[] | undefined)?.forEach(strip)
  }
  ;(json.content as Parameters<typeof strip>[0][] | undefined)?.forEach(strip)
  return { v: 1, slice: json, inks, texts }
}

const encode = (p: Payload) => btoa(unescape(encodeURIComponent(JSON.stringify(p))))
const decode = (s: string): Payload | null => {
  try {
    const p = JSON.parse(decodeURIComponent(escape(atob(s)))) as Payload
    return p?.v === 1 ? p : null
  } catch {
    return null
  }
}

/** The clipboard contents: normal HTML and text for other apps, plus the payload for Reconnotes. */
function clipboardContent(view: EditorView, slice: Slice, doc: Y.Doc): { html: string; text: string } {
  const { dom } = view.serializeForClipboard(slice)
  const wrap = document.createElement('div')
  wrap.setAttribute(MARK, encode(payloadFor(slice, doc)))
  wrap.append(...Array.from(dom.childNodes))
  const nodes: PMNode[] = []
  slice.content.forEach((n) => nodes.push(n))
  const text = blocksToText(nodes).join('\n').trim() || slice.content.textBetween(0, slice.content.size, '\n', (n) => (ATOMS.has(n.type.name) ? `[${n.type.name}]` : '')).trim()
  return { html: wrap.outerHTML, text }
}

/** Put HTML + text on the system clipboard from a button (not a copy event). */
export async function writeTextClipboard(html: string, text: string): Promise<boolean> {
  // a copy event we fill ourselves works everywhere, inside the tap
  let done = false
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return
    e.clipboardData.setData('text/html', html)
    e.clipboardData.setData('text/plain', text)
    e.preventDefault()
    e.stopImmediatePropagation()
    done = true
  }
  window.addEventListener('copy', onCopy, { capture: true })
  const ta = document.createElement('textarea')
  ta.value = text || ' '
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
  const active = document.activeElement as HTMLElement | null
  document.body.appendChild(ta)
  ta.select()
  try {
    document.execCommand('copy')
  } catch {
    /* fall back below */
  }
  ta.remove()
  window.removeEventListener('copy', onCopy, { capture: true })
  active?.focus?.({ preventScroll: true })
  if (done) return true
  try {
    await navigator.clipboard.write([
      new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) }),
    ])
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Copying with pictures (a checklist item with photos, say)

interface NativeClipboardPlugin {
  write(o: { text: string; html?: string; images?: { data: string; mime: string }[] }): Promise<void>
}
const NativeClipboard = registerPlugin<NativeClipboardPlugin>('NativeClipboard')
const nativeClipboard = () => Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('NativeClipboard')

const toBase64 = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(b)
  })

/** A picture as PNG (the one picture type every browser can put on the clipboard). */
async function asPng(b: Blob): Promise<Blob> {
  if (b.type === 'image/png') return b
  const bmp = await createImageBitmap(b)
  const c = document.createElement('canvas')
  c.width = bmp.width
  c.height = bmp.height
  c.getContext('2d')!.drawImage(bmp, 0, 0)
  return new Promise((resolve, reject) => c.toBlob((p) => (p ? resolve(p) : reject(new Error('no PNG'))), 'image/png'))
}

/** The pictures in a slice, in order. */
function picturesIn(slice: Slice): string[] {
  const ids: string[] = []
  slice.content.descendants((n) => {
    if (n.type.name === 'image' && n.attrs.attachmentId) ids.push(n.attrs.attachmentId as string)
    return true
  })
  return ids
}

/**
 * Pictures ready to copy, as data: addresses – made when one is selected, so ⌘C (a copy event,
 * which can't wait for a file to load) puts the picture itself in the HTML, not just its name.
 */
const ready = new Map<string, string>()
export function primePictureCopy(id: string) {
  if (ready.has(id)) return
  void attachmentBlob(id)
    .then(async (b) => {
      if (!b || !b.type.startsWith('image/') || b.size > 8_000_000) return
      ready.set(id, `data:${b.type};base64,${await toBase64(b)}`)
      // the last few only: they're big
      while (ready.size > 6) ready.delete(ready.keys().next().value!)
    })
    .catch(() => {})
}
const withReadyPictures = (html: string) => {
  let out = html
  for (const [id, src] of ready) out = out.split(`data-attachment-id="${id}"`).join(`data-attachment-id="${id}" src="${src}"`)
  return out
}

/** The HTML with each picture's file inside it (other apps can't fetch ours). */
async function inlinePictures(html: string, blobs: Map<string, Blob>): Promise<string> {
  let out = html
  for (const [id, b] of blobs) out = out.split(`data-attachment-id="${id}"`).join(`data-attachment-id="${id}" src="data:${b.type};base64,${await toBase64(b)}"`)
  return out
}

/**
 * Copy some blocks with their pictures: the text (and Reconnotes' own copy,
 * to paste back as a checklist with its pictures), and the pictures as
 * pictures for other apps. Call it straight from a tap / release: browsers
 * only allow the clipboard then. Resolves to whether it worked.
 */
export function copyRich(view: EditorView, slice: Slice, doc: Y.Doc, fallback = true): Promise<boolean> {
  const { html, text } = clipboardContent(view, slice, doc)
  // nothing but pictures: no "[image]" text – apps that take text first would paste that instead of the picture
  const onlyPictures = !text.replace(/\[image\]/g, '').trim()
  const writeClipboard = (h: string, t: string) => (fallback ? writeTextClipboard(h, t) : Promise.resolve(false))
  const ids = picturesIn(slice)
  const blobs = async () => {
    const m = new Map<string, Blob>()
    for (const id of ids) {
      const b = await attachmentBlob(id)
      if (b && b.type.startsWith('image/')) m.set(id, b)
    }
    return m
  }
  // the iPhone / iPad app: any time, every picture
  if (nativeClipboard())
    return (async () => {
      const m = await blobs()
      const images = await Promise.all([...m.values()].map(async (b) => ({ data: await toBase64(b), mime: b.type })))
      await NativeClipboard.write({ text: onlyPictures ? '' : text, html: await inlinePictures(html, m), images })
      return true
    })().catch(() => writeClipboard(html, text))
  if (!ids.length || typeof ClipboardItem === 'undefined') return writeClipboard(html, text)
  // a browser: one clipboard item, made now (during the tap), filled in as the pictures load
  const loaded = blobs()
  try {
    const item = new ClipboardItem({
      ...(onlyPictures ? {} : { 'text/plain': new Blob([text], { type: 'text/plain' }) }),
      'text/html': loaded.then(async (m) => new Blob([await inlinePictures(html, m)], { type: 'text/html' })),
      'image/png': loaded.then((m) => {
        const first = [...m.values()][0]
        if (!first) throw new Error('no picture')
        return asPng(first)
      }),
    })
    return navigator.clipboard.write([item]).then(
      () => true,
      () => writeClipboard(html, text),
    )
  } catch {
    return writeClipboard(html, text)
  }
}

/** Paste a payload: fresh drawing ids with their ink copied into this note. */
function pastePayload(view: EditorView, p: Payload, doc: Y.Doc): boolean {
  const ids = new Map<string, string>()
  const remap = (n: { type?: string; attrs?: Record<string, unknown>; content?: unknown[] }) => {
    if (n.attrs) {
      const d = n.attrs.drawingId as string | undefined
      if (d) {
        if (!ids.has(d)) ids.set(d, newId())
        n.attrs = { ...n.attrs, drawingId: ids.get(d) }
      }
      if (n.type === 'dueDate' && n.attrs.id) n.attrs = { ...n.attrs, id: newId() }
    }
    ;(n.content as (typeof n)[] | undefined)?.forEach(remap)
  }
  const json = JSON.parse(JSON.stringify(p.slice)) as { content?: Parameters<typeof remap>[0][] }
  json.content?.forEach(remap)
  let slice: Slice
  try {
    slice = Slice.fromJSON(view.state.schema, json)
  } catch {
    return false
  }
  doc.transact(() => {
    const tr = getTranscripts(doc)
    for (const [oldId, newDrawing] of ids) {
      const ink = p.inks[oldId]
      if (!ink) continue
      getStrokes(doc, newDrawing).push(ink.strokes.map((s) => ({ ...s, pts: [...s.pts] })))
      if (ink.height) getDrawingMeta(doc).set(newDrawing, { height: ink.height })
      for (const [k, v] of Object.entries(ink.transcripts)) tr.set(k === oldId ? newDrawing : k.replace(oldId, newDrawing), v)
    }
    for (const [k, v] of Object.entries(p.texts)) if (!tr.has(k)) tr.set(k, v)
  })
  view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta('paste', true))
  return true
}

/** Copy or cut the block (drawing, picture, recording, file) at a position – the blocks' own Copy / Cut buttons. */
export function copyBlock(editor: Editor, pos: number | undefined, doc: Y.Doc, cut = false) {
  return copyBlockIn(editor.view, pos, doc, cut)
}

/** Resolves to whether it was copied. */
async function copyBlockIn(view: EditorView, pos: number | undefined, doc: Y.Doc, cut = false): Promise<boolean> {
  if (typeof pos !== 'number') return false
  const node = view.state.doc.nodeAt(pos)
  if (!node) return false
  const slice = new Slice(view.state.doc.slice(pos, pos + node.nodeSize).content, 0, 0)
  const { html, text } = clipboardContent(view, slice, doc)
  // a picture as the picture too, for other apps
  const ok = await (node.type.name === 'image' ? copyRich(view, slice, doc) : writeTextClipboard(html, text))
  if (!ok) return showToast('Couldn’t copy – try selecting it and using Copy'), false
  const what = node.type.name === 'drawing' ? 'Handwriting' : node.type.name === 'image' ? 'Picture' : node.type.name === 'audio' ? 'Recording' : 'File'
  if (cut) {
    const tr = view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)).deleteSelection()
    view.dispatch(tr)
  }
  showToast(`${what} ${cut ? 'cut' : 'copied'} – paste it in any note`)
  return true
}

export const BlockClipboard = Extension.create<{ doc: Y.Doc | null }>({
  name: 'blockClipboard',
  addOptions() {
    return { doc: null }
  },
  addProseMirrorPlugins() {
    const doc = this.options.doc
    const copy = (view: EditorView, e: ClipboardEvent, cut: boolean) => {
      const sel = view.state.selection
      if (!doc || sel.empty || !e.clipboardData) return false
      const slice = sel.content()
      if (!hasAtoms(slice)) return false // plain text: the usual copy
      const { html, text } = clipboardContent(view, slice, doc)
      const pictures = picturesIn(slice)
      // the pictures inside the HTML where they're ready; nothing but pictures: no "[image]" text
      e.clipboardData.setData('text/html', pictures.length ? withReadyPictures(html) : html)
      if (!pictures.length || text.replace(/\[image\]/g, '').trim()) e.clipboardData.setData('text/plain', text)
      e.preventDefault()
      // with pictures: the pictures themselves too (⌘C on a picture pastes the picture in other apps, not "[image]")
      if (pictures.length && (nativeClipboard() || (typeof ClipboardItem !== 'undefined' && Boolean(navigator.clipboard)))) void copyRich(view, slice, doc, false)
      if (cut) view.dispatch(view.state.tr.deleteSelection().scrollIntoView().setMeta('uiEvent', 'cut'))
      return true
    }
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            copy: (view, e) => copy(view, e, false),
            cut: (view, e) => copy(view, e, true),
          },
          // ⌘C / ⌘X on a selected picture (or text with pictures): what its Copy / Cut button does, straight from the key press –
          // Safari (and the app) drop a picture added to the copy event, so nothing got copied
          handleKeyDown: (view, e) => {
            const sel = view.state.selection
            if (!doc || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || !/^[cx]$/i.test(e.key)) return false
            const cut = e.key.toLowerCase() === 'x' && view.editable
            if (sel instanceof NodeSelection && sel.node.type.name === 'image') {
              e.preventDefault()
              void copyBlockIn(view, sel.from, doc, cut)
              return true
            }
            // text and pictures together: all of it – the text, and the pictures in their places
            if (sel.empty || !picturesIn(sel.content()).length) return false
            e.preventDefault()
            void copyRich(view, sel.content(), doc)
            if (cut) view.dispatch(view.state.tr.deleteSelection().scrollIntoView().setMeta('uiEvent', 'cut'))
            return true
          },
          handlePaste: (view, e) => {
            const html = e.clipboardData?.getData('text/html') ?? ''
            if (!doc || !html.includes(MARK)) return false
            const m = new RegExp(`${MARK}="([^"]+)"`).exec(html)
            const p = m ? decode(m[1]) : null
            return p ? pastePayload(view, p, doc) : false
          },
        },
      }),
    ]
  },
})
