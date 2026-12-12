import crypto from 'node:crypto'
import { findAiTasks, noteDocName } from '@reconnotes/core'
import { TaskGraph } from './taskGraph'
import type { AgentKeys } from './agentKeys'
import type { Notifier } from './notify'
import type { Projects } from './projects'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import { viewFor } from './mcp'
import { PULL } from './projects'
import { sh, type UserSsh } from './userSsh'
import { log } from './log'
import { writeOutcome } from './aiTaskWrite'

/**
 * Automations: Claude Code, run on the server for a project, by itself
 * =====================================================================
 *
 * Each is a prompt for Claude in a project's folder (`claude -p`, as the
 * terminal's user), run
 *  - when a to-do in the project's notes is marked Ready for AI (the server
 *    looks every minute, which costs nothing: Claude runs only when there's
 *    something new), and/or
 *  - every so many minutes.
 * A to-do starts one automation, not all of them: the first switched-on one of
 * its project that starts on Ready for AI (they're kept in order; "Take the
 * to-dos" puts one first). The others stand in while it's off or its AI agent
 * is gone. Two at once would race for the same to-do, and only one can claim it.
 * What Claude may do without asking is chosen per automation: only the
 * notes (Reconnotes' tools), also edit the project's files, or anything.
 * Every run is kept (its output, how it ended), and the devices are told
 * when one finishes. Switch one off and it never runs.
 */

export type Permission = 'notes' | 'edit' | 'all'

/** your own model for Claude Code (an Ollama agent): Claude Code talks to it instead of Anthropic */
export interface Engine {
  id: string
  name: string
  model: string
  baseUrl: string
  /** Ollama as this server reaches it (for its API), when not the same as baseUrl */
  apiUrl?: string
}

/** What sends Claude Code to your own model: Ollama's Anthropic-compatible API. Its quick background
 * calls (titles and the like, on "haiku") go to the same model: there's no haiku on Ollama.
 * ENABLE_TOOL_SEARCH=false: Claude Code otherwise hides MCP tools (Reconnotes' own: list_tasks,
 * claim_task…) behind its ToolSearch tool, so the model sees only their names. Claude looks them up;
 * qwen3:8b thinks "I'll call list_tasks", can't, and ends its turn with nothing done. */
export function engineEnv(e: Engine): string {
  return `ANTHROPIC_BASE_URL=${sh(e.baseUrl)} ANTHROPIC_AUTH_TOKEN=ollama ANTHROPIC_API_KEY= ANTHROPIC_DEFAULT_HAIKU_MODEL=${sh(e.model)} ENABLE_TOOL_SEARCH=false `
}

/**
 * Claude Code's instructions and tools alone are some 20k tokens, and Ollama gives a model 2–4k
 * unless told otherwise – then the model sees a cut-off part of the instructions and never your
 * task ("Used: 1 tokens in (+2049 from the cache)" and a reply asking what to do). Its
 * Anthropic API takes no context size, so a copy of the model with a bigger one is made in
 * Ollama (sharing the same files: nothing is downloaded) and Claude Code runs on that.
 */
