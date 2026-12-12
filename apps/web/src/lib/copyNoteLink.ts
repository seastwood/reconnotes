import { Capacitor } from '@capacitor/core'
import { settings } from './settings'

/** The web address that opens a note (appLinks handles #note=ID). In the native app, the server's. */
export function noteUrl(id: string): string {
  const base = Capacitor.isNativePlatform() ? settings.get().serverUrl.replace(/\/$/, '') : location.origin + location.pathname.replace(/\/$/, '')
  return `${base}/#note=${id}`
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * Put a link to a note on the clipboard: pasted into a note it becomes a note link
 * (span[data-note-link], which NoteLink's parseHTML takes); anywhere else it's the note's web address.
 */
export async function copyNoteLink(id: string, title: string): Promise<void> {
  const url = noteUrl(id)
  const html = `<span data-note-link="${esc(id)}">${esc(title || 'Note')}</span>`
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([url], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })])
  } catch {
    await navigator.clipboard.writeText(url)
  }
}
