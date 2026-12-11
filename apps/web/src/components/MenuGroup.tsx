import type { ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'

/**
 * A submenu inside a Popover menu: one row that opens its items in place, just
 * under it and indented (rather than a menu flying out to the side, which has no
 * room on a phone). Tapping the row doesn't close the menu (data-keep-open).
 */
export function MenuGroup({
  icon,
  label,
  open,
  onToggle,
  children,
}: {
  icon: ReactNode
  label: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  return (
    <>
      <button data-keep-open className={open ? 'menu-group open' : 'menu-group'} aria-expanded={open} aria-haspopup="menu" onClick={onToggle}>
        {icon} <span>{label}</span>
        <ChevronRight size={16} className="menu-group-chevron" aria-hidden />
      </button>
      {open && (
        <div className="menu-group-items" role="group" aria-label={label}>
          {children}
        </div>
      )}
    </>
  )
}
