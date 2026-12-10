import { useEffect, useState } from 'react'
import { Copy, RefreshCw } from 'lucide-react'
import { api } from '../lib/api'

interface UpdateStatus {
  commit: string | null
  date: string | null
  branch: string | null
  latest: string | null
  behind: number | null
  checkedAt: number | null
  error: string | null
  command: string
}

/** Which version the server runs, whether it's behind, and the one command that updates it. */
export function ServerVersionSection() {
  const [s, setS] = useState<UpdateStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const load = async (refresh = false) => {
    setBusy(true)
    setFailed(null)
    try {
      setS(await api<UpdateStatus>('GET', `/api/server/update${refresh ? '?refresh=1' : ''}`))
    } catch (e) {
      setFailed((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => void load(), [])

  const copy = async () => {
    if (!s) return
    await navigator.clipboard.writeText(s.command).catch(() => {})
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }

  const runs = s?.commit ? `${s.commit.slice(0, 7)}${s.date ? `, from ${new Date(s.date).toLocaleDateString()}` : ''}${s.branch && s.branch !== 'main' ? ` (branch ${s.branch})` : ''}` : null

  return (
    <section>
      <h3>Server version</h3>
      {failed && (
        <p className="status">
          {/not found|404/i.test(failed) ? (
            <>
              This server is too old to say which version it runs. Update it once on the server with <code>cd /opt/reconnotes && sudo git pull && sudo bash scripts/update.sh</code>; after that it’s{' '}
              <code>sudo reconnotes-update</code>.
            </>
          ) : (
            `❌ ${failed}`
          )}
        </p>
      )}
      {s && (
        <>
          <p className="hint">
            {runs ? `The server runs ${runs}. ` : ''}
            {s.behind === 0 && 'That’s the newest version.'}
            {s.behind !== null && s.behind > 0 && (
              <strong>
                {s.behind} update{s.behind === 1 ? '' : 's'} behind – the server doesn’t have the newest features yet.
              </strong>
            )}
            {s.behind === null && s.error}
          </p>
          {(s.behind === null || s.behind > 0) && s.commit && (
            <>
              <p className="hint">On the server, run:</p>
              <div className="row">
                <code className="server-update-command">{s.command}</code>
                <button onClick={copy} title="Copy the command">
                  <Copy size={14} /> {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <p className="hint">It gets the newest code, builds it, restarts the server and checks it came back. Your notes aren’t touched. If the server says it doesn’t know that command, run <code>sudo bash /opt/reconnotes/scripts/update.sh</code> once.</p>
            </>
          )}
        </>
      )}
      <div className="row">
        <button onClick={() => load(true)} disabled={busy}>
          <RefreshCw size={14} /> {busy ? 'Checking…' : 'Check for updates'}
        </button>
      </div>
    </section>
  )
}
