import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDownToLine, ArrowLeftToLine, ArrowRightToLine, ArrowUpToLine, Columns3, Maximize2 } from 'lucide-react'
import { PANEL_NAME, columnLayout, columnOf, isStacked, moveColumns, sayColumn, stackPanel, unstackPanel, type Drop, type PanelId } from '../lib/columns'
import { PLACE_TEXT, SIDE_TEXT, moveWorkspace, wsLayout, type WsPlace, type WsSide } from '../lib/workspaceLayout'

/**
 * Dragging a column by its header (see lib/columns): once the pointer has
 * moved a little, the other columns show where it can go – the top or bottom
 * half of each – and the note, "its own column", when it's stacked now.
 * Escape, or letting go anywhere else, leaves everything as it was.
 *
 * The workspace moves the same way (lib/workspaceLayout): its top bar to the
 * left, right or bottom of the notes (or full screen over them), and its side
 * panel's tab row to the left, right, top or bottom of the terminal tabs.
 */

const HEADS = '.sidebar-head, .list-head, .ask-dock .ask-chat-head'
const WS_TOP = '.ws-overlay:not(.ws-phone) > .ws-top'
const WS_SIDE = '.ws-overlay:not(.ws-phone) .ws-side-tabs'
/** big enough for the workspace to sit beside the notes (as App's canDock) */
const CAN_DOCK = '(min-width: 1100px)'
const NOT_FROM = 'button, a, input, select, textarea, label, [contenteditable="true"], .menu-anchor, .menu'
/** how far the pointer moves before it's a drag, not a click */
const SLOP = 6

type Zone = { key: string; rect: DOMRect; label: string; apply: () => void; kind: Drop | 'own' | 'left' | 'right' | 'full' }
/** what's being dragged: its name for the chip, and where it can go (worked out when the drag starts) */
type Source = { name: string; zones: () => Zone[] }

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

/** the workspace's top bar: beside the notes at the left / right / bottom, or full screen over them */
function wsPlaceZones(): Zone[] {
  if (!window.matchMedia(CAN_DOCK).matches) return []
  const l = wsLayout.get()
  const W = innerWidth
  const H = innerHeight
  const side = Math.round(W * 0.28)
  const mid = W - 2 * side
  const cut = Math.round(H * 0.6)
  const spots: { key: WsPlace | 'full'; rect: DOMRect }[] = [
    { key: 'left', rect: new DOMRect(0, 0, side, H) },
    { key: 'full', rect: new DOMRect(side, 0, mid, cut) },
    { key: 'bottom', rect: new DOMRect(side, cut, mid, H - cut) },
    { key: 'right', rect: new DOMRect(W - side, 0, side, H) },
  ]
  return spots
    .filter((s) => (s.key === 'full' ? l.docked : !(l.docked && l.place === s.key)))
    .map((s) =>
      s.key === 'full'
        ? { key: 'ws-full', rect: s.rect, kind: 'full', label: 'Full screen, over the notes', apply: () => moveWorkspace({ docked: false }, 'The workspace is over the notes now') }
        : {
            key: `ws-${s.key}`,
            rect: s.rect,
            kind: s.key === 'bottom' ? 'below' : s.key,
            label: PLACE_TEXT[s.key],
            apply: () => moveWorkspace({ docked: true, place: s.key as WsPlace }, `${PLACE_TEXT[s.key as WsPlace]} now`),
          },
    )
}

/** the workspace's side panel (Files, Git, Notes, Auto): a side of the terminal tabs */
function wsSideZones(): Zone[] {
  const r = document.querySelector('.ws-overlay:not(.ws-phone) .ws-main')?.getBoundingClientRect()
  if (!r || r.width < 80 || r.height < 80) return []
  const cur = wsLayout.get().side
  const edge = Math.round(r.width * 0.25)
  const half = (r.height) / 2
  const spots: { key: WsSide; rect: DOMRect; kind: Zone['kind'] }[] = [
    { key: 'left', rect: new DOMRect(r.left, r.top, edge, r.height), kind: 'left' },
    { key: 'top', rect: new DOMRect(r.left + edge, r.top, r.width - 2 * edge, half), kind: 'above' },
    { key: 'bottom', rect: new DOMRect(r.left + edge, r.top + half, r.width - 2 * edge, half), kind: 'below' },
    { key: 'right', rect: new DOMRect(r.right - edge, r.top, edge, r.height), kind: 'right' },
  ]
  return spots
    .filter((s) => s.key !== cur)
    .map((s) => ({ key: `side-${s.key}`, rect: s.rect, kind: s.kind, label: SIDE_TEXT[s.key], apply: () => moveWorkspace({ side: s.key }, `${SIDE_TEXT[s.key]} now`) }))
}

/** what a press on `t` would drag, if anything */
function sourceOf(t: Element): Source | null {
  if (t.closest(WS_TOP)) return { name: 'the workspace', zones: wsPlaceZones }
  if (t.closest(WS_SIDE)) return { name: 'Files, Git, Notes and Auto', zones: wsSideZones }
  if (!t.closest(HEADS)) return null
  const p = panelOf(t)
  return p ? { name: PANEL_NAME[p], zones: () => zonesFor(p) } : null
}

/** Installs the header drag for the columns (computer / iPad, not phones) and draws the drop targets while dragging. */
export function ColumnDrag({ enabled }: { enabled: boolean }) {
  const [drag, setDrag] = useState<{ name: string; zones: Zone[]; x: number; y: number; over: string | null } | null>(null)
  const dragRef = useRef(drag)
  dragRef.current = drag

  useEffect(() => {
    if (!enabled) return
    let pending: { src: Source; x0: number; y0: number; id: number } | null = null
    const hit = (zones: Zone[], x: number, y: number) => zones.find((z) => x >= z.rect.left && x < z.rect.right && y >= z.rect.top && y < z.rect.bottom)?.key ?? null
    const end = () => {
      pending = null
      document.body.classList.remove('col-dragging')
      setDrag(null)
    }
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || e.pointerType === 'touch') return
      const t = e.target as Element | null
      if (!t?.closest || t.closest(NOT_FROM)) return
      const src = sourceOf(t)
      if (!src) return
      pending = { src, x0: e.clientX, y0: e.clientY, id: e.pointerId }
    }
    const move = (e: PointerEvent) => {
      const d = dragRef.current
      if (d) {
        setDrag({ ...d, x: e.clientX, y: e.clientY, over: hit(d.zones, e.clientX, e.clientY) })
        return
      }
      if (!pending || e.pointerId !== pending.id) return
      if (Math.hypot(e.clientX - pending.x0, e.clientY - pending.y0) < SLOP) return
      const zones = pending.src.zones()
      if (!zones.length) return void (pending = null)
      window.getSelection()?.removeAllRanges()
      document.body.classList.add('col-dragging')
      setDrag({ name: pending.src.name, zones, x: e.clientX, y: e.clientY, over: hit(zones, e.clientX, e.clientY) })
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
            {z.kind === 'above' ? <ArrowUpToLine size={15} /> : z.kind === 'below' ? <ArrowDownToLine size={15} /> : z.kind === 'left' ? <ArrowLeftToLine size={15} /> : z.kind === 'right' ? <ArrowRightToLine size={15} /> : z.kind === 'full' ? <Maximize2 size={15} /> : <Columns3 size={15} />}
            {z.label}
          </span>
        </div>
      ))}
      <div className="col-drag-chip" style={{ left: drag.x + 14, top: drag.y + 14 }}>
        {over ? over.label : `Moving ${drag.name} · Esc to cancel`}
      </div>
    </div>,
    document.body,
  )
}
