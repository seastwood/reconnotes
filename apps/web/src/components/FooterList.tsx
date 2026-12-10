import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { safeLocalGet, safeLocalSet } from '../lib/store'

/** How many show before "Show N more". */
const FIRST = 5

/**
 * A list under the note (Linked from, Related notes): its heading folds it
 * away – remembered for every note – and a long one shows its first few, with
 * "Show N more".
 */
export function FooterList({ id, title, className = '', children }: { id: string; title: string; className?: string; children: ReactNode[] }) {
  const key = `footer-closed:${id}`
  const [closed, setClosed] = useState(() => safeLocalGet<boolean>(key, false))
  const [all, setAll] = useState(false)
  const toggle = () => {
    setClosed(!closed)
    safeLocalSet(key, !closed)
  }
  const shown = all ? children : children.slice(0, FIRST)
  const more = children.length - shown.length
  return (
    <aside className={`linked-from ${className}${closed ? ' closed' : ''}`}>
      <h4>
        <button type="button" className="footer-list-toggle" onClick={toggle} aria-expanded={!closed}>
          {closed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <span>{title}</span>
          <small>{children.length}</small>
        </button>
      </h4>
      {!closed && shown}
      {!closed && more > 0 && (
        <button type="button" className="footer-list-more" onClick={() => setAll(true)}>
          Show {more} more
        </button>
      )}
      {!closed && all && children.length > FIRST && (
        <button type="button" className="footer-list-more" onClick={() => setAll(false)}>
          Show fewer
        </button>
      )}
    </aside>
  )
}
