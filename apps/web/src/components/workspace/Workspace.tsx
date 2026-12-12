import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useEdgeSwipeClose } from './edgeSwipe'
import { Bot, Columns2, FileCode, FileDiff, FolderTree, GitBranch, ListChecks, Loader2, Zap, Lock, Maximize2, MoreHorizontal, NotebookText, Plus, SquareTerminal, X } from 'lucide-react'
import { api } from '../../lib/api'
import { Setup, usable, type WorkspaceCheck } from './Setup'
import { useMedia } from '../../lib/media'
import { safeLocalGet, safeLocalSet, useStore } from '../../lib/store'
import { useWorkspace } from '../../lib/workspace'
import { lock, rememberedWithFaceId, unlock, unlockState, unlockWithFaceId, wapi, type Project, type Session } from '../../lib/workspaceApi'
import { biometricName } from '../../lib/biometric'
import { TermSession, type TermHandle } from './TermSession'
import { FileTree } from './FileTree'
import { DiffTab, GitPanel } from './GitPanel'
import { NotesPanel } from './NotesPanel'
import { AutomationsPanel } from './AutomationsPanel'
import { takeWatch, type WatchRequest } from '../../lib/terminal'
import { useRunningAutomations } from '../../lib/jobs'
import type { WsPlace, WsSide } from '../../lib/workspaceLayout'

const CodeTab = lazy(() => import('./CodeTab').then((m) => ({ default: m.CodeTab })))

/**
 * The workspace: a project's code, terminals and notes in one place
 * ==================================================================
 *
 * Projects (server: projects.ts) pair a folder of code on the server with a
 * folder of notes. Here: the files (open, edit, find), terminal tabs that are
 * tmux sessions on the server (they keep running when this closes), git's
 * changes, and the project's notes. "To Claude" anywhere types a reference
 * (@path, @path#L3-9, a note) into the terminal running Claude.
 *
 * On a computer or iPad the side panel and the tabs sit side by side; on a
 * phone one at a time, chosen at the bottom. It all works through the
 * terminal on the server, so it opens with the terminal's password.
 */

type Tab = { id: string; kind: 'term'; session: string; label: string } | { id: string; kind: 'code'; path: string; dirty?: boolean } | { id: string; kind: 'diff'; path: string }
type Side = 'files' | 'git' | 'notes' | 'auto'
/** one of your own AI agents (Ollama) that Claude Code can run on */
type Engine = { id: string; name: string; model: string; command: string }
type PhoneView = Side | 'tabs'

const LAST = 'reconnotes.workspaceProject'
const TABS = 'reconnotes.workspaceTabs'
/** the tabs open in each project, kept so they come back (a terminal tab reattaches to its tmux session) */
type SavedTabs = { tabsBy: Record<string, Tab[]>; activeBy: Record<string, string | null>; splitBy?: Record<string, string[]> }
function savedTabs(): SavedTabs {
  try {
    const v = JSON.parse(localStorage.getItem(TABS) ?? 'null') as SavedTabs | null
    if (v?.tabsBy) return v
  } catch {
    /* none */
  }
  return { tabsBy: {}, activeBy: {} }
}
/** a tab dragged over the tabs' area: the pane it would go beside, and on which side */
type DropAt = { target: string; after: boolean; box: { left: number; top: number; width: number; height: number } }
const TAB_MIME = 'application/x-reconnotes-tab'
const uid = () => Math.random().toString(36).slice(2, 10)
const base = (p: string) => p.split('/').pop() || p

type Props = {
  hidden: boolean
  /** beside the notes (big screens), not over them */
  docked?: boolean
  /** big screens: put it beside the notes, or back over them */
  onDock?: (docked: boolean) => void
  /** docked: at which side of the notes (lib/workspaceLayout) */
  place?: WsPlace
  /** the side panel (Files, Git…): which side of the terminal tabs */
  side?: WsSide
  onClose: () => void
  onOpenNote: (id: string) => void
}

