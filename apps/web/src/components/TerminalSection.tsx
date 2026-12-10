import { useEffect, useState } from 'react'
import { FolderCode, SquareTerminal } from 'lucide-react'
import { api } from '../lib/api'
import { openTerminal, openWorkspace } from '../lib/terminal'

interface Status {
  enabled: boolean
  ready: boolean
  user: string | null
  secure: boolean
  lockedUntil: number | null
  log: { at: number; device: string; ip: string; ended: number | null; error: string | null }[]
}

const when = (t: number) => new Date(t).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
const minutes = (a: number, b: number) => Math.max(1, Math.round((b - a) / 60_000))

/** Settings › Sync › Terminal: whether the server has one, open it, and every session so far. */
export function TerminalSection() {
  const [s, setS] = useState<Status | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => {
    api<Status>('GET', '/api/terminal').then(setS, (e: Error) => setFailed(e.message))
  }, [])
  if (failed) return null // a server from before the terminal
  if (!s) return null
  return (
    <section>
      <h3>Terminal</h3>
      {!s.enabled ? (
        <p className="hint">
          A shell on your server, in the app – to run <code>claude</code>, update the server, or anything else. It’s off: switch it on on the server with{' '}
          <code>sudo reconnotes-server terminal-setup &lt;your user&gt;</code>, which asks for a password of its own, then restart the server.
        </p>
      ) : !s.ready ? (
        <p className="hint">
          It’s switched on but not set up: on the server run <code>sudo reconnotes-server terminal-setup &lt;your user&gt;</code>.
        </p>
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
