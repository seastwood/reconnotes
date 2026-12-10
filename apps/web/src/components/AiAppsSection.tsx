import { useEffect, useMemo, useState } from 'react'
import { Bot, Copy, Lock, Pencil, Plus, Trash2 } from 'lucide-react'
import { api } from '../lib/api'
import { useSettings } from '../lib/settings'
import { setAiApps, useYourAi } from '../lib/aiApps'

interface AgentKey {
  id: string
  name: string
  all: boolean
  folders: string[]
  tasks: boolean
  askAi: boolean
  aiWork: boolean
  aiTasks: boolean
  write: boolean
  createdAt: number
  lastSeen: number | null
  lastTool: string | null
  revokedAt: number | null
}
interface Folder {
  id: string
  name: string
  parentId: string | null
  locked: boolean
}
interface YourAiInfo {
  available: boolean
  settings: { ownOnly: boolean; perHour: number } | null
  agents: { id: string; name: string; own: boolean }[]
}
interface Payload {
  keys: AgentKey[]
  folders: Folder[]
  yourAi?: YourAiInfo
}
type Perms = { tasks: boolean; askAi: boolean; aiWork: boolean; aiTasks: boolean; write: boolean }
const permsOf = (k: Perms): Perms => ({ tasks: k.tasks, askAi: k.askAi, aiWork: k.aiWork, aiTasks: k.aiTasks, write: k.write })

const TOOL_WORDS: Record<string, string> = {
  connect: 'connected',
  list_folders: 'looked at folders',
  list_notes: 'listed notes',
  search_notes: 'searched',
  read_note: 'read a note',
  get_context: 'read your context notes',
  recent_changes: 'looked at what changed',
  create_note: 'made a note',
  append_to_note: 'added to a note',
  move_note: 'moved a note',
  list_tasks: 'looked at tasks',
  claim_task: 'took a task',
  update_task: 'reported progress',
  complete_task: 'finished a task',
  drop_task: 'dropped a task',
  ask_user: 'asked you something',
  ask_home_ai: 'asked your AI',
  home_ai_work: 'gave your AI a job',
  home_ai_result: 'collected an answer from your AI',
  hand_to_home_ai: 'passed a task to your AI',
}

