import { useEffect, useState } from 'react'
import { ArrowDownToLine, ExternalLink, GitBranch, GitPullRequest, RotateCw } from 'lucide-react'
import { q, wapi, type GitStatus } from '../../lib/workspaceApi'

/** What git says about the project: its branch, what changed (each opens as a diff), and links to its page and pull request. */
export function GitPanel({ project, onDiff, refreshKey }: { project: string; onDiff: (path: string) => void; refreshKey: number }) {
  const [s, setS] = useState<GitStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  /** Get what's new from the remote (fast-forward only: never a merge). */
  const pull = async () => {
    setBusy(true)
    setSaid(null)
    try {
      setSaid((await wapi<{ said: string }>('POST', `/api/projects/${project}/pull`)).said)
    } catch (e) {
      setSaid(`❌ ${(e as Error).message}`)
    }
    setBusy(false)
    void load()
  }
  const load = async () => {
    setBusy(true)
    try {
      setS(await wapi<GitStatus>('GET', `/api/projects/${project}/git`))
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    setS(null)
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, refreshKey])

  const word = (x: string, y: string) => (x === '?' ? 'new' : x === 'R' ? 'renamed' : x === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : x === 'U' || y === 'U' ? 'conflict' : 'changed')

  return (
    <div className="ws-git">
      <div className="ws-side-head">
        <span className="ws-side-title">
          <GitBranch size={14} /> {s?.git ? (s.branch ?? 'detached') : 'Git'}
          {s?.git && (s.ahead || s.behind) ? (
            <small>
              {' '}
              {s.ahead ? `↑${s.ahead}` : ''} {s.behind ? `↓${s.behind}` : ''}
            </small>
          ) : null}
        </span>
        {s?.git && s.upstream && (
          <button className="icon" onClick={() => void pull()} disabled={busy} title="Get the latest (git pull: only when it needs no merge)" aria-label="Get the latest">
            <ArrowDownToLine size={14} />
          </button>
        )}
        <button className="icon" onClick={() => void load()} disabled={busy} title="Look again">
          <RotateCw size={14} />
        </button>
      </div>
      <div className="ws-side-body">
        {error && <p className="ws-tree-note">❌ {error}</p>}
        {said && <p className="ws-tree-note">{said}</p>}
        {s && !s.git && <p className="ws-tree-note">This folder isn’t a git repository. Run git init in a terminal tab, or clone one as a new project.</p>}
        {s?.git && (
          <>
            {(s.web || s.pr) && (
              <div className="ws-git-links">
                {s.pr && (
                  <a href={s.pr.url} target="_blank" rel="noreferrer">
                    <GitPullRequest size={14} /> #{s.pr.number} {s.pr.title} <small>({s.pr.state.toLowerCase()})</small>
                  </a>
                )}
                {s.web && (
                  <a href={s.branch ? `${s.web}/tree/${encodeURIComponent(s.branch)}` : s.web} target="_blank" rel="noreferrer">
                    <ExternalLink size={14} /> {s.web.replace(/^https:\/\//, '')}
                  </a>
                )}
                {s.web && !s.pr && s.branch && s.upstream && /github\.com/.test(s.web) && (
                  <a href={`${s.web}/compare/${encodeURIComponent(s.branch)}?expand=1`} target="_blank" rel="noreferrer">
                    <GitPullRequest size={14} /> Open a pull request
                  </a>
                )}
              </div>
            )}
            {s.files.length ? (
              <ul className="ws-tree">
                {s.files.map((f) => (
                  <li key={f.path}>
                    <div className="ws-tree-row">
                      <button className="ws-tree-name" onClick={() => onDiff(f.path)} title={f.from ? `${f.from} → ${f.path}` : f.path}>
                        <span className={`ws-git-mark ws-git-${word(f.x, f.y)}`}>{word(f.x, f.y)}</span>
                        <span>{f.path}</span>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="ws-tree-note">Nothing changed since the last commit.</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** A file's changes since the last commit, coloured. */
export function DiffTab({ project, path, visible }: { project: string; path: string; visible: boolean }) {
  const [diff, setDiff] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    wapi<{ diff: string }>('GET', `/api/projects/${project}/diff?path=${q(path)}`).then(
      (r) => setDiff(r.diff),
      (e: Error) => setError(e.message),
    )
  }, [project, path])
  return (
    <div className="ws-diff" style={{ display: visible ? undefined : 'none' }}>
      <div className="ws-code-bar">
        <span className="ws-code-path">Changes in {path}</span>
      </div>
      {error && <p className="ws-empty">❌ {error}</p>}
      {diff !== null && !diff.trim() && <p className="ws-empty">No changes.</p>}
      <pre>
        {diff?.split('\n').map((l, i) => (
          <div key={i} className={l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : undefined}>
            {l || ' '}
          </div>
        ))}
      </pre>
    </div>
  )
}
