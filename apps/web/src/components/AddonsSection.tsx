import { useEffect, useState } from 'react'
import { Box, RotateCcw, RotateCw, Sparkles } from 'lucide-react'
import { api } from '../lib/api'
import { unlockState, wapi } from '../lib/workspaceApi'

/**
 * Settings › Sync › Add-ons: programs the server uses beside Reconnotes, kept
 * up to date. Sculta (3D models): its version and the newest, Update (the new
 * one is tried before it's used, and the one before kept), Roll back, and
 * automatic updates (once a day, tried the same way). Claude Code for the
 * terminal's user: its version, and updating it.
 */

interface ScultaStatus {
  custom: boolean
  installed: string | null
  previous: string | null
  latest: string | null
  checkedAt: number | null
  auto: boolean
  busy: boolean
  lastError: string | null
}
interface Addons {
  sculta: ScultaStatus
  claude: { installed: string | null } | null
}

export function AddonsSection() {
  const [s, setS] = useState<Addons | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const load = (refresh = false) => api<Addons>('GET', `/api/addons${refresh ? '?refresh' : ''}`).then(setS, () => setS(null))
  useEffect(() => {
    void load()
  }, [])
  if (!s) return null
  const act = (what: string, p: Promise<unknown>, done: string) => {
    setBusy(what)
    setMsg(null)
    p.then(
      () => (setMsg(done), void load()),
      (e: Error) => setMsg(`❌ ${e.message}`),
    ).finally(() => setBusy(null))
  }
  const sc = s.sculta
  const behind = sc.installed && sc.latest && sc.installed !== sc.latest
  return (
    <section>
      <h3>Add-ons</h3>
      <p className="hint">Programs your server uses beside Reconnotes. Updates are tried before they’re used, and the version before is kept, so an update can’t leave something broken.</p>
      <div className="addon">
        <div className="addon-head">
          <Box size={16} /> <strong>Sculta</strong> <span className="muted">– builds 3D models</span>
        </div>
        {sc.custom ? (
          <p className="hint">Your own command (RECON_SCULTA): keep it up to date yourself.</p>
        ) : (
          <>
            <p className="hint">
              {sc.installed ? `Version ${sc.installed}` : 'Not installed yet: it installs itself the first time you make a 3D model.'}
              {sc.latest && (behind ? ` · ${sc.latest} is out` : sc.installed ? ' · up to date' : ` · newest ${sc.latest}`)}
            </p>
            <div className="row">
              <button className={behind ? 'primary' : undefined} disabled={busy !== null || sc.busy} onClick={() => act('update', api('POST', '/api/addons/sculta', { action: 'update' }), 'Sculta is up to date.')}>
                <RotateCw size={14} /> {busy === 'update' || sc.busy ? 'Updating…' : sc.installed ? (behind ? `Update to ${sc.latest}` : 'Reinstall the newest') : 'Install now'}
              </button>
              {sc.previous && (
                <button disabled={busy !== null} onClick={() => act('rollback', api('POST', '/api/addons/sculta', { action: 'rollback' }), `Back to ${sc.previous}.`)}>
                  <RotateCcw size={14} /> Back to {sc.previous}
                </button>
              )}
              <button className="text" disabled={busy !== null} onClick={() => void load(true)}>
                Check for updates
              </button>
            </div>
            <label className="check-row">
              <input type="checkbox" checked={sc.auto} onChange={(e) => act('auto', api('POST', '/api/addons/sculta', { action: 'auto', auto: e.target.checked }), e.target.checked ? 'Sculta updates itself once a day (tried first).' : 'Automatic updates are off.')} />
              Update automatically (once a day; each new version is tried first)
            </label>
            {sc.lastError && <p className="status warn-text">Last try: {sc.lastError}</p>}
          </>
        )}
      </div>
      {s.claude && (
        <div className="addon">
          <div className="addon-head">
            <Sparkles size={16} /> <strong>Claude Code</strong> <span className="muted">– for the terminal and workspace</span>
          </div>
          <p className="hint">{s.claude.installed ? `${s.claude.installed}. It also updates itself as it runs.` : 'Not installed for the terminal’s user: in a terminal, curl -fsSL https://claude.ai/install.sh | bash'}</p>
          {s.claude.installed && (
            <div className="row">
              <button
                disabled={busy !== null}
                onClick={() =>
                  unlockState.get().token
                    ? act('claude', wapi('POST', '/api/addons/claude'), 'Claude Code is up to date.')
                    : setMsg('It runs as the terminal’s user: open the workspace once (its password), then update here.')
                }
              >
                <RotateCw size={14} /> {busy === 'claude' ? 'Updating…' : 'Update now'}
              </button>
            </div>
          )}
        </div>
      )}
      {msg && <p className="status">{msg}</p>}
    </section>
  )
}
