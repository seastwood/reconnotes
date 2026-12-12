import { Fragment, type ReactNode } from 'react'
import { PANEL_NAME, columnLayout, setColumnLayout, useColumnLayout, type PanelId } from '../lib/columns'
import { ColumnResizer } from './ColumnResizer'

/** the least a stacked panel keeps of the column's height */
const MIN_H = 120

/**
 * A column holding several panels one above the other (see lib/columns): a
 * bar between each two – drag it to share the height out, double-click it
 * (or Home) to share it equally, arrow keys to nudge. The column's width is
 * the notes list's when the notes are in it, else the folders', with the
 * usual handle on its right edge.
 */
export function StackColumn({
  panels,
  render,
  shown,
  expanded,
  resizable,
}: {
  panels: PanelId[]
  render: (p: PanelId) => ReactNode
  /** on screen now (a hidden one keeps its place but takes no room, and the others share the column) */
  shown: (p: PanelId) => boolean
  expanded: boolean
  resizable: boolean
}) {
  const { weights } = useColumnLayout()
  const notes = panels.includes('notes')
  const name = notes ? '--list-w' : '--sidebar-w'
  const on = panels.filter(shown)
  return (
    <div className={`stack-col${notes ? ' has-notes' : ''}${expanded && notes ? ' expanded' : ''}${on.length ? '' : ' off'}`} style={{ width: expanded && notes ? undefined : `var(${name})` }}>
      {panels.map((p) => (
        <Fragment key={p}>
          {/* a bar only between two panels on screen */}
          {on.indexOf(p) > 0 && <StackDivider above={on[on.indexOf(p) - 1]} below={p} />}
          <div className={`stack-pane stack-pane-${p}${on.includes(p) ? '' : ' off'}`} data-pane={p} style={{ flexGrow: weights[p] ?? 1 }}>
            {render(p)}
          </div>
        </Fragment>
      ))}
      {resizable && !(expanded && notes) && <ColumnResizer name={name} label={notes ? 'notes list' : 'folders'} />}
    </div>
  )
}

function StackDivider({ above, below }: { above: PanelId; below: PanelId }) {
  const panes = (el: HTMLElement) => {
    const col = el.parentElement
    const a = col?.querySelector<HTMLElement>(`:scope > [data-pane="${above}"]`)
    const b = col?.querySelector<HTMLElement>(`:scope > [data-pane="${below}"]`)
    return a && b ? { a, b } : null
  }
  /** the two panels' share as weights, so `aH` of their joint height goes to the upper one */
  const weightsFor = (a: HTMLElement, b: HTMLElement, aH: number) => {
    const total = a.offsetHeight + b.offsetHeight
    const w = columnLayout.get().weights
    const sum = (w[above] ?? 1) + (w[below] ?? 1)
    const h = Math.max(MIN_H, Math.min(total - MIN_H, aH))
    return { wa: (sum * h) / total, wb: (sum * (total - h)) / total }
  }
  const commit = (wa: number, wb: number) => {
    const l = columnLayout.get()
    setColumnLayout({ ...l, weights: { ...l.weights, [above]: wa, [below]: wb } })
  }
  const start = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    const p = panes(e.currentTarget)
    if (!p) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    const y0 = e.clientY
    const h0 = p.a.offsetHeight
    let last = weightsFor(p.a, p.b, h0)
    document.body.classList.add('row-resizing')
    // live: only the two panes' style (the app isn't drawn again for every move)
    const move = (ev: PointerEvent) => {
      last = weightsFor(p.a, p.b, h0 + ev.clientY - y0)
      p.a.style.flexGrow = String(last.wa)
      p.b.style.flexGrow = String(last.wb)
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      document.body.classList.remove('row-resizing')
      commit(last.wa, last.wb)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }
  const equal = () => commit(1, 1)
  const key = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Home') return void (e.preventDefault(), equal())
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    const p = panes(e.currentTarget)
    if (!p) return
    e.preventDefault()
    const { wa, wb } = weightsFor(p.a, p.b, p.a.offsetHeight + (e.key === 'ArrowUp' ? -32 : 32))
    commit(wa, wb)
  }
  return (
    <div
      className="stack-divider"
      role="separator"
      aria-orientation="horizontal"
      aria-label={`Between ${PANEL_NAME[above]} and ${PANEL_NAME[below]}`}
      tabIndex={0}
      title="Drag to share the height · double-click to share it equally"
      onPointerDown={start}
      onDoubleClick={equal}
      onKeyDown={key}
    />
  )
}
