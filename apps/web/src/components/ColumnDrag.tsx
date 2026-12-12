import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDownToLine, ArrowUpToLine, Columns3 } from 'lucide-react'
import { PANEL_NAME, columnLayout, columnOf, isStacked, moveColumns, sayColumn, stackPanel, unstackPanel, type Drop, type PanelId } from '../lib/columns'

/**
 * Dragging a column by its header (see lib/columns): once the pointer has
 * moved a little, the other columns show where it can go – the top or bottom
 * half of each – and the note, "its own column", when it's stacked now.
 * Escape, or letting go anywhere else, leaves everything as it was.
 */

const HEADS = '.sidebar-head, .list-head, .ask-dock .ask-chat-head'
const NOT_FROM = 'button, a, input, select, textarea, label, [contenteditable="true"], .menu-anchor, .menu'
/** how far the pointer moves before it's a drag, not a click */
const SLOP = 6

type Zone = { key: string; rect: DOMRect; label: string; apply: () => void; kind: Drop | 'own' }

function panelOf(el: Element): PanelId | null {
  if (el.closest('.panel-sidebar')) return el.closest('.sidebar.overlay') ? null : 'folders'
  if (el.closest('.panel-list')) return 'notes'
  if (el.closest('.ask-dock')) return 'chat'
  return null
}

/** where each panel is on screen now (left of the note, plus the chat when it's there) */
function rectOf(p: PanelId): DOMRect | null {
  const el =
    p === 'folders'
      ? document.querySelector('.app .panel-sidebar:not(:has(> .sidebar.overlay))')
      : p === 'notes'
        ? document.querySelector('.app .panel-list')
        : document.querySelector('.app .ask-dock')
  const r = el?.getBoundingClientRect()
  return r && r.width > 40 && r.height > 40 ? r : null
}

function zonesFor(p: PanelId): Zone[] {
  const l = columnLayout.get()
  const out: Zone[] = []
  const move = (next: typeof l, text: string) => () => moveColumns(next, text)
  for (const q of ['folders', 'notes', 'chat'] as PanelId[]) {
    if (q === p) continue
    // the chat at the right of the note isn't a place to stack into (only the columns at the left are)
    if (q === 'chat' && !columnOf(l, 'chat')) continue
    const r = rectOf(q)
    if (!r) continue
    const half = r.height / 2
    for (const where of ['above', 'below'] as Drop[]) {
      const rect = new DOMRect(r.left, where === 'above' ? r.top : r.top + half, r.width, half)
      const next = stackPanel(l, p, q, where)
      const col = columnOf(next, p) ?? [p]
      out.push({ key: `${q}-${where}`, rect, kind: where, label: `${PANEL_NAME[p]} ${where} ${PANEL_NAME[q]}`, apply: move(next, `${sayColumn(col)} share a column now`) })
    }
  }
  if (isStacked(l, p)) {
    const ed = document.querySelector('.app .panel-editor')?.getBoundingClientRect()
    if (ed && ed.width > 40) {
      out.push({
        key: 'own',
        rect: ed,
        kind: 'own',
        label: p === 'chat' ? 'Chat back beside the note' : `${PANEL_NAME[p]} in a column of its own`,
        apply: move(unstackPanel(l, p), p === 'chat' ? 'The chat is back beside the note' : `${PANEL_NAME[p]} have a column of their own again`),
      })
    }
  }
  return out
}

/** Installs the header drag for the columns (computer / iPad, not phones) and draws the drop targets while dragging. */
export function ColumnDrag({ enabled }: { enabled: boolean }) {
  const [drag, setDrag] = useState<{ p: PanelId; zones: Zone[]; x: number; y: number; over: string | null } | null>(null)
  const dragRef = useRef(drag)
  dragRef.current = drag

  useEffect(() => {
    if (!enabled) return
    let pending: { p: PanelId; x0: number; y0: number; id: number } | null = null
    const hit = (zones: Zone[], x: number, y: number) => zones.find((z) => x >= z.rect.left && x < z.rect.right && y >= z.rect.top && y < z.rect.bottom)?.key ?? null
    const end = () => {
      pending = null
      document.body.classList.remove('col-dragging')
      setDrag(null)
    }
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || e.pointerType === 'touch') return
      const t = e.target as Element | null
      if (!t?.closest?.(HEADS) || t.closest(NOT_FROM)) return
      const p = panelOf(t)
      if (!p) return
      pending = { p, x0: e.clientX, y0: e.clientY, id: e.pointerId }
    }
    const move = (e: PointerEvent) => {
      const d = dragRef.current
      if (d) {
        setDrag({ ...d, x: e.clientX, y: e.clientY, over: hit(d.zones, e.clientX, e.clientY) })
        return
      }
      if (!pending || e.pointerId !== pending.id) return
      if (Math.hypot(e.clientX - pending.x0, e.clientY - pending.y0) < SLOP) return
      const zones = zonesFor(pending.p)
      if (!zones.length) return void (pending = null)
      window.getSelection()?.removeAllRanges()
      document.body.classList.add('col-dragging')
      setDrag({ p: pending.p, zones, x: e.clientX, y: e.clientY, over: hit(zones, e.clientX, e.clientY) })
    }
    const up = () => {
      const d = dragRef.current
      if (d?.over) d.zones.find((z) => z.key === d.over)?.apply()
      end()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragRef.current) {
        e.preventDefault()
        e.stopPropagation()
        end()
      }
    }
    // a drag that started never turns into a click on what's under the pointer
    const click = (e: MouseEvent) => {
      if (document.body.classList.contains('col-dragging')) e.stopPropagation()
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', end)
    window.addEventListener('keydown', key, true)
    window.addEventListener('blur', end)
    window.addEventListener('click', click, true)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', end)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', end)
      window.removeEventListener('click', click, true)
      document.body.classList.remove('col-dragging')
    }
  }, [enabled])

  if (!drag) return null
  const over = drag.zones.find((z) => z.key === drag.over)
  return createPortal(
    <div className="col-drop-layer" aria-live="polite">
      {drag.zones.map((z) => (
        <div
          key={z.key}
          className={`col-drop col-drop-${z.kind}${z.key === drag.over ? ' on' : ''}`}
          style={{ left: z.rect.left, top: z.rect.top, width: z.rect.width, height: z.rect.height }}
        >
          <span className="col-drop-label">
            {z.kind === 'above' ? <ArrowUpToLine size={15} /> : z.kind === 'below' ? <ArrowDownToLine size={15} /> : <Columns3 size={15} />}
            {z.label}
          </span>
        </div>
      ))}
      <div className="col-drag-chip" style={{ left: drag.x + 14, top: drag.y + 14 }}>
        {over ? over.label : `Moving ${PANEL_NAME[drag.p]} · Esc to cancel`}
      </div>
    </div>,
    document.body,
  )
}
