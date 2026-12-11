import { useEffect, useState } from 'react'
import { useRunningAutomations } from '../../lib/jobs'
import { Pencil, Play, Plus, RotateCw, SquareTerminal, Trash2, Zap } from 'lucide-react'
import { api } from '../../lib/api'
import { wapi } from '../../lib/workspaceApi'

/**
 * Automations (server: automations.ts): Claude run by itself in a project –
 * when a to-do is marked Ready for AI, and/or every so many minutes – with
 * what it may do without asking. Switch any off here or in Settings.
 */

export type Permission = 'notes' | 'edit' | 'all'
export interface Automation {
  id: string
  projectId: string
  name: string
  prompt: string
  onReady: boolean
  everyMinutes: number | null
  permission: Permission
  /** 'claude', or one of your own AI agents (Ollama) Claude Code runs on */
  engine?: string
  enabled: boolean
  lastRun: number | null
  running: boolean
  /** its terminal tab (tmux session) in the project */
  session: string
  /** get the latest from git before each run */
  pull: boolean
  /** which Claude model ('' = Claude Code's default) */
  model?: ClaudeModel
  /** it starts on Ready for AI, but another of the project's automations takes the to-dos (its name): this one stands in while that one is off */
  todosGoTo?: string | null
}
export type ClaudeModel = '' | 'opus' | 'sonnet' | 'haiku'
export const MODELS: Record<ClaudeModel, string> = {
  '': 'Claude Code’s default',
  opus: 'Opus – the strongest, uses your limits fastest',
  sonnet: 'Sonnet – strong, uses much less',
  haiku: 'Haiku – quick small jobs, uses least',
}
export interface RunUsage {
  model: string | null
  turns: number | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number | null
}
export interface ClaudeLimits {
  at: number
  status: string | null
  windows: { name: string; utilization: number | null; resetsAt: number | null; status: string | null }[]
}
export interface AutomationRun {
  id: string
  automationId: string
  at: number
  ended: number | null
  why: string
  ok: boolean | null
  output: string
  usage?: RunUsage
  /** the to-dos it was started for, and what became of each once it ended */
  tasks?: { ref: string; text: string; status?: string | null; by?: string | null }[]
}

const clip = (t: string, n = 60) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
/** What became of a to-do a run was started for. */
const outcome = (t: NonNullable<AutomationRun['tasks']>[number], running: boolean) =>
  running
    ? 'working on it'
    : t.status === 'done'
      ? '✓ done'
      : t.status === 'question'
        ? '❓ asked you something'
        : t.status === 'dropped'
          ? 'dropped'
          : t.status === 'working'
            ? `taken by ${t.by ?? 'another AI'}`
            : t.status === 'ready'
              ? 'not taken – still waiting'
              : t.status === null
                ? 'gone from the notes'
                : ''
export interface AutomationList {
  automations: Automation[]
  runs: AutomationRun[]
  limits?: ClaudeLimits | null
  projects: { id: string; name: string }[]
  engines?: { id: string; name: string; model: string }[]
  defaultPrompt: string
}

export const PERMISSIONS: Record<Permission, { label: string; hint: string }> = {
  notes: { label: 'Only your notes', hint: 'Reconnotes’ tools: read notes, work on to-dos, write results. Nothing on the server.' },
  edit: { label: 'Notes, and edit the project’s files', hint: 'Also change files in the project’s folder. No commands.' },
  all: { label: 'Anything (commands too)', hint: 'Runs commands without asking – tests, git, installs. Only for a project you trust it with.' },
}

export const when = (a: Pick<Automation, 'onReady' | 'everyMinutes'>) =>
  [a.onReady && 'when a to-do is marked Ready for AI', a.everyMinutes && `every ${a.everyMinutes >= 60 && a.everyMinutes % 60 === 0 ? `${a.everyMinutes / 60} h` : `${a.everyMinutes} min`}`].filter(Boolean).join(', and ')

export const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(t).toLocaleDateString()
}

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
/** a run's size, short: fresh tokens in (what counts most), out, and turns */
export const usageLine = (u: RunUsage) => `${tokens(u.input + u.cacheWrite)} in · ${tokens(u.output)} out${u.cacheRead ? ` · ${tokens(u.cacheRead)} cached` : ''}${u.turns ? ` · ${u.turns} turns` : ''}${u.model ? ` · ${u.model.replace(/^claude-/, '')}` : ''}`