export const ENGINE_CONTEXT = 32768
export const contextModelName = (model: string, ctx = ENGINE_CONTEXT) => {
  const [name, tag = 'latest'] = model.split(/:(?=[^:/]*$)/)
  return `${name}:${tag}-ctx${Math.round(ctx / 1024)}k`
}
export async function withEngineContext(e: Engine, ctx = ENGINE_CONTEXT, f: typeof fetch = fetch): Promise<{ engine: Engine; note: string | null }> {
  const api = (e.apiUrl ?? e.baseUrl).replace(/\/+$/, '')
  const post = async (path: string, body: unknown, ms: number) => {
    const r = await f(`${api}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) })
    if (!r.ok) throw new Error(`${path}: ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`)
    return r
  }
  try {
    const show = (await (await post('/api/show', { model: e.model }, 10_000)).json()) as { parameters?: string; model_info?: Record<string, unknown>; capabilities?: string[] }
    // a model without tools can only answer in words: Claude Code can't do anything with it
    if (Array.isArray(show.capabilities) && !show.capabilities.includes('tools')) throw new NoTools(e.model)
    const has = Number(/^num_ctx\s+(\d+)/m.exec(show.parameters ?? '')?.[1] ?? 0)
    if (has >= ctx) return { engine: e, note: null }
    const maxKey = Object.keys(show.model_info ?? {}).find((k) => k.endsWith('.context_length'))
    const max = maxKey ? Number(show.model_info![maxKey]) || 0 : 0
    const want = max ? Math.min(ctx, max) : ctx
    if (want <= has) return { engine: e, note: null }
    const name = contextModelName(e.model, want)
    const made = await post('/api/show', { model: name }, 10_000).then(() => true).catch(() => false)
    if (!made) await post('/api/create', { model: name, from: e.model, parameters: { num_ctx: want }, stream: false }, 120_000)
    return { engine: { ...e, model: name }, note: `${e.model} with room for ${Math.round(want / 1024)}k tokens (as ${name})` }
  } catch (err) {
    if (err instanceof NoTools) throw err
    log.warn(`automation: couldn’t give ${e.model} a ${ctx}-token context in Ollama (${(err as Error).message}); it runs as it is`)
    return { engine: e, note: `⚠ Couldn’t give ${e.model} more room in Ollama, so it may see only part of Claude Code’s instructions. Set OLLAMA_CONTEXT_LENGTH=${ctx} on the Ollama machine.` }
  }
}

/** Models that run Claude Code's tools well on an Ollama box (checked: qwen3:8b ran a command and wrote a file). */
export const TOOL_MODELS = 'qwen3:8b (or qwen3:14b), qwen3-coder, gpt-oss:20b or devstral'

class NoTools extends Error {
  constructor(model: string) {
    super(`✗ ${model} can’t use tools (Ollama lists none for it), so Claude Code can’t do anything with it. Choose an AI agent on a model that can, such as ${TOOL_MODELS}.`)
  }
}

/**
 * Your own model answered with its tool calls written out as text (`{"name": "Bash",
 * "arguments": {…}}`, often in a \`\`\`json block) instead of calling them: Claude Code takes that as
 * its final answer and stops, so nothing was done. qwen2.5-coder does this every time.
 * `output` is the run's formatted output (tools it used show as "→ …" lines).
 */
export function toolCallsAsText(output: string): boolean {
  if (/^→ /m.test(output)) return false
  return /<tool_call>|\{\s*\\?"name\\?"\s*:\s*\\?"[\w.-]+\\?"\s*,\s*\\?"(arguments|parameters|input)\\?"\s*:/.test(output)
}

/**
 * Your own model ended without using a tool or saying anything (the formatted output's last line is
 * the bare "✓ success"): it only thought, so nothing was done, though Claude Code calls it a success.
 */
export function didNothing(output: string): boolean {
  return !/^→ /m.test(output) && /^✓ (success)?\s*$/m.test(output.trim().split('\n').slice(-1)[0] ?? '')
}

/**
 * The steps spelled out, for a run on your own model: small models (qwen3:8b) call list_tasks, do the
 * work and answer in the terminal, but skip claim_task and complete_task, so the to-do never changes.
 * Named ids and the exact calls make them far likelier to do it.
 */
export function localSteps(tasks: RunTask[]): string {
  if (!tasks.length) return ''
  const list = tasks.map((t) => `- task "${t.ref}": ${t.text.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n')
  return `\n\nThe to-do${tasks.length > 1 ? 's' : ''} this run is for:\n${list}\nFor each one, in this order: 1) call the tool mcp__reconnotes__claim_task with that task id; 2) do the work; 3) call the tool mcp__reconnotes__complete_task with the task id and a summary of what you found or did. Answering in text alone does not count: the user only sees what complete_task writes.`
}

/** Claude Code's final answer in a run's formatted output (after the last "✓ "), or '' (none, or it failed). */
export function finalAnswer(output: string): string {
  const i = output.lastIndexOf('\n✓ ')
  const at = i >= 0 ? i + 1 : output.startsWith('✓ ') ? 0 : -1
  if (at < 0) return ''
  const a = output.slice(at + 2).trim()
  return a === 'success' ? '' : a
}

export interface Automation {
  id: string
  projectId: string
  name: string
  prompt: string
  /** run when a to-do in the project's notes is marked Ready for AI */
  onReady: boolean
  /** and/or every so many minutes (null: not on a timer) */
  everyMinutes: number | null
  permission: Permission
  /** 'claude' (Anthropic), or the id of one of your own AI agents (Ollama) that Claude Code runs on */
  engine: string
  /** get the latest from git first (fast-forward only) */
  pull: boolean
  /** which Claude model, when it runs on Claude ('' = Claude Code's default) */
  model?: ClaudeModel
  enabled: boolean
  createdAt: number
  lastRun: number | null
}

export interface AutomationRun {
  id: string
  automationId: string
  at: number
  ended: number | null
  why: string
  /** null while running */
  ok: boolean | null
  output: string
  /** what it used, as Claude Code reported it (none for runs from before, or without node) */
  usage?: RunUsage
  /** the to-dos it was started for, and (once it ended) what became of each */
  tasks?: RunTask[]
  /** the AI doing the work: your own model's name (an Ollama agent), or Claude's */
  agent?: string
  /** while running: where it is ("Loading qwen3:8b into memory", "Thinking", "Running Bash"…), since when, and a detail */
  step?: string
  stepAt?: number
  detail?: string
}

export interface RunTask {
  ref: string
  text: string
  /** after the run: done, question, dropped, working, ready… (null while running, or gone) */
  status?: string | null
  /** who has it (claimed or finished it) */
  by?: string | null
}

/** What one run used (Claude Code's result message). */
export interface RunUsage {
  model: string | null
  turns: number | null
  input: number
  output: number
  /** read from the prompt cache (much cheaper, and counts far less towards the limits) */
  cacheRead: number
  cacheWrite: number
  /** what it would cost on the API (a plan doesn't charge it, but it's the best measure of size) */
  costUsd: number | null
}

/** How much of your Claude plan is used (Claude Code's rate_limit_event), as last seen. */
export interface ClaudeLimits {
  at: number
  status: string | null
  windows: { name: string; utilization: number | null; resetsAt: number | null; status: string | null }[]
}

export type ClaudeModel = '' | 'opus' | 'sonnet' | 'haiku'
export const CLAUDE_MODELS: ClaudeModel[] = ['', 'opus', 'sonnet', 'haiku']

const SETTING = 'automations'
const RUNS = 'automationRuns'
const LIMITS = 'claudeLimits'
/** the line the run script ends with: what the run used, for the server (not shown) */
const USAGE_MARK = '@@usage '
/** the run script's stderr lines saying where it is ("step|detail"), for the server (not shown) */
const STATE_MARK = '@@state '
const MAX_RUNS = 60
const MAX_OUTPUT = 12_000
const RUN_TIMEOUT = 30 * 60_000
const MIN_EVERY = 5
/** Claude runs at once, at most (the rest start at a later look) */
const MAX_RUNNING = 2

export const DEFAULT_PROMPT =
  'Work on the to-dos marked Ready for AI in this project’s Reconnotes notes: list_tasks, then for each one claim_task, do it, and complete_task (or ask_user if it needs my decision). If nothing is ready, stop.'

export class AutomationError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The claude command for a prompt and what it may do without asking (headless: anything not allowed is refused). */
export function claudeCommand(prompt: string, permission: Permission, engine: Engine | null = null, model: ClaudeModel = ''): string {
  const flags =
    permission === 'all'
      ? '--dangerously-skip-permissions'
      : permission === 'edit'
        ? "--permission-mode acceptEdits --allowedTools 'mcp__reconnotes'"
        : "--allowedTools 'mcp__reconnotes'"
  if (engine) return `${engineEnv(engine)}claude --model ${sh(engine.model)} -p ${sh(prompt)} ${flags}`
  return `claude ${model ? `--model ${sh(model)} ` : ''}-p ${sh(prompt)} ${flags}`
}

/** The terminal tab an automation runs in (its tmux session's label in the project). */
export const sessionLabel = (name: string) =>
  `auto-${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)}`.replace(/-$/, '')

/**
 * Claude Code's steps as it goes (its stream-json, with --include-partial-messages), readable: what it
 * says, the tools it uses, how it ended. Each line goes to the terminal and to the run's output file
 * (argv[3]). While the model is busy, a live line at the bottom (terminal only, redrawn every second)
 * says what it's doing and for how long – waiting for its first word, thinking, writing, a tool
 * running – so a slow local model never looks stuck. Where it is goes to a state file (argv[4]),
 * "step|detail", which the server reads for the app's "AI working" signs.
 */
export const FORMATTER = `const fs = require('fs')
const [usageFile, outFile, stateFile, pidFile] = process.argv.slice(2)
const rl = require('readline').createInterface({ input: process.stdin })
const tty = process.stdout.isTTY
const seen = {}
const k = (n) => (n >= 10000 ? Math.round(n / 1000) + 'k' : String(n || 0))
const short = (v, n = 160) => { let s = typeof v === 'string' ? v : JSON.stringify(v); s = String(s).replace(/\\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s }
const tool = (n) => String(n).replace(/^mcp__reconnotes__/, 'reconnotes: ')
let model = 'the model', step = '', detail = '', since = Date.now(), last = Date.now(), chars = 0, liveOn = false, wrote = 0, finished = false, stopped = false
// how long it may say nothing at all before it counts as stuck (shorter once its to-do is finished)
const QUIET = 10 * 60000, QUIET_AFTER = 3 * 60000
const state = (s, d = '') => {
  if (s !== step) { step = s; since = Date.now() }
  detail = d
  if (stateFile && Date.now() - wrote > 1500) { wrote = Date.now(); try { fs.writeFileSync(stateFile, (step + '|' + detail).replace(/\\n/g, ' ')) } catch {} }
}
const secs = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? s + ' s' : Math.floor(s / 60) + ' min ' + (s % 60) + ' s' }
const clear = () => { if (liveOn) { process.stdout.write('\\r\\x1b[K'); liveOn = false } }
const say = (t) => { clear(); console.log(t); if (outFile) try { fs.appendFileSync(outFile, t + '\\n') } catch {} }
const live = () => {
  if (!tty || !step || step === 'Finished') return
  const quiet = Date.now() - last > 20000 ? ' · no word for ' + secs(last) : ''
  let t = '⋯ ' + step + (detail ? ' (' + detail + ')' : '') + ' · ' + secs(since) + quiet
  // one row, never wider than the terminal: a wrapped line can't be redrawn in place, so each second would add a line
  const w = Math.max(10, (process.stdout.columns || 80) - 1)
  if ([...t].length > w) t = [...t].slice(0, w - 1).join('') + '…'
  process.stdout.write('\\r\\x1b[K\\x1b[2m' + t + '\\x1b[0m')
  liveOn = true
}
// stuck (the model stopped answering): Claude Code is stopped, so the run ends instead of waiting for its time limit
const stuck = () => {
  if (stopped || !pidFile || step === 'Finished' || Date.now() - last < (finished ? QUIET_AFTER : QUIET)) return
  let pid = 0
  try { pid = Number(fs.readFileSync(pidFile, 'utf8')) } catch {}
  if (!pid) return
  stopped = true
  say('\\n' + (finished ? '✓ Its to-do is finished, but ' + model + ' then said nothing for ' + secs(last) + ', so it was stopped here.' : '✗ ' + model + ' said nothing for ' + secs(last) + ', so it was stopped: it seems stuck. Try again, or choose a bigger model.'))
  if (finished && stateFile) try { fs.writeFileSync(require('path').join(require('path').dirname(stateFile), 'done-stopped'), '1') } catch {}
  try { process.kill(pid, 'SIGTERM') } catch {}
}
const tick = setInterval(() => { live(); stuck(); if (stateFile && step) { wrote = 0; state(step, detail) } }, 1000)
const waiting = (after) => state('Waiting for ' + model + (after ? ' (after ' + after + ')' : '’s first word'), after ? '' : 'it reads Claude Code’s instructions first')
rl.on('line', (l) => {
  last = Date.now()
  let m
  try { m = JSON.parse(l) } catch { if (l.trim()) say(l); return }
  if (m.type === 'system' && m.subtype === 'init') {
    if (m.model) model = m.model
    say('Claude Code ' + (m.claude_code_version || '') + (m.model ? ' · ' + m.model : ''))
    waiting()
  } else if (m.type === 'stream_event' && m.event) {
    const e = m.event
    if (e.type === 'content_block_start') {
      chars = 0
      const t = e.content_block && e.content_block.type
      if (t === 'thinking') state('Thinking')
      else if (t === 'text') state('Writing')
      else if (t === 'tool_use') state('Choosing what to run', tool(e.content_block.name))
    } else if (e.type === 'content_block_delta' && e.delta) {
      chars += (e.delta.thinking || e.delta.text || e.delta.partial_json || '').length
      state(step, (step === 'Choosing what to run' ? detail.split(' · ')[0] + ' · ' : '') + k(chars) + ' characters')
    }
  } else if (m.type === 'assistant') {
    for (const c of (m.message && m.message.content) || []) {
      if (c.type === 'thinking' && c.thinking && c.thinking.trim()) say('💭 ' + short(c.thinking, 220))
      else if (c.type === 'text' && c.text.trim()) say('\\n' + c.text.trim())
      else if (c.type === 'tool_use') { const i = c.input || {}; say('→ ' + tool(c.name) + ' ' + short(i.command || i.file_path || i.path || i.pattern || i.query || i.task || i)); state('Running ' + tool(c.name)) }
    }
  } else if (m.type === 'user') {
    let name = step.startsWith('Running ') ? step.slice(8) : ''
    for (const c of (m.message && m.message.content) || []) {
      if (c.type === 'tool_result' && !c.is_error && /^reconnotes: (complete_task|ask_user|drop_task)$/.test(name)) finished = true
      if (c.type === 'tool_result' && c.is_error) say('  ✗ ' + short(Array.isArray(c.content) ? c.content.map((x) => x.text || '').join(' ') : c.content, 300))
    }
    waiting(name || 'a tool')
  } else if (m.type === 'rate_limit_event' && m.rate_limit_info) seen.limits = m.rate_limit_info
  else if (m.type === 'result') {
    const u = m.usage || {}
    seen.usage = { model: Object.keys(m.modelUsage || {}).join(', ') || null, turns: m.num_turns ?? null, input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, costUsd: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : null }
    if (m.usage) say('\\nUsed: ' + k(seen.usage.input + seen.usage.cacheWrite) + ' tokens in (+' + k(seen.usage.cacheRead) + ' from the cache), ' + k(seen.usage.output) + ' out' + (seen.usage.turns ? ', ' + seen.usage.turns + ' turns' : ''))
    say('\\n' + (m.is_error ? '✗ ' : '✓ ') + (m.result || m.subtype || ''))
    wrote = 0
    state('Finished')
  }
})
rl.on('close', () => { clearInterval(tick); clear(); if (usageFile && (seen.usage || seen.limits)) fs.writeFileSync(usageFile, JSON.stringify(seen)) })
`

/**
 * The shell script that runs an automation: in the project's folder, in a tmux session of its own
 * (killed and made afresh each run; it stays open afterwards to read), waiting for it to end. Claude
 * Code's steps are shown as they happen where node is there to format them. Without tmux: just run.
 * Prints what it showed; exits as Claude did.
 */
export function runScript(o: { dir: string; command: string; session: string; pull: boolean; title: string; preload?: { url: string; model: string } }): string {
  const pre = o.preload
  const inner = [
    'd="$1"',
    `st() { printf '%s' "$1" > "$d/state"; }`,
    `cd ${sh(o.dir)} || exit 3`,
    `echo ${sh(`▶ ${o.title}`)} | tee -a "$d/out"`,
    o.pull
      ? `if git rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1; then st 'Getting the latest from git'; if ${PULL} | tail -n 3 | tee -a "$d/out"; [ "\${PIPESTATUS[0]}" = 0 ]; then :; else echo '⚠ Couldn’t get the latest from git (changes here?): working on what’s here.' | tee -a "$d/out"; fi; fi`
      : '',
    // your own model: loaded into the GPU first, saying so (after a while unused that's the long wait)
    pre
      ? [
          `if command -v curl >/dev/null 2>&1; then`,
          `  st ${sh(`Loading ${pre.model} into memory`)}`,
          `  echo ${sh(`⏳ Loading ${pre.model} into memory on Ollama (after a while unused this can take a minute)…`)} | tee -a "$d/out"`,
          '  t0=$(date +%s)',
          `  if curl -fsS -m 600 -o /dev/null -H 'Content-Type: application/json' -d ${sh(JSON.stringify({ model: pre.model }))} ${sh(`${pre.url.replace(/\/+$/, '')}/api/generate`)}; then echo "✓ Loaded in $(( $(date +%s) - t0 )) s" | tee -a "$d/out"; else echo ${sh(`⚠ Couldn’t load ${pre.model} ahead of time: Claude Code tries anyway.`)} | tee -a "$d/out"; fi`,
          'fi',
        ].join('\n')
      : '',
    `st 'Starting Claude Code'`,
    'if command -v node >/dev/null 2>&1; then',
    // (in the background with its pid kept, so the formatter can stop it when the model is stuck)
    `  { ${o.command} --output-format stream-json --verbose --include-partial-messages </dev/null 2>&1 & echo $! > "$d/pid"; wait $!; } | node "$d/fmt.js" "$d/usage.json" "$d/out" "$d/state" "$d/pid"; code=\${PIPESTATUS[0]}`,
    // stopped after its to-do was finished: that's a success
    `  [ -f "$d/done-stopped" ] && code=0`,
    'else',
    `  ${o.command} </dev/null 2>&1 | tee -a "$d/out"; code=\${PIPESTATUS[0]}`,
    'fi',
    `st 'Finished'`,
    'echo "$code" > "$d/code"',
    `[ "$2" = tmux ] && { echo; echo '— Finished (it ran by itself). This tab stays open to read: close it when you’re done.'; exec "\${SHELL:-bash}" -l; }`,
    'exit 0',
  ]
    .filter(Boolean)
    .join('\n')
  const s = sh(o.session)
  const exact = sh(`=${o.session}`)
  // where it is, for the server (stderr, as it changes): see Automations.run
  const report = `n=$(cat "$d/state" 2>/dev/null); [ "$n" != "$last" ] && { printf '${STATE_MARK}%s\\n' "$n" >&2; last=$n; }`
  return [
    `cd ${sh(o.dir)} || { echo ${sh(`${o.dir} doesn’t exist any more.`)} >&2; exit 3; }`,
    `command -v claude >/dev/null || { echo 'Claude Code isn’t installed for this user.' >&2; exit 127; }`,
    'd=$(mktemp -d) || exit 1',
    'last=',
    `printf '%s' ${sh(inner)} > "$d/run.sh"`,
    `printf '%s' ${sh(FORMATTER)} > "$d/fmt.js"`,
    'if command -v tmux >/dev/null 2>&1; then',
    `  tmux kill-session -t ${exact} 2>/dev/null`,
    `  tmux new-session -d -s ${s} -c ${sh(o.dir)} -x 200 -y 50 "bash $d/run.sh $d tmux"`,
    // scrolling scrolls its history (see Projects.terminalCommand)
    `  tmux set-option -q -t ${exact} mouse on 2>/dev/null`,
    `  while [ ! -f "$d/code" ] && tmux has-session -t ${exact} 2>/dev/null; do ${report}; sleep 2; done`,
    'else',
    '  bash "$d/run.sh" "$d" >/dev/null & pid=$!',
    `  while kill -0 "$pid" 2>/dev/null; do ${report}; sleep 2; done`,
    'fi',
    'cat "$d/out" 2>/dev/null',
    `[ -f "$d/usage.json" ] && printf '\\n${USAGE_MARK}%s\\n' "$(tr -d '\\n' < "$d/usage.json")"`,
    `[ -f "$d/code" ] || echo 'It was stopped before it finished (its terminal was closed).'`,
    'c=$(cat "$d/code" 2>/dev/null || echo 1); rm -rf "$d"; exit "$c"',
  ].join('\n')
}

export class Automations {
  private running = new Map<string, AutomationRun>()
  /** to-dos each project's automations were already started for */
  private seen = new Map<string, Set<string>>()
  private timer: NodeJS.Timeout | null = null

  constructor(
    private ctx: {
      store: Store
      sync: SyncEngine
      keys: AgentKeys
      ssh: UserSsh
      projects: Projects
      notifier: Notifier
      /** is the terminal (its user) set up? */
      ready: () => boolean
      /** your own AI agents Claude Code can run on */
      engines?: () => Engine[]
      /** an automation started or finished (the jobs list shows what's running) */
      onChange?: () => void
      /** your model with room for Claude Code's instructions (tests replace it) */
      engineContext?: (e: Engine) => Promise<{ engine: Engine; note: string | null }>
    },
  ) {}

  start() {
    this.timer ??= setInterval(() => void this.tick().catch((e) => log.warn(`automations: ${(e as Error).message}`)), 60_000)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  list(projectId?: string): (Automation & { running: boolean; session: string; todosGoTo: string | null })[] {
    const all = (this.ctx.store.getSetting<Automation[]>(SETTING) ?? []).map((a) => ({ ...a, pull: a.pull ?? false }))
    const takers = new Map<string, Automation>()
    for (const a of all) if (!takers.has(a.projectId) && this.takesTodos(a)) takers.set(a.projectId, a)
    // (made before "pull" existed: as it was)
    return all
      .filter((a) => !projectId || a.projectId === projectId)
      .map((a) => {
        const taker = takers.get(a.projectId)
        return { ...a, running: this.running.has(a.id), session: sessionLabel(a.name), todosGoTo: a.onReady && taker && taker.id !== a.id ? taker.name : null }
      })
  }

  /** Switched on, starts on Ready for AI, and can run (its AI agent is there). */
  private takesTodos(a: Automation): boolean {
    return a.enabled && a.onReady && !this.agentGone(a)
  }

  private agentGone(a: Automation): boolean {
    return Boolean(a.engine && a.engine !== 'claude' && !this.ctx.engines?.().some((e) => e.id === a.engine))
  }

  private save(list: Automation[]) {
    this.ctx.store.setSetting(
      SETTING,
      list.map(({ running: _r, session: _s, todosGoTo: _t, ...a }: Automation & { running?: boolean; session?: string; todosGoTo?: string | null }) => a),
    )
  }

  get(id: string): Automation {
    const a = this.list().find((x) => x.id === id)
    if (!a) throw new AutomationError(404, 'No such automation.')
    return a
  }

  runs(automationId?: string): AutomationRun[] {
    const done = this.ctx.store.getSetting<AutomationRun[]>(RUNS) ?? []
    return [...this.running.values(), ...done].filter((r) => !automationId || r.automationId === automationId)
  }

  private clean(o: Partial<Automation>, base?: Automation): Omit<Automation, 'id' | 'createdAt' | 'lastRun'> {
    const projectId = String(o.projectId ?? base?.projectId ?? '')
    this.ctx.projects.get(projectId)
    const every = o.everyMinutes === undefined ? (base?.everyMinutes ?? null) : o.everyMinutes
    const everyMinutes = every === null || every === 0 ? null : Math.max(MIN_EVERY, Math.round(Number(every)) || MIN_EVERY)
    const onReady = o.onReady ?? base?.onReady ?? true
    if (!onReady && !everyMinutes) throw new AutomationError(400, 'Say when it runs: when a to-do is marked Ready for AI, every so many minutes, or both.')
    const permission = (['notes', 'edit', 'all'] as const).includes(o.permission as Permission) ? (o.permission as Permission) : (base?.permission ?? 'edit')
    const prompt = String(o.prompt ?? base?.prompt ?? DEFAULT_PROMPT).trim().slice(0, 4000)
    if (!prompt) throw new AutomationError(400, 'Give it something to do.')
    const engine = String(o.engine ?? base?.engine ?? 'claude')
    // checked when it's chosen – never when switching off or editing something else (its agent may be gone)
    if (o.engine !== undefined && engine !== 'claude' && !this.ctx.engines?.().some((e) => e.id === engine)) throw new AutomationError(400, 'That AI agent isn’t one of yours that Claude Code can run on (an Ollama agent).')
    const pull = o.pull ?? base?.pull ?? true
    const model = (o.model ?? base?.model ?? '') as ClaudeModel
    if (!CLAUDE_MODELS.includes(model)) throw new AutomationError(400, 'Choose Opus, Sonnet or Haiku (or Claude Code’s default).')
    return { projectId, name: String(o.name ?? base?.name ?? '').trim().slice(0, 80) || 'Work on Ready for AI to-dos', prompt, onReady, everyMinutes, permission, engine, pull: pull === true, model, enabled: o.enabled ?? base?.enabled ?? true }
  }

  create(o: Partial<Automation>): Automation {
    const a: Automation = { id: crypto.randomBytes(8).toString('hex'), createdAt: Date.now(), lastRun: null, ...this.clean(o) }
    this.save([...this.list(), a])
    // what's ready now is what it's for: picked up at the next look
    return a
  }

  update(id: string, o: Partial<Automation> & { first?: boolean }): Automation {
    const base = this.get(id)
    const { first, ...rest } = o
    const next = { ...base, ...this.clean(rest, base) }
    const others = this.list().filter((a) => a.id !== id)
    // first: it takes its project's to-dos (the first switched-on one that starts on Ready for AI does)
    this.save(first ? [next, ...others] : this.list().map((a) => (a.id === id ? next : a)))
    return next
  }

  /** Off needs no unlock (the app's Settings can switch any off); on, edits and new ones do. */
  setEnabled(id: string, enabled: boolean): Automation {
    return this.update(id, { enabled })
  }

  remove(id: string) {
    this.save(this.list().filter((a) => a.id !== id))
  }

  /** Forget a project's automations along with it. */
  removeProject(projectId: string) {
    this.save(this.list().filter((a) => a.projectId !== projectId))
  }

  /** The to-dos marked Ready for AI that the project's Claude can see. */
  readyTasks(projectId: string): string[] {
    return this.readyItems(projectId).map((t) => t.ref)
  }

  /** The same, with each one's text. */
  readyItems(projectId: string): RunTask[] {
    const p = this.ctx.projects.get(projectId)
    const key = p.keyId ? this.ctx.keys.get(p.keyId) : null
    if (!key) return []
    const v = viewFor(this.ctx.sync, key)
    const out: RunTask[] = []
    // one that comes after unfinished to-dos isn't work yet: nothing to start for
    const graph = TaskGraph.build(this.ctx.sync)
    for (const n of v.meta.values()) {
      if (!v.canRead(n)) continue
      const doc = this.ctx.sync.getDoc(noteDocName(n.id))
      if (!doc) continue
      for (const t of findAiTasks(doc)) if ((t.status === 'ready' || t.stale) && !t.for && !graph.blocked(`${n.id}:${t.id}`)) out.push({ ref: `${n.id}:${t.id}`, text: t.text })
    }
    return out
  }

  /** Every minute (or now, when asked from a to-do's menu): start what's due. Returns the names of the automations started. */
  async tick(now = Date.now()): Promise<string[]> {
    const started: string[] = []
    if (!this.ctx.ready()) return started
    const all = this.list()
    // a project's to-dos go to one automation: the first that can take them (see the top)
    const handled = new Set<string>()
    for (const a of all) {
      if (!a.enabled || this.agentGone(a)) continue
      let why: string | null = null
      let fresh: RunTask[] = []
      if (a.onReady && !handled.has(a.projectId)) {
        handled.add(a.projectId)
        try {
          const ready = this.readyItems(a.projectId)
          const seen = this.seen.get(a.projectId) ?? new Set<string>()
          fresh = ready.filter((t) => !seen.has(t.ref))
          // forget what's no longer ready, so marking it again starts a run again
          this.seen.set(a.projectId, new Set(ready.filter((t) => seen.has(t.ref)).map((t) => t.ref)))
          // one of the project's to-do automations is at work: it may take these too, else they start a run once it ends
          if (all.some((x) => x.projectId === a.projectId && x.onReady && x.running)) fresh = []
          if (fresh.length) why = `${fresh.length} to-do${fresh.length > 1 ? 's' : ''} marked Ready for AI`
        } catch (e) {
          // its project is gone, say: the others still run
          log.warn(`automation “${a.name}”: ${(e as Error).message}`)
          continue
        }
      }
      if (this.running.has(a.id)) continue
      if (!why && a.everyMinutes && (!a.lastRun || now - a.lastRun >= a.everyMinutes * 60_000)) {
        why = `every ${a.everyMinutes} minutes`
        fresh = []
      }
      // busy: it waits for a later look (its to-dos aren't marked seen, so they still start it)
      if (why && this.running.size >= MAX_RUNNING) continue
      if (why && fresh.length) for (const t of fresh) this.seen.get(a.projectId)!.add(t.ref)
      if (why) {
        void this.run(a.id, why, fresh).catch((e: Error) => log.warn(`automation “${a.name}”: ${e.message}`))
        started.push(a.name)
      }
    }
    return started
  }

  /**
   * Your own model answered but didn't tick its to-do (no complete_task): with one to-do in the run, its
   * final answer goes under it, so the pill changes and you see the answer in the note. With more, which
   * answer is for which can't be told: the run says which were left.
   */
  private async finishForIt(a: Automation, run: AutomationRun, model: string) {
    const p = this.ctx.projects.get(a.projectId)
    const key = p.keyId ? this.ctx.keys.get(p.keyId) : null
    // never claimed, or claimed by it (the project's key) and left
    const left = (run.tasks ?? []).filter((t) => t.status === 'ready' || (t.status === 'working' && !!key && (t.by === key.name || t.by === `${run.agent} – ${p.name}`)))
    if (!left.length) return
    const answer = finalAnswer(run.output)
    if (left.length === 1 && answer && key) {
      const t = left[0]
      const [noteId, aiId] = t.ref.split(':')
      const note = this.ctx.sync.getDoc(noteDocName(noteId)) ? (viewFor(this.ctx.sync, key).meta.get(noteId) ?? null) : null
      if (note) {
        try {
          await writeOutcome({ store: this.ctx.store, sync: this.ctx.sync, notifier: this.ctx.notifier }, note, aiId, {
            status: 'done',
            words: `${answer.slice(0, 1500)}\n\n(${a.name} answered this in its run but didn’t mark it done itself, so Reconnotes put its answer here.)`,
            by: `${run.agent ?? model} – ${p.name}`,
            key: key.id,
            guard: (x) => {
              if (!(x.status === 'ready' || x.stale || (x.status === 'working' && x.key === key.id))) throw new Error('taken')
            },
          })
          Object.assign(t, this.taskState(t.ref))
          run.output += `\n\n⚠ ${model} didn’t mark its to-do done, so its answer was put under it.`
          return
        } catch {
          // someone else took it meanwhile: leave it
        }
      }
    }
    run.output += `\n\n⚠ ${model} didn’t claim or finish ${left.length === 1 ? 'its to-do' : `${left.length} of its to-dos`}, so ${left.length === 1 ? 'it is' : 'they are'} still Ready for AI.`
  }

  /** What became of a to-do: its status and who has it (null: it's gone). */
  private taskState(ref: string): { status: string | null; by: string | null } {
    const [noteId, aiId] = ref.split(':')
    const doc = this.ctx.sync.getDoc(noteDocName(noteId))
    const t = doc ? findAiTasks(doc).find((x) => x.id === aiId) : undefined
    return t ? { status: t.stale ? 'ready' : t.status, by: t.by } : { status: null, by: null }
  }

  /** How much of your Claude plan is used, as last seen (by a run, or by checkLimits). */
  limits(): ClaudeLimits | null {
    return this.ctx.store.getSetting<ClaudeLimits>(LIMITS) ?? null
  }

  private saveLimits(info: unknown, at: number) {
    const l = limitsFrom(info, at)
    if (l) this.ctx.store.setSetting(LIMITS, l)
  }

  /**
   * Look at the plan's limits now: the smallest Claude Code call there is (Haiku, one word, no tools),
   * since Claude Code tells them only along with an answer. Uses a sliver of the 5-hour limit.
   */
  async checkLimits(): Promise<ClaudeLimits | null> {
    const r = await this.ctx.ssh.exec(
      `cd && command -v claude >/dev/null || { echo 'Claude Code isn’t installed for this user.' >&2; exit 127; }; claude --model haiku -p 'Reply with just: ok' --max-turns 1 --tools '' --output-format stream-json --verbose </dev/null 2>&1 | grep '"rate_limit_event"' | tail -n 1`,
      { timeoutMs: 90_000 },
    )
    const line = r.stdout.trim()
    if (!line) throw new AutomationError(502, (r.stderr || r.stdout).trim().slice(0, 300) || 'Claude Code didn’t say (signed in?).')
    let m: { rate_limit_info?: unknown }
    try {
      m = JSON.parse(line)
    } catch {
      throw new AutomationError(502, 'Claude Code’s answer couldn’t be read.')
    }
    this.saveLimits(m.rate_limit_info, Date.now())
    return this.limits()
  }

  /** What's running now, for the app's "AI at work" signs (Workspace in the sidebar, Auto). */
  runningNow(): { id: string; name: string; projectId: string; projectName: string; session: string; since: number; why: string; tasks: string[]; refs: string[]; agent: string; step: string | null; stepAt: number | null; detail: string | null }[] {
    return this.list()
      .filter((a) => a.running)
      .map((a) => ({
        id: a.id,
        name: a.name,
        projectId: a.projectId,
        projectName: (() => {
          try {
            return this.ctx.projects.get(a.projectId).name
          } catch {
            return ''
          }
        })(),
        session: a.session,
        since: this.running.get(a.id)?.at ?? Date.now(),
        why: this.running.get(a.id)?.why ?? '',
        tasks: (this.running.get(a.id)?.tasks ?? []).map((t) => t.text),
        refs: (this.running.get(a.id)?.tasks ?? []).map((t) => t.ref),
        agent: this.running.get(a.id)?.agent ?? 'Claude',
        step: this.running.get(a.id)?.step ?? null,
        stepAt: this.running.get(a.id)?.stepAt ?? null,
        detail: this.running.get(a.id)?.detail ?? null,
      }))
  }

  /**
   * Who a to-do claimed (or finished) with a project's key is really by: an automation of that project
   * running on your own model works with the project's key ("Claude – reconnotes"), so the to-do would
   * say Claude. Its model's name instead ("qwen3:8b – reconnotes"). Null: not one of those.
   */
  agentName(keyId: string, ref: string): string | null {
    for (const [id, run] of this.running) {
      if (!run.agent || run.agent === 'Claude') continue
      const a = this.list().find((x) => x.id === id)
      if (!a) continue
      let p
      try {
        p = this.ctx.projects.get(a.projectId)
      } catch {
        continue
      }
      if (p.keyId !== keyId) continue
      // started for other to-dos: this one was claimed some other way (a terminal tab opened by hand)
      if (run.tasks?.length && !run.tasks.some((t) => t.ref === ref)) continue
      return `${run.agent} – ${p.name}`
    }
    return null
  }

  /** A line from the run script's stderr saying where the run is ("step|detail"). */
  private stepOf(run: AutomationRun, line: string) {
    const [step, ...rest] = line.split('|')
    if (!step) return
    const detail = rest.join('|').trim() || undefined
    if (step === run.step && detail === run.detail) return
    if (step !== run.step) run.stepAt = Date.now()
    run.step = step
    run.detail = detail
    this.ctx.onChange?.()
  }

  /** Names of the switched-on automations that start on Ready for AI and are running right now. */
  busyOnReady(): string[] {
    return this.list().filter((a) => a.enabled && a.onReady && a.running).map((a) => a.name)
  }

  /** Run it now (or because it's due). */
  async run(id: string, why = 'run by hand', tasks: RunTask[] = []): Promise<AutomationRun> {
    const a = this.get(id)
    if (this.running.has(id)) throw new AutomationError(409, 'It’s running already.')
    const p = this.ctx.projects.get(a.projectId)
    const chosen = a.engine && a.engine !== 'claude' ? (this.ctx.engines?.().find((e) => e.id === a.engine) ?? null) : null
    if (a.engine && a.engine !== 'claude' && !chosen) throw new AutomationError(409, 'Its AI agent is gone or switched off: choose another in the automation.')
    const run: AutomationRun = {
      id: crypto.randomBytes(6).toString('hex'),
      automationId: id,
      at: Date.now(),
      ended: null,
      why,
      ok: null,
      output: '',
      agent: chosen ? chosen.model : a.model ? `Claude ${a.model[0].toUpperCase()}${a.model.slice(1)}` : 'Claude',
      step: chosen ? `Getting ${chosen.model} ready on Ollama` : 'Starting',
      stepAt: Date.now(),
      ...(tasks.length ? { tasks: tasks.map((t) => ({ ref: t.ref, text: t.text })) } : {}),
    }
    this.running.set(id, run)
    this.ctx.onChange?.()
    this.save(this.list().map((x) => (x.id === id ? { ...x, lastRun: run.at } : x)))
    log.info(`automation “${a.name}” (${p.name}): ${why}`)
    // in a terminal tab of its own (tmux), to watch live or read afterwards from the Workspace
    const session = this.ctx.projects.sessionName?.(p.id, sessionLabel(a.name)) ?? sessionLabel(a.name)
    let engine = chosen
    let engineNote: string | null = null
    try {
      if (chosen) ({ engine, note: engineNote } = await (this.ctx.engineContext ?? withEngineContext)(chosen))
      let buf = ''
      const r = await this.ctx.ssh.exec(
        runScript({
          dir: p.dir,
          command: claudeCommand(engine ? a.prompt + localSteps(run.tasks ?? []) : a.prompt, a.permission, engine, a.model ?? ''),
          session,
          pull: a.pull,
          title: `${a.name} – ${why}${engine ? ` · on ${engine.model}` : ''}`,
          ...(engine ? { preload: { url: engine.baseUrl, model: engine.model } } : {}),
        }),
        {
          timeoutMs: RUN_TIMEOUT,
          onStderr: (chunk) => {
            buf += chunk
            const lines = buf.split('\n')
            buf = lines.pop() ?? ''
            for (const l of lines) if (l.startsWith(STATE_MARK)) this.stepOf(run, l.slice(STATE_MARK.length))
          },
        },
      )
      r.stderr = r.stderr
        .split('\n')
        .filter((l) => !l.startsWith(STATE_MARK))
        .join('\n')
        .trim()
      run.ok = r.code === 0
      run.output = ((engineNote ? `${engineNote}\n\n` : '') + r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim()
      if (engine && toolCallsAsText(r.stdout)) {
        run.ok = false
        run.output += `\n\n✗ ${chosen?.model ?? engine.model} wrote its tool calls out as text instead of using them, so Claude Code stopped and nothing was done. This model can’t run Claude Code: choose an AI agent on one that can, such as ${TOOL_MODELS}.`
      } else if (engine && run.ok && didNothing(r.stdout)) {
        run.ok = false
        run.output += `\n\n✗ ${chosen?.model ?? engine.model} ended without using a tool or saying anything, so nothing was done. Run it again, or choose a bigger model, such as ${TOOL_MODELS}.`
      }
    } catch (e) {
      run.ok = false
      run.output = (e as Error).message
      // (timed out: it stops too)
      await this.ctx.ssh.exec(`tmux kill-session -t ${sh(`=${session}`)} 2>/dev/null; true`).catch(() => {})
    }
    run.ended = Date.now()
    delete run.step
    delete run.stepAt
    delete run.detail
    const used = takeUsage(run.output)
    run.output = used.output
    if (used.usage) run.usage = used.usage
    // your own model (Ollama) says nothing about your Claude plan
    if (used.limits && !engine) this.saveLimits(used.limits, run.ended)
    if (run.output.length > MAX_OUTPUT) run.output = '…' + run.output.slice(-MAX_OUTPUT)
    for (const t of run.tasks ?? []) Object.assign(t, this.taskState(t.ref))
    if (engine && run.ok) await this.finishForIt(a, run, chosen?.model ?? engine.model)
    this.running.delete(id)
    this.ctx.onChange?.()
    this.ctx.store.setSetting(RUNS, [run, ...(this.ctx.store.getSetting<AutomationRun[]>(RUNS) ?? [])].slice(0, MAX_RUNS))
    this.ctx.notifier.alert({
      title: run.ok ? `Claude finished: ${a.name}` : `Claude couldn’t finish: ${a.name}`,
      message: `${p.name}: ${run.output.split('\n').filter(Boolean).pop()?.slice(0, 200) ?? (run.ok ? 'done' : 'failed')}`,
      link: null,
      failed: !run.ok,
    })
    return run
  }
}

/** The run script's last line (what the run used) taken off its output. */
export function takeUsage(out: string): { output: string; usage?: RunUsage; limits?: unknown } {
  const i = out.lastIndexOf('\n' + USAGE_MARK)
  const at = i >= 0 ? i + 1 : out.startsWith(USAGE_MARK) ? 0 : -1
  if (at < 0) return { output: out }
  const end = out.indexOf('\n', at)
  const line = out.slice(at + USAGE_MARK.length, end < 0 ? undefined : end)
  const output = (out.slice(0, Math.max(0, at - 1)) + (end < 0 ? '' : out.slice(end))).trim()
  try {
    const j = JSON.parse(line) as { usage?: RunUsage; limits?: unknown }
    return { output, usage: j.usage, limits: j.limits }
  } catch {
    return { output }
  }
}

/** Claude Code's rate_limit_info, kept short: each window (5-hour, 7-day, …) with how much is used and when it resets. */
export function limitsFrom(info: unknown, at: number): ClaudeLimits | null {
  if (!info || typeof info !== 'object') return null
  const i = info as { status?: string; rateLimitType?: string; resetsAt?: number; utilization?: number; unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }> }
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const windows = i.unifiedWindows
    ? Object.entries(i.unifiedWindows).map(([name, w]) => ({ name, utilization: num(w?.utilization), resetsAt: num(w?.resetsAt), status: w?.status ?? null }))
    : i.rateLimitType
      ? [{ name: i.rateLimitType, utilization: num(i.utilization), resetsAt: num(i.resetsAt), status: i.status ?? null }]
      : []
  return { at, status: i.status ?? null, windows }
}
