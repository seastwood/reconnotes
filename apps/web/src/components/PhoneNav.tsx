import { useEffect, useRef, type ReactNode } from 'react'
import { FolderCode, ListChecks, MessagesSquare, NotebookText, Search } from 'lucide-react'
import { Store, useStore } from '../lib/store'
import { useKeyboardOpen } from '../lib/keyboard'
import { useUnreadChats } from '../lib/chatList'
import { useRunningAutomations } from '../lib/jobs'

export type PhoneTab = 'notes' | 'tasks' | 'search' | 'chats' | 'workspace'

/**
 * Phones: the app's places in a bar along the bottom (instead of pills floating over the note).
 * It floats a little above the edge, frosted, like the tab bars of iOS apps. Scrolling down shrinks
 * it to one round button with the place you're in (scrolling back up brings it back); a swipe down
 * on it shrinks it until you tap it again. It steps aside for the keyboard and for drawing.
 */
export const phoneNav = new Store<{ min: false | 'scroll' | 'swipe' }>({ min: false })
const shrink = (how: 'scroll' | 'swipe') => phoneNav.set({ min: how })
const grow = () => phoneNav.set({ min: false })

interface Tab {
  id: PhoneTab
  label: string
  icon: ReactNode
  badge?: ReactNode
  go: () => void
}

export function PhoneNav({
  active,
  where,
  tasks,
  chats,
  workspace,
  onTab,
}: {
  active: PhoneTab
  /** the screen showing (folders, a list, a note…): a new one shows the whole bar again */
  where: string
  /** which places there are (Tasks, Chats and the workspace need the server) */
  tasks: boolean
  chats: boolean
  workspace: boolean
  onTab: (t: PhoneTab) => void
}) {
  const min = useStore(phoneNav, (s) => s.min)
  const keyboardOpen = useKeyboardOpen()
  const unread = useUnreadChats()
  const running = useRunningAutomations().length > 0
  useShrinkOnScroll()
  // another screen: the bar comes back (unless it was swiped away)
  useEffect(() => {
    if (phoneNav.get().min === 'scroll') grow()
  }, [where])

  const tabs: Tab[] = [
    { id: 'notes', label: 'Notes', icon: <NotebookText size={22} strokeWidth={1.9} />, go: () => onTab('notes') },
    ...(tasks ? [{ id: 'tasks' as const, label: 'Tasks', icon: <ListChecks size={22} strokeWidth={1.9} />, go: () => onTab('tasks') }] : []),
    { id: 'search', label: 'Search', icon: <Search size={22} strokeWidth={1.9} />, go: () => onTab('search') },
    ...(chats
      ? [{ id: 'chats' as const, label: 'Chats', icon: <MessagesSquare size={22} strokeWidth={1.9} />, badge: unread ? <span className="phone-nav-badge">{unread > 9 ? '9+' : unread}</span> : null, go: () => onTab('chats') }]
      : []),
    ...(workspace
      ? [{ id: 'workspace' as const, label: 'Workspace', icon: <FolderCode size={22} strokeWidth={1.9} />, badge: running ? <span className="phone-nav-dot" title="An automation is running" /> : null, go: () => onTab('workspace') }]
      : []),
  ]
  const current = tabs.find((t) => t.id === active) ?? tabs[0]

  // a swipe down on the bar puts it away (until it's tapped)
  const swipe = useRef<{ x: number; y: number; id: number } | null>(null)
  const swiped = useRef(false)
  const onDown = (e: React.PointerEvent) => {
    swipe.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
    swiped.current = false
  }
  const onMove = (e: React.PointerEvent) => {
    const s = swipe.current
    if (!s || s.id !== e.pointerId) return
    const dy = e.clientY - s.y
    if (dy > 18 && dy > Math.abs(e.clientX - s.x) * 1.5) {
      swipe.current = null
      swiped.current = true
      shrink('swipe')
    }
  }
  const onUp = () => (swipe.current = null)

  return (
    <div className={`phone-nav${min ? ' min' : ''}${keyboardOpen ? ' away' : ''}`}>
      <nav
        className="phone-nav-bar"
        aria-label="Places"
        aria-hidden={min ? true : undefined}
        inert={min ? true : undefined}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        {tabs.map((t) => (
          <button
            key={t.id}
            className={`phone-nav-tab${t.id === current.id ? ' on' : ''}`}
            aria-current={t.id === current.id ? 'page' : undefined}
            onClick={() => {
              // the end of a swipe isn't a tap
              if (swiped.current) return
              t.go()
            }}
          >
            <span className="phone-nav-icon">
              {t.icon}
              {t.badge}
            </span>
            <span className="phone-nav-label">{t.label}</span>
          </button>
        ))}
      </nav>
      <button
        className="phone-nav-mini"
        aria-label={`${current.label} – show the bar`}
        title="Show the bar"
        aria-hidden={min ? undefined : true}
        inert={min ? undefined : true}
        onClick={grow}
      >
        <span className="phone-nav-icon">
          {current.icon}
          {tabs.some((t) => t.badge) && <span className="phone-nav-dot" />}
        </span>
      </button>
    </div>
  )
}

/**
 * Scrolling down a list or a note shrinks the bar; scrolling up (or back to the top) brings it back.
 * One listener for every scrolling box in the app (scroll events don't bubble, but they can be caught).
 */
function useShrinkOnScroll() {
  useEffect(() => {
    const last = new WeakMap<Element, number>()
    let run = 0
    const on = (e: Event) => {
      const el = e.target
      if (!(el instanceof Element) || !el.closest('.app') || el.closest('.dialog, .menu, .ws-overlay')) return
      const top = el.scrollTop
      const before = last.get(el)
      last.set(el, top)
      if (before === undefined) return
      const d = top - before
      // the same way as before: add it up; the other way: start again
      run = Math.sign(d) === Math.sign(run) ? run + d : d
      const state = phoneNav.get().min
      if (top <= 4) {
        if (state === 'scroll') grow()
        run = 0
      } else if (run > 28 && !state) shrink('scroll')
      else if (run < -36 && state === 'scroll') grow()
    }
    document.addEventListener('scroll', on, { capture: true, passive: true })
    return () => document.removeEventListener('scroll', on, { capture: true })
  }, [])
}
