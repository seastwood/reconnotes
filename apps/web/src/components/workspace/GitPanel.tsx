import { useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, Check, Copy, ExternalLink, GitBranch, GitCommitHorizontal, GitPullRequest, KeyRound, Plus, RotateCw } from 'lucide-react'
import { q, wapi, type GitStatus, type GithubLogin } from '../../lib/workspaceApi'

/** Signs gh in to GitHub through the browser (a one-time code at github.com/login/device), then lets git push and pull with it. */
export const GITHUB_LOGIN = `gh auth login -h github.com -p https -w && gh auth setup-git && echo && echo '✅ GitHub is connected: git push and pull work now. You can close this tab.'`

const ago = (at: number) => {
  const m = Math.round((Date.now() - at) / 60_000)
  if (m < 1) return 'now'
  if (m < 60) return `${m}m`
  if (m < 48 * 60) return `${Math.round(m / 60)}h`
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

/**
 * What git says about the project: its branch (switch, or make one), what
 * changed (each opens as a diff), committing it, pushing, the latest commits
 * (the ones not pushed yet marked), signing in to GitHub, and links to its
 * page and pull request.
 */
export function GitPanel({ project, onDiff, onRunInTerminal, refreshKey }: { project: string; onDiff: (path: string) => void; onRunInTerminal: (label: string, command: string) => void; refreshKey: number }) {
  const [s, setS] = useState<GitStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [branching, setBranching] = useState(false)
  const [newBranch, setNewBranch] = useState('')
  /** the last push was refused for a private email: offer the no-reply fix */
  const [privateEmail, setPrivateEmail] = useState(false)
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
  /** A git action on the server; what it said is shown, then the panel looks again. */
  const act = async (path: string, body?: unknown, after?: () => void) => {
    setBusy(true)
    setSaid(null)
    setPrivateEmail(false)
    try {
      setSaid((await wapi<{ said: string }>('POST', `/api/projects/${project}/${path}`, body)).said)
      after?.()
    } catch (e) {
      setSaid(`❌ ${(e as Error).message}`)
      if (path === 'push' && (e as { status?: number }).status === 422) setPrivateEmail(true)
    }
    setBusy(false)
    void load()
  }
  useEffect(() => {
    setS(null)
    setSaid(null)
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, refreshKey])

  const word = (x: string, y: string) => (x === '?' ? 'new' : x === 'R' ? 'renamed' : x === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : x === 'U' || y === 'U' ? 'conflict' : 'changed')
  const unpushed = s?.log.filter((c) => !c.pushed).length ?? 0
  const main = s?.defaultBranch ?? (s?.branches.includes('main') ? 'main' : s?.branches.includes('master') ? 'master' : null)
  const onMain = !!s?.branch && s.branch === main
  const github = s?.web && /github\.com/.test(s.web)

  return (
    <div className="ws-git">
      <div className="ws-side-head">
        <span className="ws-side-title">
          <GitBranch size={14} />
          {s?.git ? (
            <button className="ws-git-branch" onClick={() => setBranching((b) => !b)} title="Switch branch, or make a new one" aria-expanded={branching}>
              {s.branch ?? 'detached'} ▾
            </button>
          ) : (
            'Git'
          )}
          {s?.git && (s.ahead || s.behind) ? (
            <small>
              {' '}
              {s.ahead ? `↑${s.ahead}` : ''} {s.behind ? `↓${s.behind}` : ''}
            </small>
          ) : null}
        </span>
        {s?.git && s.upstream && (
          <button className="icon" onClick={() => void act('pull')} disabled={busy} title="Get the latest (git pull: only when it needs no merge)" aria-label="Get the latest">
            <ArrowDownToLine size={14} />
          </button>
        )}
        {s?.git && s.remote && (unpushed > 0 || !s.upstream) && (
          <button className="icon" onClick={() => void act('push')} disabled={busy} title={s.upstream ? `Push ${unpushed} commit${unpushed === 1 ? '' : 's'} to ${s.upstream}` : `Push ${s.branch ?? 'this branch'} to origin (it’s not there yet)`} aria-label="Push">
            <ArrowUpFromLine size={14} />
          </button>
        )}
        <button className="icon" onClick={() => void load()} disabled={busy} title="Look again">
          <RotateCw size={14} />
        </button>
      </div>
      <div className="ws-side-body">
        {error && <p className="ws-tree-note">❌ {error}</p>}
        {said && <p className="ws-tree-note">{said}</p>}
        {privateEmail && (
          <button className="ws-git-fix" onClick={() => void act('push', { noreply: true })} disabled={busy} title="Sets git's email to your GitHub no-reply address (for every project) and re-signs the commits not pushed yet with it, then pushes">
            <ArrowUpFromLine size={13} /> Use my GitHub no-reply address and push
          </button>
        )}
        {s && !s.git && <p className="ws-tree-note">This folder isn’t a git repository. Run git init in a terminal tab, or clone one as a new project.</p>}
        {s?.git && branching && (
          <div className="ws-git-branches">
            {s.branches.map((b) => (
              <button key={b} className={b === s.branch ? 'on' : undefined} disabled={busy || b === s.branch} onClick={() => void act('branch', { name: b }, () => setBranching(false))}>
                {b === s.branch ? <Check size={13} /> : <GitBranch size={13} />} {b}
                {b === main && <small> main</small>}
              </button>
            ))}
            <form
              className="ws-git-new-branch"
              onSubmit={(e) => {
                e.preventDefault()
                if (newBranch.trim()) void act('branch', { name: newBranch.trim(), create: true }, () => (setBranching(false), setNewBranch('')))
              }}
            >
              <input value={newBranch} onChange={(e) => setNewBranch(e.target.value)} placeholder="New branch, e.g. fix-login" aria-label="New branch name" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
              <button type="submit" disabled={busy || !newBranch.trim()} title="Make the branch from here and switch to it (changes not committed come along)">
                <Plus size={13} /> Make
              </button>
            </form>
          </div>
        )}
        {s?.git && (
          <>
            {github && s.github === 'signed-out' && <ConnectGithub onDone={(m) => (setSaid(m), void load())} onTerminal={() => onRunInTerminal('github', GITHUB_LOGIN)} />}
            {github && s.github === 'missing' && <p className="ws-tree-note">To push to GitHub without a password, install the GitHub CLI on the server (sudo apt install gh), then Connect GitHub here.</p>}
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
                {/* a pull request compares a branch with main: from main itself there's nothing to compare */}
                {s.web && !s.pr && s.branch && !onMain && s.upstream && github && (
                  <a href={`${s.web}/compare/${main ? `${encodeURIComponent(main)}...` : ''}${encodeURIComponent(s.branch)}?expand=1`} target="_blank" rel="noreferrer">
                    <GitPullRequest size={14} /> Open a pull request
                  </a>
                )}
              </div>
            )}
            {s.files.length ? (
              <>
                {!s.identity && <WhoCommits project={project} onSaved={(m) => (setSaid(m), void load())} />}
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
                <form
                  className="ws-git-commit"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (message.trim()) void act('commit', { message }, () => setMessage(''))
                  }}
                >
                  <textarea
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) (e.currentTarget.form as HTMLFormElement).requestSubmit()
                    }}
                    placeholder="What changed (the commit message)"
                    aria-label="Commit message"
                    rows={2}
                  />
                  <button type="submit" disabled={busy || !message.trim()} title={`Commit all ${s.files.length} change${s.files.length === 1 ? '' : 's'} on ${s.branch ?? 'this commit'} (⌘/Ctrl+Enter)`}>
                    <GitCommitHorizontal size={14} /> Commit {s.files.length === 1 ? 'it' : `all ${s.files.length}`}
                  </button>
                </form>
              </>
            ) : (
              <p className="ws-tree-note">Nothing changed since the last commit.</p>
            )}
            {s.log.length > 0 && (
              <>
                <div className="ws-git-sub">
                  History
                  {unpushed > 0 && s.remote && (
                    <small>
                      {' '}
                      · {unpushed} not pushed
                    </small>
                  )}
                </div>
                <ul className="ws-git-log">
                  {s.log.map((c) => {
                    const body = (
                      <>
                        <code>{c.hash}</code>
                        <span className="ws-git-subject">{c.subject}</span>
                        <small title={`${c.author}, ${new Date(c.at).toLocaleString()}`}>{ago(c.at)}</small>
                        {!c.pushed && s.remote && (
                          <span className="ws-git-mark ws-git-local" title="Only on this computer: push to send it">
                            local
                          </span>
                        )}
                      </>
                    )
                    return (
                      <li key={c.hash}>
                        {c.pushed && s.web ? (
                          <a href={`${s.web}/commit/${c.hash}`} target="_blank" rel="noreferrer">
                            {body}
                          </a>
                        ) : (
                          <div>{body}</div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/**
 * Connect GitHub without a terminal: the server asks GitHub for a one-time
 * code, shown here to copy and enter at github.com/login/device; once it's
 * approved the server signs gh in and lets git use it.
 */
function ConnectGithub({ onDone, onTerminal }: { onDone: (said: string) => void; onTerminal: () => void }) {
  const [l, setL] = useState<GithubLogin>({ state: 'idle' })
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const poll = () => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(async () => {
      try {
        const n = await wapi<GithubLogin>('GET', '/api/github/login')
        setL(n)
        if (n.state === 'waiting' || n.state === 'finishing') poll()
        else if (n.state === 'done') onDone(`✅ GitHub is connected${n.login ? ` as ${n.login}` : ''}: push and pull work now.${n.identity ? ` Commits are by ${n.identity}.` : ''}`)
      } catch {
        poll()
      }
    }, 2500)
  }
  // already waiting (the panel was closed and opened again): carry on with that code
  useEffect(() => {
    wapi<GithubLogin>('GET', '/api/github/login').then((n) => {
      if (n.state === 'waiting' || n.state === 'finishing') {
        setL(n)
        poll()
      }
    }, () => {})
    return () => window.clearTimeout(timer.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const start = async () => {
    setL({ state: 'finishing' })
    try {
      const n = await wapi<GithubLogin>('POST', '/api/github/login')
      setL(n)
      poll()
    } catch (e) {
      setL({ state: 'failed', error: (e as Error).message })
    }
  }
  const copy = (code: string) => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }, () => {})
  }
  return (
    <div className="ws-git-connect">
      {l.state === 'waiting' ? (
        <>
          <p>Open GitHub, sign in and enter this code. This panel carries on by itself once you approve it.</p>
          <div className="ws-git-code">
            <code>{l.code}</code>
            <button className="icon" onClick={() => copy(l.code)} title="Copy the code" aria-label="Copy the code">
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
          <div className="ws-git-connect-row">
            <a className="ws-git-connect-go" href={l.url} target="_blank" rel="noreferrer" onClick={() => copy(l.code)}>
              <ExternalLink size={14} /> Open {l.url.replace(/^https:\/\//, '')}
            </a>
            <button onClick={() => void wapi('DELETE', '/api/github/login').then(() => setL({ state: 'idle' }), () => setL({ state: 'idle' }))}>Cancel</button>
          </div>
        </>
      ) : l.state === 'finishing' ? (
        <p>Connecting…</p>
      ) : l.state === 'done' ? (
        <p>✅ GitHub is connected{l.login ? ` as ${l.login}` : ''}: push and pull work now.{l.identity ? ` Commits are by ${l.identity}.` : ''}</p>
      ) : (
        <>
          <p>{l.state === 'failed' ? `❌ ${l.error}` : 'This computer isn’t signed in to GitHub, so pushing (and Claude pushing) needs a password GitHub no longer takes.'}</p>
          <div className="ws-git-connect-row">
            <button onClick={() => void start()} title="Shows a one-time code to enter on GitHub">
              <KeyRound size={14} /> {l.state === 'failed' ? 'Try again' : 'Connect GitHub'}
            </button>
            {l.state === 'failed' && <button onClick={onTerminal} title="gh auth login in a terminal tab">In a terminal</button>}
          </div>
        </>
      )}
    </div>
  )
}

/** git doesn't know who commits yet: your name and email, for every project (git config --global). */
function WhoCommits({ project, onSaved }: { project: string; onSaved: (said: string) => void }) {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <form
      className="ws-git-connect ws-git-who"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError(null)
        try {
          onSaved((await wapi<{ said: string }>('POST', `/api/projects/${project}/identity`, { name, email })).said)
        } catch (err) {
          setError((err as Error).message)
        }
        setBusy(false)
      }}
    >
      <p>Before the first commit, git needs to know who you are (saved for all your projects). Connecting GitHub fills this in for you.</p>
      {error && <p>❌ {error}</p>}
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" aria-label="Your name" autoComplete="name" />
      <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" aria-label="Your email" type="email" autoComplete="email" autoCapitalize="off" />
      <button type="submit" disabled={busy || !name.trim() || !email.trim()}>
        <Check size={14} /> Save
      </button>
    </form>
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
