import * as Y from 'yjs'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { getContent, getStrokes, noteDocName, noteToMarkdown } from '@reconnotes/core'
import { attachmentBlob } from './attachments'
import { inkSvg } from './printNote'
import { saveBlob } from './files'
import { sync } from './sync'

/**
 * A whole note, to hand to an AI (or any Markdown app)
 * ====================================================
 *
 * The note as Markdown with everything that can come along: the text that was
 * recognised in handwriting, pictures and recordings is written into it, and
 * each picture, drawing (as a PNG) and file is a file of its own beside it,
 * linked from the Markdown by name ("01 Whiteboard.jpg").
 *
 * - *Copy as Markdown* puts the text on the clipboard: paste it anywhere.
 * - *Export Markdown* hands over the files too: the share sheet on the iPhone
 *   and iPad (straight into the Claude app, Files, AirDrop…), a zip elsewhere
 *   – or just the .md when the note has nothing but text.
 */

export interface NoteBundle {
  title: string
  md: string
  files: { name: string; blob: Blob }[]
  /** pictures and files not on this device (and the server not reachable) */
  missing: number
}

const EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/svg+xml': '.svg',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/webm': '.webm',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
}

/** A name that's safe as a file name everywhere. */
export const safeFileName = (s: string, fallback = 'Note') =>
  s.split('\n')[0].replace(/[\\/:*?"<>|#[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback

/** A drawing as a PNG on white (2× for sharpness). */
async function drawingPng(doc: Y.Doc, drawingId: string): Promise<Blob | null> {
  if (!getStrokes(doc, drawingId).length) return null
  const svg = inkSvg(doc, drawingId)
  if (!svg) return null
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg)
  const w = Number(vb?.[1] ?? 800)
  const h = Number(vb?.[2] ?? 600)
  const url = URL.createObjectURL(new Blob([svg.replace('<svg ', `<svg width="${w}" height="${h}" `)], { type: 'image/svg+xml' }))
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = () => reject(new Error('drawing'))
      i.src = url
    })
    const c = document.createElement('canvas')
    c.width = w * 2
    c.height = h * 2
    const g = c.getContext('2d')!
    g.fillStyle = '#fff'
    g.fillRect(0, 0, c.width, c.height)
    g.drawImage(img, 0, 0, c.width, c.height)
    return await new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/png'))
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** The note as Markdown, with its pictures, drawings and files. */
export async function noteBundle(noteId: string, title: string, opts: { files?: boolean } = {}): Promise<NoteBundle> {
  const withFiles = opts.files ?? true
  const { handle, close } = sync.open(noteDocName(noteId))
  try {
    await handle.loaded
    const doc = handle.doc
    // what's in the note, in order
    const found: { kind: 'image' | 'audio' | 'file' | 'drawing'; id: string; label: string }[] = []
    const walk = (el: Y.XmlElement | Y.XmlFragment) => {
      for (const c of el.toArray()) {
        if (!(c instanceof Y.XmlElement)) continue
        const n = c.nodeName
        if (n === 'image' || n === 'audio' || n === 'file') {
          const id = c.getAttribute('attachmentId') as string
          const label = ((n === 'image' ? c.getAttribute('alt') : c.getAttribute('name')) as string) || (n === 'image' ? 'Picture' : n === 'audio' ? 'Recording' : 'File')
          if (id) found.push({ kind: n, id, label })
        } else if (n === 'drawing') {
          const id = c.getAttribute('drawingId') as string
          if (id) found.push({ kind: 'drawing', id, label: 'Drawing' })
        }
        walk(c)
      }
    }
    walk(getContent(doc))

    const names = new Map<string, string>()
    const files: NoteBundle['files'] = []
    const used = new Set<string>()
    let missing = 0
    let n = 0
    if (withFiles) {
      for (const f of found) {
        if (names.has(f.id)) continue
        const blob = f.kind === 'drawing' ? await drawingPng(doc, f.id) : await attachmentBlob(f.id)
        if (!blob) {
          if (f.kind !== 'drawing') missing++
          continue
        }
        const label = safeFileName(f.label.replace(/\.[a-z0-9]{1,5}$/i, ''), f.kind)
        const ext = f.kind === 'drawing' ? '.png' : (/\.[a-z0-9]{1,5}$/i.exec(f.label)?.[0] ?? EXT[blob.type] ?? '')
        let name = `${String(++n).padStart(2, '0')} ${label}${ext}`
        for (let i = 2; used.has(name.toLowerCase()); i++) name = `${String(n).padStart(2, '0')} ${label} (${i})${ext}`
        used.add(name.toLowerCase())
        names.set(f.id, name)
        files.push({ name, blob })
      }
    }
    const link = (name: string) => `<${name}>`
    const md = noteToMarkdown(doc, {
      attachmentText: true,
      attachmentUrl: (id) => (names.has(id) ? link(names.get(id)!) : `rn-att:${id}`),
      drawingPlaceholder: (id) => (names.has(id) ? `![Drawing](${link(names.get(id)!)})` : ''),
    })
      // what isn't a file beside it is said in words: "[Picture: Whiteboard]"
      .replace(/(!?)\[([^\]\n]*)\]\(rn-att:([^)\s]+)\)/g, (_, bang: string, label: string, id: string) => {
        const kind = found.find((f) => f.id === id)?.kind
        const what = bang || kind === 'image' ? 'Picture' : kind === 'audio' ? 'Recording' : 'File'
        return label ? `[${what}: ${label}]` : `[${what}]`
      })
    return { title: safeFileName(title), md, files, missing }
  } finally {
    close()
  }
}