function ago(ts: number | null): string {
  if (!ts) return 'not used yet'
  const min = Math.round((Date.now() - ts) / 60_000)
  if (min < 2) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.round(min / 60)
  if (h < 24) return `${h} h ago`
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** Folders as a tree, in order: [folder, depth]. */
function flatTree(folders: Folder[]): [Folder, number][] {
  const kids = new Map<string | null, Folder[]>()
  for (const f of folders) kids.set(f.parentId, [...(kids.get(f.parentId) ?? []), f])
  for (const list of kids.values()) list.sort((a, b) => a.name.localeCompare(b.name))
  const out: [Folder, number][] = []
  const walk = (parent: string | null, depth: number) => {
    for (const f of kids.get(parent) ?? []) {
      out.push([f, depth])
      walk(f.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

/**
 * Settings › AI agents › AI apps: keys that let Claude Code, Claude Desktop or
 * another MCP app read the notes in the folders chosen for it.
 */
export function AiAppsSection() {
  const yourAi = useYourAi()
  const serverUrl = useSettings((s) => s.serverUrl)
  const address = (serverUrl || location.origin).replace(/\/+$/, '')
  const [data, setData] = useState<Payload | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  /** the form: a new key (id null) or the folders of one */
  const [editing, setEditing] = useState<({ id: string | null; name: string; all: boolean; folders: Set<string> } & Perms) | null>(null)
  const [added, setAdded] = useState<{ name: string; token: string } | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  const load = () =>
    api<Payload>('GET', '/api/agent-keys')
      .then((r) => {
        setData(r)
        setAiApps(r.keys)
      })
      .catch((e) => setMessage(`❌ ${(e as Error).message}`))
  useEffect(() => void load(), [])

  const act = async (fn: () => Promise<unknown>) => {
    setMessage(null)
    try {
      await fn()
      await load()
      return true
    } catch (e) {
      setMessage(`❌ ${(e as Error).message}`)
      return false
    }
  }

  const copy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      prompt('Copy this:', text)
    }
    setCopied(label)
    setTimeout(() => setCopied(null), 1500)
  }

  const tree = useMemo(() => flatTree(data?.folders ?? []), [data])
  const names = useMemo(() => new Map((data?.folders ?? []).map((f) => [f.id, f.name])), [data])
  const info = data?.yourAi
  const access = (k: AgentKey) =>
    (k.all ? 'All notes' : k.folders.map((id) => names.get(id)).filter(Boolean).join(', ') || 'No folders (they were deleted)') +
    (k.tasks ? ' · works on tasks' : '') +
    (k.write ? ' · writes notes' : '') +
    (!k.tasks && !k.write ? ' · read only' : '') +
    (info?.available && (k.askAi || k.aiWork || (k.aiTasks && k.tasks))
      ? ` · uses your AI (${[k.askAi && 'asks', k.aiWork && 'jobs', k.aiTasks && k.tasks && 'to-dos'].filter(Boolean).join(', ')})`
      : '')

  const save = () => {
    if (!editing) return
    const body = { name: editing.name, all: editing.all, folders: [...editing.folders], ...permsOf(editing) }
    if (!body.all && !body.folders.length) return setMessage('Choose at least one folder, or All notes.')
    void act(async () => {
      if (editing.id) await api('PUT', `/api/agent-keys/${editing.id}`, body)
      else {
        const r = await api<{ token: string; key: AgentKey }>('POST', '/api/agent-keys', body)
        setAdded({ name: r.key.name, token: r.token })
      }
      setEditing(null)
    })
  }

  const toggle = (id: string) => {
    if (!editing) return
    const next = new Set(editing.folders)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setEditing({ ...editing, folders: next })
  }

  const live = data?.keys.filter((k) => !k.revokedAt) ?? []
  const off = data?.keys.filter((k) => k.revokedAt) ?? []
  const cmd = added ? `claude mcp add --scope user --transport http reconnotes ${address}/mcp --header "Authorization: Bearer ${added.token}"` : ''
  const desktop = added
    ? JSON.stringify({ mcpServers: { reconnotes: { command: 'node', args: ['/Users/YOU/reconnotes-mcp.mjs', address, added.token] } } }, null, 2)
    : ''
  const https = address.startsWith('https:')

  return (
    <div className="devices ai-apps">
      <p className="hint">
        Let Claude Code, Claude Desktop or another AI app that speaks MCP read your notes while it works – search them, read whole notes and look at their
        pictures – so there’s nothing to copy and paste. Each app gets its own key and sees only the folders you choose. Password-protected folders are never
        shown. It can’t change your notes – but if you allow it, it can work on to-dos you mark <strong>Ready for AI</strong> (tap the robot beside a
        to-do, or ⋯ › Hand open to-dos to AI): it takes one, shows it’s working on it, then ticks it with what it did written under it – or drops it, or
        asks you something.
      </p>
      {yourAi && (
        <p className="hint">
          Your own AI (the agents above) helps them too: an app can ask it about your notes, or hand it routine work and simple to-dos, so they cost the app
          none of its tokens. To give a to-do straight to your AI, tap its <strong>Ready for AI</strong> tag › <strong>Give it to your AI</strong>, or use ⋯ ›
          Hand open to-dos to your AI.
        </p>
      )}
      {data && (
        <ul className="device-list">
          {live.map((k) => (
            <li key={k.id}>
              <Bot size={16} />
              <span className="device-name">
                {k.name}
                <span className="ai-app-access">{access(k)}</span>
              </span>
              <span className="muted" title={k.lastTool ? TOOL_WORDS[k.lastTool] : undefined}>
                {k.lastSeen && k.lastTool ? `${TOOL_WORDS[k.lastTool] ?? k.lastTool} ${ago(k.lastSeen)}` : ago(k.lastSeen)}
              </span>
              <button
                className="icon"
                title="Name and folders"
                aria-label={`Change ${k.name}`}
                onClick={() => (setAdded(null), setEditing({ id: k.id, name: k.name, all: k.all, folders: new Set(k.folders), ...permsOf(k) }))}
              >
                <Pencil size={15} />
              </button>
              <button
                className="danger-text"
                onClick={() => {
                  if (confirm(`Switch off “${k.name}”? It can’t read your notes again.`)) void act(() => api('POST', `/api/agent-keys/${k.id}/revoke`))
                }}
              >
                Switch off
              </button>
            </li>
          ))}
          {off.map((k) => (
            <li key={k.id} className="revoked">
              <Bot size={16} />
              <span className="device-name">{k.name}</span>
              <span className="muted">switched off</span>
              <button className="icon" title="Remove from the list" aria-label={`Remove ${k.name}`} onClick={() => void act(() => api('DELETE', `/api/agent-keys/${k.id}`))}>
                <Trash2 size={15} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {!editing && (
        <div className="row">
          <button onClick={() => (setAdded(null), setEditing({ id: null, name: '', all: false, folders: new Set(), tasks: true, askAi: true, aiWork: true, aiTasks: true, write: false }))}>
            <Plus size={15} /> Connect an AI app
          </button>
        </div>
      )}
      {editing && (
        <div className="device-added ai-app-form">
          <label className="field">
            Name
            <input value={editing.name} placeholder="Claude Code on my Mac" onChange={(e) => setEditing({ ...editing, name: e.target.value })} autoFocus />
          </label>
          <div className="ai-app-scope">
            <label className="check">
              <input type="radio" name="ai-app-scope" checked={!editing.all} onChange={() => setEditing({ ...editing, all: false })} />
              Only these folders (and the folders inside them)
            </label>
            <label className="check">
              <input type="radio" name="ai-app-scope" checked={editing.all} onChange={() => setEditing({ ...editing, all: true })} />
              All notes
            </label>
          </div>
          {!editing.all && (
            <ul className="ai-app-folders">
              {tree.length === 0 && <li className="muted">No folders yet.</li>}
              {tree.map(([f, depth]) => (
                <li key={f.id} style={{ paddingLeft: depth * 18 }}>
                  <label className={`check${f.locked ? ' muted' : ''}`}>
                    <input type="checkbox" disabled={f.locked} checked={editing.folders.has(f.id)} onChange={() => toggle(f.id)} />
                    {f.name || 'Untitled folder'}
                    {f.locked && (
                      <span className="ai-app-locked">
                        <Lock size={12} /> password-protected: never shared
                      </span>
                    )}
                  </label>
                </li>
              ))}
            </ul>
          )}
          <label className="check ai-app-tasks">
            <input type="checkbox" checked={editing.tasks} onChange={(e) => setEditing({ ...editing, tasks: e.target.checked })} />
            It may work on to-dos marked Ready for AI: take them, then tick them off with its result, drop them, or ask you something
          </label>
          <label className="check ai-app-tasks">
            <input type="checkbox" checked={editing.write} onChange={(e) => setEditing({ ...editing, write: e.target.checked })} />
            It may add to notes, make new ones and move notes between these folders, when you ask it to (a version is saved before it changes a note, so you can undo it)
          </label>
          <div className="ai-app-sub">Tip: tag a note #ai-context to tell AI apps what to know first – where a project's code lives, how you like things done. It applies to its folder and the folders inside it.</div>
          {info?.available && (
            <div className="ai-app-yourai">
              <div className="ai-app-sub">With your AI (it costs the app none of its tokens):</div>
              <label className="check">
                <input type="checkbox" checked={editing.askAi} onChange={(e) => setEditing({ ...editing, askAi: e.target.checked })} />
                Ask your AI about the notes it can see – a short answer instead of reading them all
              </label>
              <label className="check">
                <input type="checkbox" checked={editing.aiWork} onChange={(e) => setEditing({ ...editing, aiWork: e.target.checked })} />
                Give your AI text jobs: summarise, pull out names and dates, translate, a first draft
              </label>
              <label className={`check${editing.tasks ? '' : ' muted'}`}>
                <input type="checkbox" disabled={!editing.tasks} checked={editing.aiTasks && editing.tasks} onChange={(e) => setEditing({ ...editing, aiTasks: e.target.checked })} />
                Pass simple to-dos on to your AI to do by itself
              </label>
            </div>
          )}
          <div className="row">
            <button className="primary" onClick={save}>
              {editing.id ? 'Save' : 'Make a key'}
            </button>
            <button className="text" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {added && (
        <div className="device-added">
          <strong>Key for {added.name}</strong>
          <p className="hint">The key is only shown now. Copy what fits the app you use:</p>
          <code className="device-key">{added.token}</code>

          <h4>Claude Code</h4>
          <p className="hint">
            Run this in Terminal once. Then ask Claude about your notes – “read my Website bugs note and fix the first item”. No Claude Code yet (“command not
            found: claude”)? Install it first, then run <code>claude</code> once to sign in:
            <code className="device-key">curl -fsSL https://claude.ai/install.sh | bash</code>
            If it then says <code>~/.local/bin</code> isn’t in your PATH:
            <code className="device-key">{`echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`}</code>
          </p>
          <code className="device-key">{cmd}</code>
          <div className="row">
            <button onClick={() => void copy('code', cmd)}>
              <Copy size={15} /> {copied === 'code' ? 'Copied' : 'Copy command'}
            </button>
          </div>

          <h4>Claude Desktop</h4>
          <p className="hint">
            Save the small connector (it needs Node.js on the Mac):
            <code className="device-key">curl -o ~/reconnotes-mcp.mjs {address}/mcp/bridge.mjs</code>
            then in Claude Desktop › Settings › Developer › Edit Config, add this (with your user name in place of YOU) and restart Claude:
          </p>
          <code className="device-key ai-app-json">{desktop}</code>
          <div className="row">
            <button onClick={() => void copy('desktop', desktop)}>
              <Copy size={15} /> {copied === 'desktop' ? 'Copied' : 'Copy config'}
            </button>
          </div>

          <h4>Other MCP apps</h4>
          <p className="hint">
            Address <code>{address}/mcp</code> (Streamable HTTP), with the header <code>Authorization: Bearer &lt;key&gt;</code>.
          </p>
          {https && (
            <p className="hint">
              If your server uses its own private certificate (not Let’s Encrypt), the app has to trust it too: download it from <code>{address}/ca.crt</code> and
              start the app with <code>NODE_EXTRA_CA_CERTS=/path/to/Reconnotes-CA.crt</code> (for Claude Desktop, as <code>"env"</code> in the config).
            </p>
          )}
          <p className="hint">
            The app reaches your server the way this device does – on your network or VPN. claude.ai and the Claude phone app connect from Anthropic’s servers,
            so they can’t reach a private server.
          </p>
          <div className="row">
            <button className="text" onClick={() => setAdded(null)}>
              Done
            </button>
          </div>
        </div>
      )}
      {info?.available && info.settings && (
        <div className="ai-app-limits">
          <h4>What AI apps may do with your AI</h4>
          <label className="check">
            <input
              type="checkbox"
              checked={info.settings.ownOnly}
              onChange={(e) => void act(() => api('PUT', '/api/ai-apps/settings', { ownOnly: e.target.checked }))}
            />
            Only AI on your own network – never a cloud or paid service (your own AI work isn’t affected)
          </label>
          <ul className="ai-app-agents">
            {info.agents.map((a) => (
              <li key={a.id} className={info.settings!.ownOnly && !a.own ? 'muted' : ''}>
                {a.name}: {a.own ? 'on your network' : info.settings!.ownOnly ? 'cloud – not used for apps' : 'cloud – may be used for apps'}
              </li>
            ))}
          </ul>
          {info.settings.ownOnly && !info.agents.some((a) => a.own) && (
            <p className="hint">None of your agents for Ask your notes or Compile notes is on your network, so apps can’t use your AI.</p>
          )}
          <label className="field ai-app-rate">
            Requests an hour, for each app
            <input
              type="number"
              min={0}
              max={1000}
              defaultValue={info.settings.perHour}
              key={info.settings.perHour}
              onBlur={(e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n) && n !== info.settings!.perHour) void act(() => api('PUT', '/api/ai-apps/settings', { perHour: n }))
              }}
            />
          </label>
          <p className="hint">Asks, text jobs and to-dos passed on all count. An app may have 3 waiting at once. They show in Jobs and take their turn there, one at a time with your other AI work.</p>
        </div>
      )}
      {message && <p className="status">{message}</p>}
    </div>
  )
}
