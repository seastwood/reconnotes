import { useEffect, useState } from 'react'
import { Trash2, Zap } from 'lucide-react'
import { api } from '../lib/api'
import { openWorkspace } from '../lib/terminal'
import { ago, PERMISSIONS, when, type AutomationList } from './workspace/AutomationsPanel'

/** Settings › Sync › Terminal: every automation (Claude run by itself), to switch off or delete at a glance. Made and edited in the workspace. */
export function AutomationsSection() {
  const [data, setData] = useState<AutomationList | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const load = () => api<AutomationList>('GET', '/api/automations').then(setData, () => setData(null))
  useEffect(() => {
    void load()
  }, [])
  if (!data) return null
  const name = (id: string) => data.projects.find((p) => p.id === id)?.name ?? 'a project that’s gone'
  return (
    <div className="automations-settings">
      <h4>
        <Zap size={14} /> Automations
      </h4>
      {!data.automations.length ? (
        <p className="hint">
          None yet. Claude can work on a project by itself on the server – when you mark a to-do Ready for AI, or on a timer: <em>Workspace › Auto</em>.
        </p>
      ) : (
        <ul>
          {data.automations.map((a) => (
            <li key={a.id}>
              <label className="switch" title={a.enabled ? 'On: switch off' : 'Off'}>
                <input
                  type="checkbox"
                  checked={a.enabled}
                  onChange={(e) =>
                    api('PATCH', `/api/automations/${a.id}`, { enabled: e.target.checked }).then(load, () =>
                      setMsg('To switch one on, open the workspace (it asks for the terminal’s password): Workspace › Auto.'),
                    )
                  }
                />
                <span />
              </label>
              <div>
                <strong>{a.name}</strong> <span className="muted">– {name(a.projectId)}</span>
                <div className="muted">
                  {when(a)} · {PERMISSIONS[a.permission].label}
                  {a.running ? ' · running now' : a.lastRun ? ` · last ran ${ago(a.lastRun)}` : ''}
                </div>
              </div>
              <button className="icon" aria-label="Delete" onClick={() => confirm(`Delete “${a.name}”?`) && void api('DELETE', `/api/automations/${a.id}`).then(load)}>
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {msg && <p className="status">{msg}</p>}
      {data.automations.length > 0 && (
        <button className="text" onClick={openWorkspace}>
          Edit them in the workspace
        </button>
      )}
    </div>
  )
}