export function Workspace({ hidden, docked = false, onDock, place = 'right', side: sidePlace = 'left', onClose, onOpenNote }: Props) {
  const token = useStore(unlockState, (s) => s.token)
  const phone = useMedia('(max-width: 899px)')
  const overlayClass = `ws-overlay${phone ? ' ws-phone' : ` ws-side-${sidePlace}`}${docked ? ` ws-docked ws-at-${place}` : ''}`
  /** the top bar's buttons on the right: beside/over the notes, and close */
  const topEnd = (
    <>
      {onDock && (
        <button className="icon" onClick={() => onDock(!docked)} aria-label={docked ? 'Over the notes' : 'Beside the notes'} title={docked ? 'Full screen (over the notes)' : 'Side by side with your notes'}>
          {docked ? <Maximize2 size={17} /> : <Columns2 size={17} />}
        </button>
      )}
      <button className="icon" onClick={onClose} aria-label="Close the workspace" title="Close (terminal sessions keep running on the server; Ctrl+` opens it again)">
        <X size={19} />
      </button>
    </>
  )
  const touch = useMedia('(pointer: coarse)')
  // swipe right from the left edge: the workspace slides away to the notes
  useEdgeSwipeClose(!hidden && !docked, onClose)
  const ws = useWorkspace()
  const [projects, setProjects] = useState<Project[] | null>(null)
  const [info, setInfo] = useState<{ home: string; dirs: string[]; tmux: boolean; user: string | null; engines: Engine[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [current, setCurrent] = useState<string | null>(() => localStorage.getItem(LAST))
  const [tabsBy, setTabsBy] = useState<Record<string, Tab[]>>(() => savedTabs().tabsBy)
  const [activeBy, setActiveBy] = useState<Record<string, string | null>>(() => savedTabs().activeBy)
  /** split view: the tabs shown side by side in each project (two or more; otherwise just the active one) */
  const [splitBy, setSplitBy] = useState<Record<string, string[]>>(() => savedTabs().splitBy ?? {})
  const [dragTab, setDragTab] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<DropAt | null>(null)
  const [bodyEl, bodyRef] = useState<HTMLDivElement | null>(null)
  /** the tabs' area is wider than tall: split panes go side by side */
  const [bodyWide, setBodyWide] = useState(true)
  useEffect(() => {
    const el = bodyEl
    if (!el) return
    const ro = new ResizeObserver(() => setBodyWide(el.clientWidth >= el.clientHeight * 1.2))
    ro.observe(el)
    return () => ro.disconnect()
  }, [bodyEl])
  useEffect(() => {
    try {
      const clean = Object.fromEntries(Object.entries(tabsBy).map(([k, list]) => [k, list.map((t) => (t.kind === 'code' ? { ...t, dirty: false } : t))]))
      localStorage.setItem(TABS, JSON.stringify({ tabsBy: clean, activeBy, splitBy }))
    } catch {
      /* private mode */
    }
  }, [tabsBy, activeBy, splitBy])
  const [side, setSide] = useState<Side>('files')
  const [view, setView] = useState<PhoneView>('files')
  const [newOpen, setNewOpen] = useState(false)
  const [menu, setMenu] = useState<'project' | 'plus' | null>(null)
  // the workspace stays mounted while it's away: a menu left open mustn't greet you next time
  useEffect(() => setMenu(null), [hidden])
  // a tap anywhere outside the menu (and its button) closes it, as does Escape
  useEffect(() => {
    if (!menu) return
    const down = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.('.ws-menu-wrap, .ws-menu')) setMenu(null)
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null)
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('keydown', key)
    return () => (document.removeEventListener('pointerdown', down, true), document.removeEventListener('keydown', key))
  }, [menu])
  const [sessions, setSessions] = useState<Session[]>([])
  const [gitKey, setGitKey] = useState(0)
  const [notice, setNotice] = useState<string[] | null>(null)
  const [check, setCheck] = useState<WorkspaceCheck | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [showSetup, setShowSetup] = useState(false)
  const loadCheck = () =>
    api<WorkspaceCheck>('GET', '/api/workspace/check').then(
      (c) => (setCheck(c), setCheckError(null)),
      (e: Error) => setCheckError(e.message),
    )
  useEffect(() => {
    void loadCheck()
  }, [])
  /** a guide from the Reconnotes Setup notes */
  const openGuide = (title: string) => {
    const n = ws.notes.find((x) => !x.trashedAt && x.title === title)
    if (n) onOpenNote(n.id)
  }
  const handles = useRef(new Map<string, TermHandle>())
  /** terminal tabs whose session ended (tmux shows "[exited]"): never reused for a session of the same name */
  const endedTabs = useRef(new Set<string>())
  const lastTerm = useRef<Record<string, string>>({})

  const load = async () => {
    try {
      const r = await wapi<{ projects: Project[]; home: string; dirs: string[]; tmux: boolean; user: string | null; engines?: Engine[] }>('GET', '/api/projects')
      setProjects(r.projects)
      setInfo({ home: r.home, dirs: r.dirs, tmux: r.tmux, user: r.user, engines: r.engines ?? [] })
      setError(null)
      if (!r.projects.some((p) => p.id === current)) setCurrent(r.projects[0]?.id ?? null)
      if (!r.projects.length) setNewOpen(true)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  useEffect(() => {
    if (token) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])
  useEffect(() => {
    if (current) localStorage.setItem(LAST, current)
  }, [current])

  // "Watch it work" on a to-do an AI is working on: its project (the one whose key claimed it), then the automation's terminal
  const [watch, setWatch] = useState<WatchRequest | null>(null)
  useEffect(() => {
    const on = () => {
      const w = takeWatch()
      if (w) setWatch(w)
    }
    on() // asked for before this opened
    window.addEventListener('reconnotes:watch-ai', on)
    return () => window.removeEventListener('reconnotes:watch-ai', on)
  }, [])
  useEffect(() => {
    if (!watch || !token || !projects) return
    const p = watch.project ? projects.find((x) => x.id === watch.project) : watch.key ? projects.find((x) => x.keyId === watch.key) : undefined
    if (!p) {
      setWatch(null)
      setNotice([`${watch.by} isn’t working from one of your workspace projects (it’s an AI app of its own), so there’s nothing here to watch. Its progress shows on the to-do.`])
      return
    }
    // switch first; this runs again once the project's tabs are the current ones
    if (current !== p.id) return setCurrent(p.id)
    setWatch(null)
    if (!showRunning(p.id, watch.task)) {
      // nothing yet: automations look for newly marked to-dos every minute – its terminal opens once one starts
      // (the strip under the top bar says so, and goes once one starts)
      setWaiting({ project: p.id, name: p.name, by: watch.by, task: watch.task, since: Date.now() })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watch, token, projects, current])

  const runningAutos = useRunningAutomations()
  /** Open the terminal of the project's run for this to-do (or the one running). False: none is running. */
  const showRunning = (projectId: string, task?: string): boolean => {
    const here = runningAutos.filter((a) => a.projectId === projectId)
    if (!here.length) return false
    const forIt = task ? here.find((a) => a.refs?.some((r) => r.endsWith(`:${task}`))) : undefined
    const a = forIt ?? here[0]
    // its terminal isn't made yet (its model is being set up on Ollama): a tab now would be a shell of its own
    if (a.step && /ready on Ollama$/.test(a.step)) return false
    openWatched(a.session)
    setNotice(
      task && !forIt && a.tasks?.length
        ? [`“${a.name}” is running, but it started for another to-do (“${a.tasks[0].slice(0, 80)}”). This one may have been claimed from another terminal tab.`]
        : null,
    )
    return true
  }
  // waiting for a run to start (see above): open it when it does; say so plainly if none does
  const [waiting, setWaiting] = useState<{ project: string; name: string; by: string; task?: string; since: number } | null>(null)
  useEffect(() => {
    if (!waiting || current !== waiting.project) return
    if (showRunning(waiting.project, waiting.task)) return setWaiting(null)
    const t = setTimeout(() => {
      setWaiting(null)
      setNotice([
        `No automation of ${waiting.name} started, so ${waiting.by} is working on it some other way: in a terminal tab opened by hand (see Tabs), or it has just finished. Past runs are under Auto.`,
      ])
      setSide('auto')
      if (phone) setView('auto')
    }, 90_000)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, runningAutos, current])

  const project = projects?.find((p) => p.id === current) ?? null
  // what this project's automations are doing now (or that one is awaited): redrawn every second for the times
  const runsHere = runningAutos.filter((a) => a.projectId === current)
  const [, setSecond] = useState(0)
  useEffect(() => {
    if (!runsHere.length && !waiting) return
    const t = setInterval(() => setSecond((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [runsHere.length, waiting])
  // an automation of this project running now: Auto spins, as Jobs does
  const autoBusy = Boolean(current && runningAutos.some((a) => a.projectId === current))
  const tabs = (current && tabsBy[current]) || []
  const active = (current && activeBy[current]) || null
  const setTabs = (fn: (t: Tab[]) => Tab[]) => current && setTabsBy((m) => ({ ...m, [current]: fn(m[current] ?? []) }))
  // split view (not on phones: one tab at a time there)
  const panes = phone ? [] : ((current && splitBy[current]) || []).filter((id) => tabs.some((t) => t.id === id))
  const split = panes.length > 1
  const setSplit = (list: string[]) => current && setSplitBy((m) => ({ ...m, [current]: list.length > 1 ? list : [] }))
  /** shown now: the panes of the split view, or the active tab */
  const shown = (id: string) => (split ? panes.includes(id) : id === active)
  /** a tab chosen (from the tab bar, the files…) while tabs are split: it takes the place of the pane in use */
  const intoSplit = (id: string) => {
    if (!split || panes.includes(id)) return
    const at = active && panes.includes(active) ? panes.indexOf(active) : panes.length - 1
    setSplit(panes.map((x, i) => (i === at ? id : x)))
  }
  /** a tab dropped beside another: both are shown, with the others already split */
  const dropTab = (id: string, target: string, after: boolean) => {
    if (id === target) return
    const list = (split ? panes : [active && active !== id ? active : target]).filter((x) => x !== id)
    if (!list.includes(target)) list.push(target)
    list.splice(list.indexOf(target) + (after ? 1 : 0), 0, id)
    setSplit(list)
    if (current) setActiveBy((m) => ({ ...m, [current]: id }))
    const t = tabs.find((x) => x.id === id)
    if (t?.kind === 'term' && current) lastTerm.current[current] = id
  }
  /** a pane taken out of the split view (its tab stays open) */
  const unsplit = (id: string) => {
    const rest = panes.filter((x) => x !== id)
    setSplit(rest)
    if (active === id && current) setActiveBy((m) => ({ ...m, [current]: rest[0] ?? id }))
  }
  const activate = (id: string | null) => {
    if (!current) return
    if (id) intoSplit(id)
    setActiveBy((m) => ({ ...m, [current]: id }))
    if (phone && id) setView('tabs')
    const t = tabs.find((x) => x.id === id)
    if (t?.kind === 'term') lastTerm.current[current] = id!
  }

  const openTab = (t: Tab) => {
    const same = tabs.find((x) => (x.kind === t.kind && 'path' in x && 'path' in t && x.path === t.path) || (x.kind === 'term' && t.kind === 'term' && x.session === t.session && !endedTabs.current.has(x.id)))
    if (same) return activate(same.id)
    // a tab of an earlier run of this session that has ended: a fresh tab takes its place
    const dead = t.kind === 'term' ? tabs.find((x) => x.kind === 'term' && x.session === t.session && endedTabs.current.has(x.id)) : undefined
    if (dead) {
      endedTabs.current.delete(dead.id)
      handles.current.delete(dead.id)
      setTabs((list) => list.map((x) => (x.id === dead.id ? t : x)))
      if (split) setSplit(panes.map((x) => (x === dead.id ? t.id : x)))
      if (current) setActiveBy((m) => ({ ...m, [current]: t.id }))
      if (current) lastTerm.current[current] = t.id
      if (phone) setView('tabs')
      return
    }
    setTabs((list) => [...list, t])
    intoSplit(t.id)
    if (current) setActiveBy((m) => ({ ...m, [current]: t.id }))
    if (t.kind === 'term' && current) lastTerm.current[current] = t.id
    if (phone) setView('tabs')
  }
  /** an automation's terminal (its tmux session): its tab, or a new one */
  const openWatched = (session: string) => {
    const open = tabs.find((t) => t.kind === 'term' && t.session === session && !endedTabs.current.has(t.id))
    if (open) activate(open.id)
    else openTab({ id: uid(), kind: 'term', session, label: session })
  }
  const openTerm = (label?: string) => {
    const used = new Set(tabs.filter((t) => t.kind === 'term').map((t) => (t as { label: string }).label))
    let n = 1
    while (used.has(String(n))) n++
    const l = label ?? String(n)
    const id = uid()
    openTab({ id, kind: 'term', session: l, label: l })
    return id
  }
  /** A terminal tab that runs a command as soon as its shell is up (e.g. signing in to GitHub). */
  const runInTerm = (label: string, command: string) => {
    const open = tabs.find((t) => t.kind === 'term' && t.label === label)
    const id = open ? open.id : openTerm(label)
    if (open) activate(id)
    const wait = (tries: number) => {
      const h = handles.current.get(id)
      if (h?.ready) {
        h.send(`${command}\r`)
        setTimeout(() => h.focus(), 50)
      } else if (tries) setTimeout(() => wait(tries - 1), 300)
    }
    wait(40)
  }
  const closeTab = (id: string) => {
    const t = tabs.find((x) => x.id === id)
    if (t?.kind === 'code' && t.dirty && !confirm(`${base(t.path)} has changes that aren’t saved. Close it anyway?`)) return
    handles.current.delete(id)
    endedTabs.current.delete(id)
    const rest = tabs.filter((x) => x.id !== id)
    setTabs(() => rest)
    const left = panes.filter((x) => x !== id)
    if (panes.includes(id)) setSplit(left)
    if (active === id && current) setActiveBy((m) => ({ ...m, [current]: (left.length ? left[0] : rest[rest.length - 1]?.id) ?? null }))
  }

  /** Type into the terminal running Claude: the active one, the last one used, or a new one that starts Claude. */
  const toClaude = (text: string) => {
    if (!current) return
    const act = tabs.find((t) => t.id === active)
    const target = act?.kind === 'term' ? act.id : tabs.some((t) => t.id === lastTerm.current[current]) ? lastTerm.current[current] : null
    if (!target) return void startClaude(text)
    handles.current.get(target)?.send(text)
    activate(target)
    setTimeout(() => handles.current.get(target)?.focus(), 50)
  }

  /** A tab with Claude: back to a Claude session still running on the server, or a new one that starts it (then types `text`). */
  const startClaude = async (text = '', engine: Engine | null = null) => {
    if (!current) return
    const running = await wapi<{ sessions: Session[] }>('GET', `/api/projects/${current}/sessions`).then((r) => r.sessions, () => [] as Session[])
    const open = new Set(tabs.filter((t) => t.kind === 'term').map((t) => (t as { session: string }).session))
    // one name per engine: a tab for one model never reattaches to another's session
    const prefix = engine ? `local-${engine.model.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'ai'}` : 'claude'
    const back = running.find((s) => s.label.startsWith(prefix) && !open.has(s.label))
    if (back) {
      const id = uid()
      openTab({ id, kind: 'term', session: back.label, label: back.label })
      if (text) setTimeout(() => handles.current.get(id)?.send(text), 1500)
      return
    }
    const taken = new Set([...running.map((s) => s.label), ...open])
    let label = prefix
    for (let n = 2; taken.has(label); n++) label = `${prefix}-${n}`
    const id = openTerm(label)
    const wait = (tries: number) => {
      const h = handles.current.get(id)
      if (h?.ready) {
        // on your own model: the server's Ollama, through the API Claude Code speaks (the server fills in its address)
        h.send(engine ? `${engine.command}\r` : 'claude\r')
        if (text) setTimeout(() => h.send(text), 2500)
      } else if (tries) setTimeout(() => wait(tries - 1), 300)
    }
    wait(40)
  }

  const ticketFor = (session: string) => async () => {
    const r = await wapi<{ ticket: string }>('POST', '/api/terminal/open', { project: current, session })
    return r.ticket
  }

  const loadSessions = async () => {
    if (!current) return
    setSessions(await wapi<{ sessions: Session[] }>('GET', `/api/projects/${current}/sessions`).then((r) => r.sessions, () => []))
  }

  const openNote = (id: string) => onOpenNote(id)

  if (!check || !usable(check)) {
    if (hidden) return null
    return (
      <div className={overlayClass} role="dialog" aria-label="Workspace">
        {docked && <DockResizer place={place} />}
        <div className="ws-top">
          <span className="ws-title">Workspace</span>
          <span className="ws-grow" />
          {topEnd}
        </div>
        <div className="ws-scroll">
          {checkError ? (
            <p className="ws-empty">
              ❌ {checkError}
              {/not found/i.test(checkError) && ' – the server is older than the workspace: update it with sudo reconnotes-update.'}
            </p>
          ) : !check ? (
            <p className="ws-empty">Looking at the server…</p>
          ) : (
            <Setup check={check} onRecheck={() => void loadCheck()} onOpenGuide={openGuide} onClose={onClose} />
          )}
        </div>
      </div>
    )
  }
  if (!token) return hidden ? null : <Unlock className={overlayClass} docked={docked} place={place} topEnd={topEnd} extras={<Setup compact check={check} onRecheck={() => void loadCheck()} onOpenGuide={openGuide} />} />

  const sideBody = (which: Side) =>
    !project ? null : which === 'files' ? (
      <FileTree project={project.id} onOpen={(p) => openTab({ id: uid(), kind: 'code', path: p })} onSendToClaude={toClaude} />
    ) : which === 'git' ? (
      <GitPanel project={project.id} refreshKey={gitKey} onDiff={(p) => openTab({ id: uid(), kind: 'diff', path: p })} onRunInTerminal={runInTerm} />
    ) : which === 'auto' ? (
      <AutomationsPanel
        project={project.id}
        onWatch={openWatched}
      />
    ) : (
      <NotesPanel project={project} onOpenNote={openNote} onSendToClaude={toClaude} />
    )

  // the split view's grid: side by side where it's wide, one above another where it's tall; more than 3 make two rows (columns)
  const grid = (() => {
    const n = panes.length
    const across = n <= 3 ? n : Math.ceil(n / 2)
    const down = Math.ceil(n / across)
    const cols = bodyWide ? across : down
    const rows = bodyWide ? down : across
    return {
      style: { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` } as React.CSSProperties,
      place: (i: number): React.CSSProperties => {
        if (i < 0) return {}
        // row by row where it's wide, column by column where it's tall; the last one fills what's left of its line
        const line = Math.floor(i / across)
        const at = i % across
        const last = i === n - 1 && at < across - 1
        return bodyWide ? { gridRow: line + 1, gridColumn: last ? `${at + 1} / -1` : at + 1 } : { gridColumn: line + 1, gridRow: last ? `${at + 1} / -1` : at + 1 }
      },
    }
  })()
  /** where a dragged tab would go: the half of the pane under the pointer (left/right where it's wide, top/bottom where it's tall) */
  const dropTarget = (x: number, y: number): DropAt | null => {
    const body = bodyEl
    if (!body) return null
    const outer = body.getBoundingClientRect()
    for (const el of body.querySelectorAll<HTMLElement>(':scope > .ws-pane')) {
      if (el.style.display === 'none') continue
      const r = el.getBoundingClientRect()
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue
      const after = bodyWide ? x > r.left + r.width / 2 : y > r.top + r.height / 2
      const box = bodyWide
        ? { left: r.left - outer.left + (after ? r.width / 2 : 0), top: r.top - outer.top, width: r.width / 2, height: r.height }
        : { left: r.left - outer.left, top: r.top - outer.top + (after ? r.height / 2 : 0), width: r.width, height: r.height / 2 }
      return { target: el.dataset.pane!, after, box }
    }
    // nothing shown yet: the whole area
    return null
  }
  /** an automation at work: which AI, where it is, for how long (phones: a bar under the top; bigger screens: a chip in it) */
  const slowRun = (r: (typeof runsHere)[number]) => Boolean(r.step?.startsWith('Waiting for') && r.stepAt && Date.now() - r.stepAt > 60_000)
  const runAbout = (r: (typeof runsHere)[number]) =>
    `“${r.name}” running ${agoText(r.since)}` +
    (r.tasks?.length ? ` for “${r.tasks[0].slice(0, 60)}${r.tasks[0].length > 60 ? '…' : ''}”${r.tasks.length > 1 ? ` and ${r.tasks.length - 1} more` : ''}` : '') +
    (slowRun(r) ? ' · still running: a local model can take minutes to read Claude Code’s instructions before its first word' : '')
  const canWatch = (r: (typeof runsHere)[number]) => !(r.step && /ready on Ollama$/.test(r.step))
  const waitingHere = Boolean(waiting && waiting.project === current && !runsHere.length)
  const runChips = (
    <>
      {waitingHere && waiting && (
        <span className="ws-run-chip waiting" role="status" title="Automations look for newly marked to-dos once a minute; its terminal opens here as soon as one starts.">
          <span className="ws-run-dot" />
          <span className="ws-run-chip-text">Waiting for an automation · {agoText(waiting.since)}</span>
        </span>
      )}
      {runsHere.map((r) => (
        <button
          key={r.id}
          className={`ws-run-chip${slowRun(r) ? ' slow' : ''}`}
          role="status"
          disabled={!canWatch(r)}
          onClick={() => openWatched(r.session)}
          title={`${r.agent ?? 'Claude'} · ${r.step ?? 'Working'}${r.detail ? ` (${r.detail})` : ''}\n${runAbout(r)}${canWatch(r) ? '\nClick to watch its terminal' : ''}`}
        >
          <span className="ws-run-dot" />
          <span className="ws-run-chip-text">
            <b>{r.agent ?? 'Claude'}</b> · {r.step ?? 'Working'}
            {r.stepAt ? ` · ${agoText(r.stepAt)}` : ''}
          </span>
          {canWatch(r) && <SquareTerminal size={13} />}
        </button>
      ))}
    </>
  )
  const runBars = (
    <>
      {waitingHere && waiting && (
        <div className="ws-run waiting" role="status">
          <span className="ws-run-dot" />
          <span className="ws-run-text">
            <b>Waiting for an automation to start</b> · {agoText(waiting.since)}
            <span className="ws-run-sub">Automations look for newly marked to-dos once a minute; its terminal opens here as soon as one starts.</span>
          </span>
        </div>
      )}
      {runsHere.map((r) => (
        <div key={r.id} className={`ws-run${slowRun(r) ? ' slow' : ''}`} role="status">
          <span className="ws-run-dot" />
          <span className="ws-run-text">
            <b>{r.agent ?? 'Claude'}</b> · {r.step ?? 'Working'}
            {r.detail ? <span className="ws-run-detail"> ({r.detail})</span> : null}
            {r.stepAt ? ` · ${agoText(r.stepAt)}` : ''}
            <span className="ws-run-sub">{runAbout(r)}</span>
          </span>
          {canWatch(r) && <button onClick={() => openWatched(r.session)}>Terminal</button>}
        </div>
      ))}
    </>
  )
  const sideTabs: { id: Side; icon: React.ReactNode; label: string }[] = [
    { id: 'files', icon: <FolderTree size={16} />, label: 'Files' },
    { id: 'git', icon: <GitBranch size={16} />, label: 'Git' },
    { id: 'notes', icon: <NotebookText size={16} />, label: 'Notes' },
    { id: 'auto', icon: autoBusy ? <Loader2 size={16} className="spin" /> : <Zap size={16} />, label: 'Auto' },
  ]
  const shownSide: Side = phone ? (view === 'tabs' ? side : view) : side

  return (
    <div className={overlayClass} style={{ display: hidden ? 'none' : undefined }} role="dialog" aria-label="Workspace">
      {docked && <DockResizer place={place} />}
      <div className="ws-top">
        <select className="ws-project" value={current ?? ''} onChange={(e) => (e.target.value === '__new' ? setNewOpen(true) : setCurrent(e.target.value))} aria-label="Project">
          {!projects?.length && <option value="">No projects yet</option>}
          {projects?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          <option value="__new">New project…</option>
        </select>
        {project && <span className="ws-dir" title={project.dir}>{project.dir.replace(info?.home ?? '\0', '~')}</span>}
        <span className="ws-grow" />
        {!phone && runChips}
        {project && (
          <div className="ws-menu-wrap">
            <button className="icon" onClick={() => setMenu(menu === 'project' ? null : 'project')} aria-label="Project menu" title="Project">
              <MoreHorizontal size={18} />
            </button>
            {menu === 'project' && (
              <div className="ws-menu" onClick={() => setMenu(null)}>
                <button onClick={() => void wapi<{ messages: string[] }>('POST', `/api/projects/${project.id}/claude`).then((r) => setNotice(r.messages), (e: Error) => setNotice([`❌ ${e.message}`]))}>
                  <Bot size={15} /> Connect Claude to its notes again
                </button>
                <button onClick={() => setNewOpen(true)}>
                  <Plus size={15} /> New project…
                </button>
                <button onClick={() => (setShowSetup(true), void loadCheck())}>
                  <ListChecks size={15} /> Setup checklist
                </button>
                <button
                  onClick={() => {
                    if (!confirm(`Forget the project “${project.name}”? Its files and notes stay; Claude’s key for it is switched off.`)) return
                    void wapi('DELETE', `/api/projects/${project.id}`).then(load)
                  }}
                >
                  <X size={15} /> Forget this project
                </button>
              </div>
            )}
          </div>
        )}
        <button className="icon" onClick={() => void lock()} aria-label="Lock" title="Lock (asks for the password again)">
          <Lock size={17} />
        </button>
        {topEnd}
      </div>
      {notice && (
        <div className="ws-notice">
          {notice.map((m) => (
            <p key={m}>{m}</p>
          ))}
          <button className="icon" onClick={() => setNotice(null)} aria-label="Close">
            <X size={15} />
          </button>
        </div>
      )}
      {phone && runBars}
      {error && <p className="ws-empty">❌ {error}</p>}
      {showSetup && (
        <div className="ws-scroll ws-setup-over">
          <Setup check={check} onRecheck={() => void loadCheck()} onOpenGuide={openGuide} />
          <div className="row ws-setup-done">
            <button onClick={() => setShowSetup(false)}>Done</button>
          </div>
        </div>
      )}
      {newOpen && info && (
        <NewProject
          info={info}
          folders={ws.folders.filter((f) => !f.trashedAt)}
          onCancel={projects?.length ? () => setNewOpen(false) : onClose}
          onMade={(p, messages) => {
            setNewOpen(false)
            setNotice(messages)
            setCurrent(p.id)
            void load()
          }}
        />
      )}
      {!newOpen && !showSetup && project && (
        <div className="ws-body">
          {(!phone || view !== 'tabs') && (
            <aside className="ws-side">
              {!phone && (
                <div className="ws-side-tabs">
                  {sideTabs.map((t) => (
                    <button key={t.id} className={side === t.id ? 'on' : undefined} title={t.label} aria-label={t.label} onClick={() => (setSide(t.id), t.id === 'git' && setGitKey((k) => k + 1))}>
                      {t.icon}
                      <span className="ws-side-label">{t.label}</span>
                    </button>
                  ))}
                </div>
              )}
              {sideBody(shownSide)}
              {!phone && (sidePlace === 'top' || sidePlace === 'bottom') && <SideResizer at={sidePlace} />}
            </aside>
          )}
          <main className="ws-main" style={{ display: phone && view !== 'tabs' ? 'none' : undefined }}>
            <div className="ws-tabs">
              {/* only the tabs scroll: a scrolling box would clip the + menu that drops below it */}
              <div className="ws-tab-list">
              {tabs.map((t) => (
                <div
                  key={t.id}
                  className={`ws-tab${t.id === active ? ' on' : ''}${split && panes.includes(t.id) ? ' shown' : ''}`}
                  draggable={!phone}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(TAB_MIME, t.id)
                    e.dataTransfer.effectAllowed = 'move'
                    // next tick: changing the page during dragstart can cancel the drag
                    setTimeout(() => setDragTab(t.id))
                  }}
                  onDragEnd={() => (setDragTab(null), setDropAt(null))}
                >
                  <button onClick={() => activate(t.id)} title={`${'path' in t ? t.path : `Terminal ${t.label}`}${phone ? '' : ' · drag it into the tabs’ area to see it beside another'}`}>
                    {t.kind === 'term' ? <SquareTerminal size={13} /> : t.kind === 'diff' ? <FileDiff size={13} /> : <FileCode size={13} />}
                    {t.kind === 'term' ? t.label : base(t.path)}
                    {t.kind === 'code' && t.dirty ? ' •' : ''}
                  </button>
                  <button className="ws-tab-x" onClick={() => closeTab(t.id)} aria-label="Close the tab">
                    <X size={12} />
                  </button>
                </div>
              ))}
              </div>
              <div className="ws-menu-wrap">
                <button className="ws-tab-plus" onClick={() => (setMenu(menu === 'plus' ? null : 'plus'), void loadSessions())} aria-label="New terminal" title="New terminal">
                  <Plus size={15} />
                </button>
                {menu === 'plus' && (
                  <div className="ws-menu" onClick={() => setMenu(null)}>
                    <button onClick={() => openTerm()}>
                      <SquareTerminal size={15} /> New terminal
                    </button>
                    <button onClick={() => void startClaude()}>
                      <Bot size={15} /> New terminal with Claude
                    </button>
                    {info?.engines.map((e) => (
                      <button key={e.id} onClick={() => void startClaude('', e)} title={`Claude Code, running on ${e.model} (your own AI) instead of Anthropic’s`}>
                        <Bot size={15} /> Claude Code on {e.name} <small>({e.model})</small>
                      </button>
                    ))}
                    {sessions
                      .filter((s) => !tabs.some((t) => t.kind === 'term' && t.session === s.label))
                      .map((s) => (
                        <button key={s.name} onClick={() => openTab({ id: uid(), kind: 'term', session: s.label, label: s.label })}>
                          <SquareTerminal size={15} /> Back to “{s.label}” <small>(running since {new Date(s.created).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})</small>
                        </button>
                      ))}
                    {!info?.tmux && <p className="ws-menu-note">Install tmux on the server (sudo apt install tmux) so terminals keep running when you close them.</p>}
                  </div>
                )}
              </div>
            </div>
            <div className={`ws-tab-body${split ? ' split' : ''}`} ref={bodyRef} style={split ? grid.style : undefined}>
              {!tabs.length && (
                <div className="ws-empty ws-start">
                  <p>Open a file from the side, or start a terminal.</p>
                  <div className="row">
                    <button onClick={() => void startClaude()}>
                      <Bot size={15} /> Terminal with Claude
                    </button>
                    <button onClick={() => openTerm()}>
                      <SquareTerminal size={15} /> Terminal
                    </button>
                  </div>
                </div>
              )}
              {tabs.map((t) => (
                <div
                  key={t.id}
                  className={`ws-pane${split && t.id === active ? ' on' : ''}`}
                  data-pane={t.id}
                  style={{ display: shown(t.id) ? undefined : 'none', ...(split ? grid.place(panes.indexOf(t.id)) : null) }}
                  onPointerDownCapture={() => split && t.id !== active && current && setActiveBy((m) => ({ ...m, [current]: t.id }))}
                >
                {split && shown(t.id) && (
                  <button className="ws-pane-x" onClick={() => unsplit(t.id)} aria-label="Take it out of the split view" title="Take it out of the split view (the tab stays open)">
                    <X size={12} />
                  </button>
                )}
                {t.kind === 'term' ? (
                  <TermSession
                    getTicket={ticketFor(t.session)}
                    visible={shown(t.id)}
                    focus={t.id === active}
                    touch={touch}
                    handle={(h) => handles.current.set(t.id, h)}
                    onEnded={() => (endedTabs.current.add(t.id), setGitKey((k) => k + 1))}
                  />
                ) : t.kind === 'code' ? (
                  <Suspense fallback={<p className="ws-empty">Opening…</p>}>
                    <CodeTab
                      project={project.id}
                      path={t.path}
                      visible={shown(t.id)}
                      onDirty={(d) => setTabs((list) => list.map((x) => (x.id === t.id ? { ...x, dirty: d } : x)))}
                      onSendToClaude={toClaude}
                    />
                  </Suspense>
                ) : (
                  <DiffTab project={project.id} path={t.path} visible={shown(t.id)} />
                )}
                </div>
              ))}
              {dragTab && (
                <div
                  className="ws-drop"
                  onDragOver={(e) => {
                    if (!e.dataTransfer.types.includes(TAB_MIME)) return
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                    setDropAt(dropTarget(e.clientX, e.clientY))
                  }}
                  onDragLeave={(e) => e.currentTarget === e.target && setDropAt(null)}
                  onDrop={(e) => {
                    e.preventDefault()
                    const id = e.dataTransfer.getData(TAB_MIME) || dragTab
                    const at = dropTarget(e.clientX, e.clientY)
                    setDragTab(null)
                    setDropAt(null)
                    if (id && at) dropTab(id, at.target, at.after)
                    else if (id) activate(id)
                  }}
                >
                  {dropAt && <div className="ws-drop-half" style={dropAt.box} />}
                </div>
              )}
            </div>
          </main>
        </div>
      )}
      {phone && project && !newOpen && !showSetup && (
        <nav className="ws-nav">
          {sideTabs.map((t) => (
            <button key={t.id} className={view === t.id ? 'on' : undefined} onClick={() => (setView(t.id), setSide(t.id), t.id === 'git' && setGitKey((k) => k + 1))}>
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
          <button className={view === 'tabs' ? 'on' : undefined} onClick={() => setView('tabs')}>
            <SquareTerminal size={16} />
            <span>Tabs{tabs.length ? ` (${tabs.length})` : ''}</span>
          </button>
        </nav>
      )}
    </div>
  )
}

/** The terminal's password, for the workspace (it works through the terminal on the server). */
function Unlock({ className, docked, place, topEnd, extras }: { className: string; docked: boolean; place: WsPlace; topEnd: React.ReactNode; extras?: React.ReactNode }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // remembered by default only where Face ID guards it; in a browser, by choice
  const [remember, setRemember] = useState(false)
  const [bio, setBio] = useState<string | null>(null)
  const faceId = rememberedWithFaceId()
  useEffect(() => {
    void biometricName().then((b) => (setBio(b), b && setRemember(true)))
    // remembered behind Face ID: ask straight away
    if (faceId) void unlockWithFaceId()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div className={className} role="dialog" aria-label="Workspace">
      {docked && <DockResizer place={place} />}
      <div className="ws-top">
        <span className="ws-title">Workspace</span>
        <span className="ws-grow" />
        {topEnd}
      </div>
      <form
        className="terminal-login"
        onSubmit={(e) => {
          e.preventDefault()
          setBusy(true)
          unlock(password, remember)
            .catch((err: Error) => setError(err.message))
            .finally(() => (setBusy(false), setPassword('')))
        }}
      >
        <p>Your projects’ code, terminals and notes in one place. It works through the terminal on your server, so it opens with the terminal’s password, and stays open while you use it.</p>
        <input type="password" autoFocus={!faceId} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" placeholder="The terminal’s password" />
        <label className="ws-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>
            Remember this device for 30 days{bio ? `, opening with ${bio}` : ''}
            <small>
              {' '}
              – only this device’s key can use it; Lock, a new terminal password or Settings › Sync › Terminal › Forget ends it.{' '}
              {!bio && 'Anyone who can use this device’s browser could open the workspace: leave it off on a shared computer.'}
            </small>
          </span>
        </label>
        {error && <p className="status">❌ {error}</p>}
        <div className="row">
          <button className="primary" type="submit" disabled={!password || busy}>
            {busy ? 'Opening…' : 'Open'}
          </button>
          {faceId && bio && (
            <button type="button" onClick={() => void unlockWithFaceId()}>
              Use {bio}
            </button>
          )}
        </div>
        {extras}
      </form>
    </div>
  )
}

function NewProject({
  info,
  folders,
  onCancel,
  onMade,
}: {
  info: { home: string; dirs: string[] }
  folders: { id: string; name: string; parentId: string | null }[]
  onCancel: () => void
  onMade: (p: Project, messages: string[]) => void
}) {
  const [clone, setClone] = useState('')
  const [name, setName] = useState('')
  const [dir, setDir] = useState('')
  const [folderId, setFolderId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const guess = name || clone.replace(/\.git$/, '').split(/[/:]/).pop() || dir.split('/').pop() || ''
  const slug = guess.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return (
    <form
      className="ws-new"
      onSubmit={(e) => {
        e.preventDefault()
        setBusy(true)
        setError(null)
        wapi<{ project: Project; messages: string[] }>('POST', '/api/projects', { clone: clone.trim() || undefined, name: name.trim() || undefined, dir: dir.trim() || undefined, folderId: folderId || null })
          .then((r) => onMade(r.project, r.messages), (err: Error) => setError(err.message))
          .finally(() => setBusy(false))
      }}
    >
      <h3>New project</h3>
      <p className="hint">Code in a folder on your server, paired with a folder of notes. Claude working in it gets your notes for it, remembers what it learned, and can work on its to-dos.</p>
      <label>
        Clone from GitHub (optional)
        <input value={clone} onChange={(e) => setClone(e.target.value)} placeholder="owner/repository, or a git address" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      </label>
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={guess || 'My project'} />
      </label>
      <label>
        Folder on the server
        <input value={dir} onChange={(e) => setDir(e.target.value)} placeholder={`~/projects/${slug || 'name'}`} list="ws-dirs" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        <datalist id="ws-dirs">
          {info.dirs.map((d) => (
            <option key={d} value={d.replace(info.home, '~')} />
          ))}
        </datalist>
      </label>
      <label>
        Its notes
        <select value={folderId} onChange={(e) => setFolderId(e.target.value)}>
          <option value="">A new folder, named after it</option>
          {folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name || 'Untitled folder'}
            </option>
          ))}
        </select>
      </label>
      {error && <p className="status">❌ {error}</p>}
      <div className="row">
        <button className="primary" type="submit" disabled={busy || !(clone.trim() || name.trim() || dir.trim())}>
          {busy ? (clone ? 'Cloning…' : 'Making it…') : 'Make the project'}
        </button>
        <button type="button" className="text" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/**
 * Beside the notes: its width (at the left or right) or height (along the
 * bottom), dragged at its edge toward the notes (double-click: half the screen
 * again), kept on this device. The notes keep at least 420px wide / 200px high.
 */
const DOCK_KEY = 'reconnotes.workspaceDockWidth'
const DOCK_H_KEY = 'reconnotes.workspaceDockHeight'
function setVar(name: string, v: number | null) {
  if (v == null) document.documentElement.style.removeProperty(name)
  else document.documentElement.style.setProperty(name, `${v}px`)
}
/** a bar that resizes by dragging: `size(ev)` gives the new size for the pointer, or null to leave it */
function barDrag(name: string, key: string, size: (ev: PointerEvent) => number) {
  return (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    let v: number | null = null
    const vertical = handle.getAttribute('aria-orientation') === 'vertical'
    document.body.classList.add(vertical ? 'col-resizing' : 'row-resizing')
    const move = (ev: PointerEvent) => {
      v = Math.round(size(ev))
      setVar(name, v)
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      document.body.classList.remove('col-resizing', 'row-resizing')
      if (v != null) safeLocalSet(key, { v })
      // terminals fit themselves to the new size
      window.dispatchEvent(new Event('resize'))
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }
}
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
function DockResizer({ place }: { place: WsPlace }) {
  const bottom = place === 'bottom'
  useEffect(() => {
    const w = safeLocalGet<{ v: number | null }>(DOCK_KEY, { v: null }).v
    setVar('--ws-dock-w', typeof w === 'number' ? Math.min(w, window.innerWidth - 420) : null)
    const h = safeLocalGet<{ v: number | null }>(DOCK_H_KEY, { v: null }).v
    setVar('--ws-dock-h', typeof h === 'number' ? Math.min(h, window.innerHeight - 200) : null)
  }, [])
  const start = barDrag(bottom ? '--ws-dock-h' : '--ws-dock-w', bottom ? DOCK_H_KEY : DOCK_KEY, (ev) =>
    bottom
      ? clamp(window.innerHeight - ev.clientY, 200, window.innerHeight - 200)
      : clamp(place === 'left' ? ev.clientX : window.innerWidth - ev.clientX, 360, window.innerWidth - 420),
  )
  return (
    <div
      className="ws-dock-resizer"
      role="separator"
      aria-orientation={bottom ? 'horizontal' : 'vertical'}
      aria-label="Drag to resize the workspace"
      onPointerDown={start}
      onDoubleClick={() => {
        setVar(bottom ? '--ws-dock-h' : '--ws-dock-w', null)
        safeLocalSet(bottom ? DOCK_H_KEY : DOCK_KEY, { v: null })
        window.dispatchEvent(new Event('resize'))
      }}
    />
  )
}

/** the side panel above or below the tabs: its height, dragged at its edge toward them (double-click: the usual) */
const SIDE_H_KEY = 'reconnotes.workspaceSideHeight'
function SideResizer({ at }: { at: 'top' | 'bottom' }) {
  useEffect(() => {
    const h = safeLocalGet<{ v: number | null }>(SIDE_H_KEY, { v: null }).v
    setVar('--ws-side-h', typeof h === 'number' ? h : null)
  }, [])
  const start = barDrag('--ws-side-h', SIDE_H_KEY, (ev) => {
    const body = document.querySelector('.ws-overlay .ws-body')?.getBoundingClientRect()
    if (!body) return 240
    return clamp(at === 'top' ? ev.clientY - body.top : body.bottom - ev.clientY, 120, body.height - 140)
  })
  return (
    <div
      className={`ws-side-resizer at-${at}`}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Drag to share the height between Files, Git… and the tabs"
      onPointerDown={start}
      onDoubleClick={() => (setVar('--ws-side-h', null), safeLocalSet(SIDE_H_KEY, { v: null }), window.dispatchEvent(new Event('resize')))}
    />
  )
}

/** "45 s", "3 min 05 s": how long since */
function agoText(t: number): string {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}