// ---------------------------------------------------------------------------
// Copy

/**
 * Copy the note as Markdown. Call it straight from the tap: browsers only
 * allow the clipboard then, so the clipboard item is made now and filled in
 * once the note's text is ready.
 */
export async function copyNoteMarkdown(noteId: string, title: string): Promise<NoteBundle> {
  const ready = noteBundle(noteId, title, { files: false })
  const text = ready.then((b) => new Blob([b.md], { type: 'text/plain' }))
  let copied = false
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })])
      copied = true
    } catch {
      /* below */
    }
  }
  const b = await ready
  if (!copied) {
    try {
      await navigator.clipboard.writeText(b.md)
      copied = true
    } catch {
      copied = legacyCopy(b.md)
    }
  }
  if (!copied) throw new Error('Couldn’t copy to the clipboard – try Export Markdown instead.')
  return b
}

function legacyCopy(text: string): boolean {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
  const active = document.activeElement as HTMLElement | null
  document.body.appendChild(ta)
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  ta.remove()
  active?.focus?.({ preventScroll: true })
  return ok
}

// ---------------------------------------------------------------------------
// Export

interface ShareManyPlugin {
  shareMany(o: { files: { data: string; name: string }[] }): Promise<void>
}
const FilePreview = registerPlugin<ShareManyPlugin>('FilePreview')

const toBase64 = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(b)
  })

/**
 * Export the note as Markdown with its pictures and files: each a file of its
 * own through the share sheet (iPhone / iPad), else a zip – or a lone .md
 * when there's nothing else. Resolves to what was exported.
 */
export async function exportNoteMarkdown(noteId: string, title: string): Promise<NoteBundle & { as: 'md' | 'share' | 'zip' }> {
  const b = await noteBundle(noteId, title)
  const mdFile = { name: `${b.title}.md`, blob: new Blob([b.md], { type: 'text/markdown' }) }
  if (!b.files.length) {
    await saveBlob(mdFile.blob, mdFile.name)
    return { ...b, as: 'md' }
  }
  const all = [mdFile, ...b.files]
  if (Capacitor.isNativePlatform()) {
    try {
      await FilePreview.shareMany({ files: await Promise.all(all.map(async (f) => ({ name: f.name, data: await toBase64(f.blob) }))) })
      return { ...b, as: 'share' }
    } catch (e) {
      // an older build of the app without shareMany: the zip through the share sheet
      if (!/not implemented|unimplemented/i.test(String((e as Error)?.message ?? e))) throw e
    }
  } else {
    // a phone or tablet browser that shares files (Safari on iPad, Chrome on Android)
    const shareable = all.map((f) => new File([f.blob], f.name, { type: f.blob.type || 'application/octet-stream' }))
    const touch = matchMedia('(pointer: coarse)').matches
    if (touch && navigator.canShare?.({ files: shareable })) {
      try {
        await navigator.share({ files: shareable, title: b.title })
        return { ...b, as: 'share' }
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return { ...b, as: 'share' }
      }
    }
  }
  const dir = `${b.title}/`
  await saveBlob(zipStored(await Promise.all(all.map(async (f) => ({ name: dir + f.name, data: new Uint8Array(await f.blob.arrayBuffer()) })))), `${b.title}.zip`)
  return { ...b, as: 'zip' }
}

// ---------------------------------------------------------------------------
// A small zip writer (stored, not compressed: pictures are compressed already)

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(d: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function zipStored(entries: { name: string; data: Uint8Array }[]): Blob {
  const enc = new TextEncoder()
  const now = new Date()
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const e of entries) {
    const name = enc.encode(e.name)
    const crc = crc32(e.data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x0800, true) // UTF-8 names
    local.setUint16(8, 0, true)
    local.setUint16(10, time, true)
    local.setUint16(12, date, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, e.data.length, true)
    local.setUint32(22, e.data.length, true)
    local.setUint16(26, name.length, true)
    local.setUint16(28, 0, true)
    parts.push(new Uint8Array(local.buffer), name, e.data)
    const cd = new DataView(new ArrayBuffer(46))
    cd.setUint32(0, 0x02014b50, true)
    cd.setUint16(4, 20, true)
    cd.setUint16(6, 20, true)
    cd.setUint16(8, 0x0800, true)
    cd.setUint16(10, 0, true)
    cd.setUint16(12, time, true)
    cd.setUint16(14, date, true)
    cd.setUint32(16, crc, true)
    cd.setUint32(20, e.data.length, true)
    cd.setUint32(24, e.data.length, true)
    cd.setUint16(28, name.length, true)
    cd.setUint32(42, offset, true)
    central.push(new Uint8Array(cd.buffer), name)
    offset += 30 + name.length + e.data.length
  }
  const size = central.reduce((s, p) => s + p.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, size, true)
  end.setUint32(16, offset, true)
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: 'application/zip' })
}
