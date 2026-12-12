import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Automations, FORMATTER, claudeCommand, contextModelName, didNothing, finalAnswer, localSteps, limitsFrom, toolCallsAsText, withEngineContext, runScript, sessionLabel, takeUsage } from '../src/automations'
import { recentMemory } from '../src/projects'

function make(ready: string[][] = [], engines: { id: string; name: string; model: string; baseUrl: string }[] = [], gate?: Promise<void>) {
  const settings = new Map<string, unknown>()
  const commands: string[] = []
  const alerts: string[] = []
  let readyNow: string[] = []
  const a = new Automations({
    store: { getSetting: (k: string) => settings.get(k) ?? null, setSetting: (k: string, v: unknown) => settings.set(k, v) } as never,
    sync: { getDoc: () => null } as never,
    keys: {} as never,
    ssh: { exec: async (c: string) => (commands.push(c), await gate, { code: 0, stdout: 'Done: 1 to-do.', stderr: '' }) } as never,
    projects: { get: (id: string) => ({ id, name: 'Site', dir: '/home/sam/projects/site' }) } as never,
    notifier: { alert: (n: { title: string }) => alerts.push(n.title) } as never,
    ready: () => true,
    engines: () => engines,
    engineContext: async (e) => ({ engine: e, note: null }),
  })
  a.readyItems = () => readyNow.map((ref) => ({ ref, text: `to-do ${ref}` }))
  const setReady = (r: string[]) => (readyNow = r)
  void ready
  return { a, commands, alerts, setReady, engines }
}
const settle = () => new Promise((r) => setTimeout(r, 10))

