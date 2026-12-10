import { useEffect, useState } from 'react'
import { FolderCode, SquareTerminal } from 'lucide-react'
import { api } from '../lib/api'
import { hideWorkspace, openTerminal, openWorkspace, workspaceHidden } from '../lib/terminal'
import { useStore } from '../lib/store'
import { AutomationsSection } from './AutomationsSection'

interface Status {
  enabled: boolean
  ready: boolean
  user: string | null
  secure: boolean
  lockedUntil: number | null
  log: { at: number; device: string; ip: string; ended: number | null; error: string | null }[]
  remembered?: { id: string; device: string; at: number; used: number }[]
}

const when = (t: number) => new Date(t).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
const minutes = (a: number, b: number) => Math.max(1, Math.round((b - a) / 60_000))

/** Settings › Sync › Terminal: whether the server has one, open it, and every session so far. */
export function TerminalSection() {
  const [s, setS] = useState<Status | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const hidden = useStore(workspaceHidden, (w) => w.hidden)
  useEffect(() => {
    api<Status>('GET', '/api/terminal').then(setS, (e: Error) => setFailed(e.message))
  }, [])
  if (failed) return null // a server from before the terminal
  if (!s) return null
  return (
    <section>
      <h3>Terminal</h3>
      {!s.enabled || !s.ready ? (
        <>
          <p className="hint">
            A shell on your server, in the app, and the <strong>workspace</strong>: your projects’ code, terminals that keep running, git and notes in one place, with Claude connected to
            your notes. {s.enabled ? 'It’s switched on but not set up' : 'It’s off'}: on the server run <code>sudo reconnotes-server terminal-setup &lt;your user&gt;</code>. It asks
            for a password of its own and offers to do the rest.
          </p>
          <div className="row">
            <button onClick={openWorkspace}>
              <FolderCode size={15} /> Set it up step by step
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="hint">
            A shell on your server as <strong>{s.user}</strong>. It asks for its own password each time, and every session is listed below. Your devices are told when one opens.
          </p>
          {!s.secure && <p className="status warn-text">It opens only over HTTPS: change the server address above to https://.</p>}
          {s.lockedUntil && <p className="status warn-text">Locked after too many wrong passwords, until {new Date(s.lockedUntil).toLocaleTimeString()}.</p>}
          <div className="row">
            <button className="primary" onClick={openTerminal} disabled={!s.secure}>
              <SquareTerminal size={15} /> Open the terminal
            </button>
            <button onClick={openWorkspace} disabled={!s.secure} title="Your projects: their files, git, terminals that keep running, and their notes – with Claude connected to them">
              <FolderCode size={15} /> Open the workspace
            </button>
          </div>
        </>
      )}
      {s.ready && (s.remembered?.length ?? 0) > 0 && (
        <div className="terminal-remembered">
          <h4>Devices that open the workspace without the password</h4>
          <ul>
            {s.remembered!.map((r) => (
              <li key={r.id}>
                <span>
                  {r.device} <span className="muted">– since {when(r.at)}, last used {when(r.used)}</span>
                </span>
                <button className="text" onClick={() => void api('POST', '/api/terminal/forget', { id: r.id }).then(() => api<Status>('GET', '/api/terminal').then(setS))}>
                  Forget
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {s.ready && <AutomationsSection />}
      {hidden && (
        <p className="hint">
          Workspace is hidden from the sidebar.{' '}
          <button className="text" onClick={() => hideWorkspace(false)}>
            Show it again
          </button>
        </p>
      )}
      {s.log.length > 0 && (
        <details className="terminal-log">
          <summary>Sessions ({s.log.length})</summary>
          <ul>
            {s.log.map((e) => (
              <li key={e.at}>
                {when(e.at)} · {e.device} ({e.ip.replace(/^::ffff:/, '')}) ·{' '}
                {e.error === 'wrong password' ? <span className="warn-text">wrong password</span> : e.ended ? `${minutes(e.at, e.ended)} min${e.error ? ` – ${e.error}` : ''}` : 'open now'}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