const WINDOW_NAMES: Record<string, string> = { five_hour: '5 hours', seven_day: 'Week', seven_day_opus: 'Week (Opus)', seven_day_sonnet: 'Week (Sonnet)' }
const resets = (t: number) => {
  const d = new Date(t * 1000)
  const soon = d.getTime() - Date.now() < 86_400_000
  return d.toLocaleString(undefined, soon ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' })
}

/** How much of the Claude plan is used (seen at each run, or looked at now), and what the automations used this week. */
function Limits({ limits, runs, onChecked }: { limits: ClaudeLimits | null | undefined; runs: AutomationRun[]; onChecked: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const week = runs.filter((r) => r.usage && r.at > Date.now() - 7 * 86_400_000)
  const sum = week.reduce((n, r) => n + r.usage!.input + r.usage!.cacheWrite + r.usage!.output, 0)
  return (
    <div className="ws-limits">
      <div className="ws-limits-head">
        <strong>Your Claude plan</strong>
        <button
          className="text"
          disabled={busy}
          title="Asks Claude Code (Haiku, one word): it tells the limits only along with an answer, so this uses a sliver of them"
          onClick={() => {
            setBusy(true)
            setError(null)
            wapi('POST', '/api/automations/limits')
              .then(onChecked, (e: Error) => setError(e.message))
              .finally(() => setBusy(false))
          }}
        >
          {busy ? 'Looking…' : 'Look now'}
        </button>
      </div>
      {limits?.windows.length ? (
        limits.windows.map((w) => {
          const pct = w.utilization === null ? null : Math.round(w.utilization * 100)
          return (
            <div key={w.name} className={`ws-limit${pct !== null && pct >= 80 ? ' high' : ''}`} title={w.status ?? ''}>
              <span>{WINDOW_NAMES[w.name] ?? w.name.replace(/_/g, ' ')}</span>
              <span className="ws-limit-bar">
                <span style={{ width: `${Math.min(100, pct ?? 0)}%` }} />
              </span>
              <span>
                {pct === null ? '?' : `${pct}%`}
                {w.resetsAt ? <small> · resets {resets(w.resetsAt)}</small> : null}
              </span>
            </div>
          )
        })
      ) : (
        <p className="ws-tree-note">Not seen yet: Claude Code tells it at each run, or look now.</p>
      )}
      {limits && <small>As of {ago(limits.at)}.</small>}
      {week.length > 0 && (
        <small>
          {' '}
          Automations this week: {week.length} run{week.length > 1 ? 's' : ''}, {tokens(sum)} tokens.
        </small>
      )}
      {error && <p className="ws-tree-note">❌ {error}</p>}
    </div>
  )
}

export function AutomationsPanel({ project, onWatch }: { project: string; onWatch: (session: string) => void }) {
  const [data, setData] = useState<AutomationList | null>(null)
  const [editing, setEditing] = useState<Partial<Automation> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [openRun, setOpenRun] = useState<string | null>(null)
  const load = () => api<AutomationList>('GET', '/api/automations').then(setData, (e: Error) => setError(e.message))
  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 15_000)
    return () => clearInterval(t)
  }, [project])
  // one started or finished (the jobs list follows them live): look again now
  const runningKey = useRunningAutomations()
    .map((a) => a.id)
    .join(',')
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningKey])

  const mine = data?.automations.filter((a) => a.projectId === project) ?? []
  const act = (p: Promise<unknown>) => p.then(load, (e: Error) => setError(e.message))

  if (editing) return <Editor value={editing} defaultPrompt={data?.defaultPrompt ?? ''} engines={data?.engines ?? []} onCancel={() => setEditing(null)} onSaved={() => (setEditing(null), void load())} />

  return (
    <div className="ws-auto">
      <div className="ws-side-head">
        <span className="ws-side-title">
          <Zap size={14} /> Automations
        </span>
        <button className="icon" onClick={() => void load()} title="Look again">
          <RotateCw size={14} />
        </button>
      </div>
      <div className="ws-side-body">
        <p className="ws-tree-note">Claude, run on the server by itself in this project. It runs only when there’s something to do, in a terminal of its own you can watch, and your devices are told when it finishes.</p>
        {error && <p className="ws-tree-note">❌ {error}</p>}
        {data && <Limits limits={data.limits} runs={data.runs} onChecked={() => void load()} />}
        {mine.map((a) => {
          const runs = data!.runs.filter((r) => r.automationId === a.id).slice(0, 5)
          const now = runs.find((r) => r.ok === null)
          const whenText = a.onReady && a.todosGoTo ? [`Stands in for “${a.todosGoTo}”: takes Ready for AI to-dos only while that one is off`, when({ onReady: false, everyMinutes: a.everyMinutes })].filter(Boolean).join(', and ') : when(a)
          const takesTodos = a.onReady && !a.todosGoTo && a.enabled && mine.some((x) => x.id !== a.id && x.onReady)
          return (
            <div key={a.id} className={`ws-auto-item${a.enabled ? '' : ' off'}`}>
              <div className="ws-auto-head">
                <label className="switch" title={a.enabled ? 'On: switch off' : 'Off: switch on'}>
                  <input type="checkbox" checked={a.enabled} onChange={(e) => void act(wapi('PATCH', `/api/automations/${a.id}`, { enabled: e.target.checked }))} />
                  <span />
                </label>
                <strong>{a.name}</strong>
              </div>
              {takesTodos && <p className="ws-auto-role">Takes this project’s Ready for AI to-dos. Only one automation works on a to-do: the others stand in while this one is off.</p>}
              <p>
                {whenText} · {PERMISSIONS[a.permission].label}
                {a.engine && a.engine !== 'claude' ? ` · on ${data!.engines?.find((e) => e.id === a.engine)?.name ?? 'an AI that’s gone'}` : a.model ? ` · ${a.model[0].toUpperCase()}${a.model.slice(1)}` : ''}
                {a.running ? '' : a.lastRun ? ` · last ran ${ago(a.lastRun)}` : ''}
              </p>
              {a.running && (
                <p className="ws-auto-now">
                  ⏳ Running now{now?.tasks?.length ? `: working on “${clip(now.tasks[0].text)}”${now.tasks.length > 1 ? ` and ${now.tasks.length - 1} more` : ''}` : now ? ` (${now.why})` : '…'}
                </p>
              )}
              <div className="ws-auto-actions">
                <button onClick={() => void act(wapi('POST', `/api/automations/${a.id}/run`))} disabled={a.running}>
                  <Play size={13} /> Run now
                </button>
                {(a.running || runs.length > 0) && (
                  <button onClick={() => onWatch(a.session)} title="Its terminal: watch it work, or read what it did">
                    <SquareTerminal size={13} /> {a.running ? 'Watch' : 'Its terminal'}
                  </button>
                )}
                <button onClick={() => setEditing(a)}>
                  <Pencil size={13} /> Edit
                </button>
                {a.onReady && a.todosGoTo && a.enabled && (
                  <button onClick={() => void act(wapi('PATCH', `/api/automations/${a.id}`, { first: true }))} title={`This one takes the Ready for AI to-dos from now on; “${a.todosGoTo}” stands in`}>
                    <Zap size={13} /> Take the to-dos
                  </button>
                )}
                <button className="icon" onClick={() => confirm(`Delete “${a.name}”?`) && void act(wapi('DELETE', `/api/automations/${a.id}`))} aria-label="Delete">
                  <Trash2 size={13} />
                </button>
              </div>
              {runs.length > 0 && (
                <ul className="ws-auto-runs">
                  {runs.map((r) => (
                    <li key={r.id}>
                      <button className="text" onClick={() => setOpenRun(openRun === r.id ? null : r.id)}>
                        {r.ok === null ? '⏳' : r.ok ? '✓' : '✗'} {ago(r.at)} – {r.why}
                      </button>
                      {r.tasks?.map((t) => (
                        <small key={t.ref} className="ws-run-usage">
                          “{clip(t.text)}” – {outcome(t, r.ok === null)}
                        </small>
                      ))}
                      {r.usage && <small className="ws-run-usage">{usageLine(r.usage)}</small>}
                      {openRun === r.id && <pre>{r.output || (r.ok === null ? 'Running…' : '(no output)')}</pre>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )
        })}
        <div className="ws-quick">
          <button onClick={() => setEditing({ projectId: project, onReady: true, everyMinutes: null, permission: 'edit', pull: true, enabled: true })}>
            <Plus size={14} /> {mine.length ? 'Another automation' : 'Work on Ready for AI to-dos by itself'}
          </button>
        </div>
      </div>
    </div>
  )
}

function Editor({
  value,
  defaultPrompt,
  engines,
  onCancel,
  onSaved,
}: {
  value: Partial<Automation>
  defaultPrompt: string
  engines: { id: string; name: string; model: string }[]
  onCancel: () => void
  onSaved: () => void
}) {
  const [a, setA] = useState<Partial<Automation>>({ prompt: defaultPrompt, ...value })
  const [timer, setTimer] = useState(Boolean(value.everyMinutes))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = (p: Partial<Automation>) => setA((x) => ({ ...x, ...p }))
  return (
    <form
      className="ws-auto-edit"
      onSubmit={(e) => {
        e.preventDefault()
        setBusy(true)
        const body = { ...a, everyMinutes: timer ? (a.everyMinutes ?? 60) : null }
        ;(a.id ? wapi('PATCH', `/api/automations/${a.id}`, body) : wapi('POST', '/api/automations', body))
          .then(onSaved, (err: Error) => setError(err.message))
          .finally(() => setBusy(false))
      }}
    >
      <h4>{a.id ? 'Edit the automation' : 'New automation'}</h4>
      <label>
        Name
        <input value={a.name ?? ''} onChange={(e) => set({ name: e.target.value })} placeholder="Work on Ready for AI to-dos" />
      </label>
      <label>
        What Claude does
        <textarea rows={6} wrap="soft" value={a.prompt ?? ''} onChange={(e) => set({ prompt: e.target.value })} />
      </label>
      <fieldset>
        <legend>When</legend>
        <label className="ws-check">
          <input type="checkbox" checked={a.onReady ?? true} onChange={(e) => set({ onReady: e.target.checked })} />
          <span>When a to-do in the project’s notes is marked Ready for AI</span>
        </label>
        <label className="ws-check">
          <input type="checkbox" checked={timer} onChange={(e) => setTimer(e.target.checked)} /> Every
          <select value={a.everyMinutes ?? 60} onChange={(e) => set({ everyMinutes: Number(e.target.value) })} disabled={!timer}>
            {[15, 30, 60, 120, 240, 720, 1440].map((m) => (
              <option key={m} value={m}>
                {m < 60 ? `${m} minutes` : m === 60 ? 'hour' : m === 1440 ? 'day' : `${m / 60} hours`}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      <label>
        Which AI
        <select value={a.engine ?? 'claude'} onChange={(e) => set({ engine: e.target.value })}>
          <option value="claude">Claude (your Claude account)</option>
          {engines.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name} – {e.model} (your own AI, free)
            </option>
          ))}
        </select>
        {(a.engine ?? 'claude') === 'claude' && (
          <select value={a.model ?? ''} onChange={(e) => set({ model: e.target.value as ClaudeModel })} aria-label="Which Claude model">
            {(Object.keys(MODELS) as ClaudeModel[]).map((m) => (
              <option key={m} value={m}>
                {MODELS[m]}
              </option>
            ))}
          </select>
        )}
        {(a.engine ?? 'claude') !== 'claude' && (
          <small>Your model needs to call tools: qwen3, qwen3-coder, gpt-oss and devstral can. qwen2.5-coder and gemma can’t (they only answer in words, so nothing gets done).</small>
        )}
        {!engines.length && <small>Your own AI can run Claude Code too: add an Ollama agent (Ollama 0.14 or newer) in Settings › AI agents.</small>}
      </label>
      <label className="ws-check">
        <input type="checkbox" checked={a.pull ?? true} onChange={(e) => set({ pull: e.target.checked })} />
        <span>
          Get the latest from git first
          <small> – so it works on the newest code (only when that needs no merge)</small>
        </span>
      </label>
      <fieldset>
        <legend>What it may do without asking</legend>
        {(Object.keys(PERMISSIONS) as Permission[]).map((p) => (
          <label key={p} className="ws-check">
            <input type="radio" name="perm" checked={(a.permission ?? 'edit') === p} onChange={() => set({ permission: p })} />
            <span>
              {PERMISSIONS[p].label}
              <small> – {PERMISSIONS[p].hint}</small>
            </span>
          </label>
        ))}
      </fieldset>
      {error && <p className="status">❌ {error}</p>}
      <div className="row">
        <button className="primary" type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button type="button" className="text" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}