describe('automations', () => {
  it('gives your Ollama model room for Claude Code’s instructions', async () => {
    expect(contextModelName('qwen3:8b')).toBe('qwen3:8b-ctx32k')
    expect(contextModelName('qwen3-coder')).toBe('qwen3-coder:latest-ctx32k')
    expect(contextModelName('host:5000/me/m:q4', 65536)).toBe('host:5000/me/m:q4-ctx64k')
    const e = { id: 'a', name: 'Ollama', model: 'qwen3:8b', baseUrl: 'http://127.0.0.1:11434', apiUrl: 'http://ollama:11434' }
    const calls: string[] = []
    const fake = (made: boolean, params = '') =>
      (async (url: string, init: { body: string }) => {
        const body = JSON.parse(init.body)
        calls.push(`${url} ${body.model}${body.parameters ? ` ${body.parameters.num_ctx}` : ''}`)
        if (url.endsWith('/api/show') && body.model.includes('ctx') && !made) return new Response('not found', { status: 404 })
        if (url.endsWith('/api/show')) return Response.json({ parameters: params, model_info: { 'qwen3.context_length': 40960 } })
        return Response.json({ status: 'success' })
      }) as unknown as typeof fetch
    const r = await withEngineContext(e, 32768, fake(false))
    expect(r.engine.model).toBe('qwen3:8b-ctx32k')
    expect(r.engine.baseUrl).toBe('http://127.0.0.1:11434')
    expect(calls).toEqual(['http://ollama:11434/api/show qwen3:8b', 'http://ollama:11434/api/show qwen3:8b-ctx32k', 'http://ollama:11434/api/create qwen3:8b-ctx32k 32768'])
    // made before: used as it is
    calls.length = 0
    expect((await withEngineContext(e, 32768, fake(true))).engine.model).toBe('qwen3:8b-ctx32k')
    expect(calls.some((c) => c.includes('/api/create'))).toBe(false)
    // the model has room already
    expect((await withEngineContext(e, 32768, fake(false, 'num_ctx                        65536'))).engine.model).toBe('qwen3:8b')
    // Ollama unreachable: runs as it is, and says why it may go wrong
    const down = (async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const d = await withEngineContext(e, 32768, down)
    expect(d.engine.model).toBe('qwen3:8b')
    expect(d.note).toContain('OLLAMA_CONTEXT_LENGTH')
  })

  it('stops at a model that can’t use tools', async () => {
    const e = { id: 'a', name: 'Ollama', model: 'gemma3:4b', baseUrl: 'http://127.0.0.1:11434' }
    const f = (async () => Response.json({ parameters: '', capabilities: ['completion', 'vision'] })) as unknown as typeof fetch
    await expect(withEngineContext(e, 32768, f)).rejects.toThrow(/can’t use tools/)
  })

  it('sees tool calls written out as text (qwen2.5-coder)', () => {
    expect(toolCallsAsText('Claude Code 2.1 · qwen2.5-coder:14b\n\n```json\n{\n  "name": "Bash",\n  "arguments": {\n    "command": "ls"\n  }\n}\n```\n\n✓ {"name": "Bash"')).toBe(true)
    expect(toolCallsAsText('<tool_call>\n{"name": "Read", "arguments": {}}\n</tool_call>')).toBe(true)
    expect(toolCallsAsText('→ Bash ls\n\n✓ Done: {"name": "x", "arguments": 1}')).toBe(false)
    expect(toolCallsAsText('✓ Nothing was ready for AI.')).toBe(false)
  })

  it('sees a run that only thought (qwen3:8b with the tools hidden)', () => {
    expect(didNothing('▶ Qwen3:8b – run by hand\nClaude Code 2.1 · qwen3:8b-ctx32k\n\nUsed: 15k tokens in (+15k from the cache), 798 out, 2 turns\n\n✓ success')).toBe(true)
    expect(didNothing('→ reconnotes: list_tasks {}\n\n✓ success')).toBe(false)
    expect(didNothing('Used: 1k tokens in\n\n✓ Nothing was ready for AI.')).toBe(false)
  })

  it('says what’s running, for the app’s spinners', async () => {
    let open!: () => void
    const { a } = make([], [], new Promise<void>((r) => (open = r)))
    const made = a.create({ projectId: 'p1', name: 'Work on to-dos', prompt: 'x', onReady: true, everyMinutes: null, permission: 'notes', engine: 'claude', pull: false } as never)
    expect(a.runningNow()).toEqual([])
    const run = a.run(made.id)
    await settle()
    expect(a.runningNow()).toMatchObject([{ id: made.id, name: 'Work on to-dos', projectId: 'p1', projectName: 'Site' }])
    open()
    await run
    expect(a.runningNow()).toEqual([])
  })

  it('builds the claude command for what it may do without asking', () => {
    expect(claudeCommand("it's", 'notes')).toBe(`claude -p 'it'\\''s' --allowedTools 'mcp__reconnotes'`)
    expect(claudeCommand('x', 'edit')).toContain('--permission-mode acceptEdits')
    expect(claudeCommand('x', 'all')).toContain('--dangerously-skip-permissions')
    // on your own model: Claude Code sent to Ollama's Anthropic-compatible API
    const local = claudeCommand('x', 'notes', { id: 'a', name: 'Ollama', model: 'qwen3-coder', baseUrl: 'http://127.0.0.1:11434' })
    expect(local).toBe(`ANTHROPIC_BASE_URL='http://127.0.0.1:11434' ANTHROPIC_AUTH_TOKEN=ollama ANTHROPIC_API_KEY= ANTHROPIC_DEFAULT_HAIKU_MODEL='qwen3-coder' ENABLE_TOOL_SEARCH=false claude --model 'qwen3-coder' -p 'x' --allowedTools 'mcp__reconnotes'`)
  })

  it('won’t take an AI agent Claude Code can’t run on', () => {
    const { a } = make()
    expect(() => a.create({ projectId: 'p1', engine: 'nope' })).toThrow(/Ollama/)
  })

  it('can still be switched off and edited when its AI agent is gone, and waits meanwhile', async () => {
    const { a, engines, commands, setReady } = make([], [{ id: 'ol', name: 'Ollama', model: 'qwen3-coder', baseUrl: 'http://127.0.0.1:11434' }])
    const auto = a.create({ projectId: 'p1', engine: 'ol' })
    engines.length = 0
    setReady(['t1'])
    await a.tick()
    await settle()
    expect(commands).toEqual([])
    expect(a.update(auto.id, { name: 'Renamed' }).name).toBe('Renamed')
    expect(a.setEnabled(auto.id, false).enabled).toBe(false)
  })

  it('runs Claude when a to-do is marked Ready for AI – once per to-do – and tells the devices', async () => {
    const { a, commands, alerts, setReady } = make()
    a.create({ projectId: 'p1', onReady: true })
    await a.tick()
    expect(commands).toHaveLength(0)
    setReady(['n1:t1'])
    await a.tick()
    await settle()
    expect(commands).toHaveLength(1)
    expect(commands[0]).toContain("cd '/home/sam/projects/site'")
    expect(alerts[0]).toContain('Claude finished')
    // still ready: not again
    await a.tick()
    await settle()
    expect(commands).toHaveLength(1)
    // a new one: again
    setReady(['n1:t1', 'n2:t9'])
    await a.tick()
    await settle()
    expect(commands).toHaveLength(2)
    expect(a.runs()[0]).toMatchObject({ ok: true, why: '1 to-do marked Ready for AI', output: 'Done: 1 to-do.' })
  })

  it('says what it started, so “Start now” on a to-do can tell you', async () => {
    let finish = () => {}
    const { a, setReady } = make([], [], new Promise<void>((r) => (finish = r)))
    a.create({ projectId: 'p1', onReady: true, name: 'Ready to-dos' })
    expect(await a.tick()).toEqual([])
    setReady(['n1:t1'])
    expect(await a.tick()).toEqual(['Ready to-dos'])
    // running: not started twice, and said to be busy
    expect(await a.tick()).toEqual([])
    expect(a.busyOnReady()).toEqual(['Ready to-dos'])
    finish()
    await settle()
    expect(a.busyOnReady()).toEqual([])
  })

  it('starts one automation per to-do – the first – and the others stand in while it’s off', async () => {
    let finish = () => {}
    const { a, setReady } = make([], [], new Promise<void>((r) => (finish = r)))
    const claude = a.create({ projectId: 'p1', onReady: true, name: 'Claude' })
    const qwen = a.create({ projectId: 'p1', onReady: true, name: 'Qwen' })
    expect(a.list().map((x) => x.todosGoTo)).toEqual([null, 'Claude'])
    setReady(['n1:t1'])
    expect(await a.tick()).toEqual(['Claude'])
    expect(a.runningNow()).toMatchObject([{ name: 'Claude', why: '1 to-do marked Ready for AI', tasks: ['to-do n1:t1'] }])
    // a new to-do while Claude is at work: nobody else starts (Claude may take it; else it starts once Claude ends)
    setReady(['n1:t1', 'n1:t2'])
    expect(await a.tick()).toEqual([])
    finish()
    await settle()
    expect(await a.tick()).toEqual(['Claude'])
    await settle()
    expect(a.runs()[0].tasks).toEqual([{ ref: 'n1:t2', text: 'to-do n1:t2', status: null, by: null }])
    // Claude off: Qwen takes them; "Take the to-dos" puts one first
    a.setEnabled(claude.id, false)
    expect(a.list().map((x) => x.todosGoTo)).toEqual(['Qwen', null])
    setReady(['n1:t3'])
    expect(await a.tick()).toEqual(['Qwen'])
    await settle()
    a.setEnabled(claude.id, true)
    a.update(qwen.id, { first: true } as never)
    expect(a.list().map((x) => [x.name, x.todosGoTo])).toEqual([['Qwen', null], ['Claude', 'Qwen']])
    setReady(['n1:t4'])
    expect(await a.tick()).toEqual(['Qwen'])
  })

  it('runs on a timer, and not at all when switched off', async () => {
    const { a, commands } = make()
    const x = a.create({ projectId: 'p1', onReady: false, everyMinutes: 30 })
    await a.tick(Date.now())
    await settle()
    expect(commands).toHaveLength(1)
    await a.tick(Date.now() + 10 * 60_000)
    await settle()
    expect(commands).toHaveLength(1)
    a.setEnabled(x.id, false)
    await a.tick(Date.now() + 60 * 60_000)
    await settle()
    expect(commands).toHaveLength(1)
  })

  it('needs a when, and keeps timers to 5 minutes or more', () => {
    const { a } = make()
    expect(() => a.create({ projectId: 'p1', onReady: false, everyMinutes: null })).toThrow(/when it runs/)
    expect(a.create({ projectId: 'p1', onReady: false, everyMinutes: 1 }).everyMinutes).toBe(5)
  })

  const hasTmux = spawnSync('bash', ['-c', 'command -v tmux']).status === 0
  it.skipIf(hasTmux)('shows Claude’s steps as they happen, and ends as Claude did', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-run-'))
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin)
    // a stand-in for claude -p --output-format stream-json
    fs.writeFileSync(
      path.join(bin, 'claude'),
      `#!/bin/bash
echo '{"type":"system","subtype":"init","model":"opus","claude_code_version":"9.0"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Looking at the to-dos."},{"type":"tool_use","name":"mcp__reconnotes__list_tasks","input":{}}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","is_error":true,"content":"no such note"}]}}'
echo '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","unifiedWindows":{"five_hour":{"utilization":0.25,"resetsAt":1796958600,"status":"allowed"}}}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"Done: 1 to-do.","num_turns":3,"total_cost_usd":0.5,"usage":{"input_tokens":10,"output_tokens":2000,"cache_read_input_tokens":50000,"cache_creation_input_tokens":12000},"modelUsage":{"claude-sonnet-5-5":{}}}'
exit 4
`,
      { mode: 0o755 },
    )
    const script = runScript({ dir, command: claudeCommand('go', 'notes'), session: 'rn-site-auto-x', pull: true, title: 'Work – a test' })
    const r = spawnSync('bash', ['-c', script], { env: { ...process.env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` }, encoding: 'utf8' })
    expect(r.status).toBe(4)
    expect(r.stdout).toContain('▶ Work – a test')
    expect(r.stdout).toContain('Claude Code 9.0 · opus')
    expect(r.stdout).toContain('→ reconnotes: list_tasks')
    expect(r.stdout).toContain('✗ no such note')
    expect(r.stdout).toContain('Used: 12k tokens in (+50k from the cache), 2000 out, 3 turns')
    const used = takeUsage(r.stdout)
    expect(used.output.split('\n').pop()).toBe('✓ Done: 1 to-do.')
    expect(used.usage).toEqual({ model: 'claude-sonnet-5-5', turns: 3, input: 10, output: 2000, cacheRead: 50000, cacheWrite: 12000, costUsd: 0.5 })
    expect(limitsFrom(used.limits, 1)).toEqual({ at: 1, status: 'allowed', windows: [{ name: 'five_hour', utilization: 0.25, resetsAt: 1796958600, status: 'allowed' }] })
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('runs on the Claude model chosen', () => {
    expect(claudeCommand('x', 'notes', null, 'sonnet')).toBe(`claude --model 'sonnet' -p 'x' --allowedTools 'mcp__reconnotes'`)
    const { a } = make()
    expect(() => a.create({ projectId: 'p1', model: 'gpt' as never })).toThrow(/Opus, Sonnet or Haiku/)
    expect(a.create({ projectId: 'p1', model: 'haiku' }).model).toBe('haiku')
  })

  it('leaves output without a usage line as it was', () => {
    expect(takeUsage('just text\n✓ done')).toEqual({ output: 'just text\n✓ done' })
  })

  it('starts sessions with only the newest memory entries, cut between entries', () => {
    const md = '# p – memory\n\nIntro.\n\n## 2026-12-10\n\n' + Array.from({ length: 50 }, (_, i) => `- Entry ${i} ${'x'.repeat(80)}\n  more of ${i}`).join('\n')
    const out = recentMemory(md, 1000)
    expect(out.startsWith('# p – memory\n\nIntro.')).toBe(true)
    expect(out).toContain('older entries left out')
    expect(out).toContain('- Entry 49')
    expect(out).not.toContain('- Entry 1 ')
    expect(out.split('left out: read_note has them all)\n\n')[1].startsWith('- Entry')).toBe(true)
    expect(recentMemory('short', 1000)).toBe('short')
  })

  it('names the terminal tab each automation runs in', () => {
    expect(sessionLabel('Work on Ready for AI to-dos!')).toBe('auto-work-on-ready-for-ai-to-dos')
  })
})

describe('runs on your own model', () => {
  it('says where the run is (thinking, a tool) and keeps the steps in the output file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-fmt-'))
    fs.writeFileSync(path.join(dir, 'fmt.js'), FORMATTER)
    const lines = [
      { type: 'system', subtype: 'init', model: 'qwen3:8b', claude_code_version: '2' },
      { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Call list_tasks.' }, { type: 'tool_use', name: 'mcp__reconnotes__list_tasks', input: {} }] } },
    ]
    const r = spawnSync(process.execPath, [path.join(dir, 'fmt.js'), path.join(dir, 'u.json'), path.join(dir, 'out'), path.join(dir, 'state')], { input: lines.map((l) => JSON.stringify(l)).join('\n') + '\n', encoding: 'utf8' })
    expect(r.stdout).toContain('💭 Call list_tasks.')
    expect(fs.readFileSync(path.join(dir, 'out'), 'utf8')).toBe('Claude Code 2 · qwen3:8b\n💭 Call list_tasks.\n→ reconnotes: list_tasks {}\n')
    expect(fs.readFileSync(path.join(dir, 'state'), 'utf8')).toMatch(/^(Waiting for qwen3:8b|Thinking|Running reconnotes: list_tasks)/)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('spells out claim_task and complete_task with the to-do ids', () => {
    expect(localSteps([])).toBe('')
    const s = localSteps([{ ref: 'n1:a1', text: 'Check if we’re pushed' }])
    expect(s).toContain('task "n1:a1": Check if we’re pushed')
    expect(s).toMatch(/claim_task.*complete_task/s)
  })

  it('finds the final answer', () => {
    expect(finalAnswer('→ Bash git status\n\nAll pushed.\n\nUsed: 1k\n\n✓ All pushed.\nClean tree.')).toBe('All pushed.\nClean tree.')
    expect(finalAnswer('→ Bash x\n\n✓ success')).toBe('')
    expect(finalAnswer('✗ error_max_turns')).toBe('')
  })
})
