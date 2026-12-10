import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Automations, claudeCommand, runScript, sessionLabel } from '../src/automations'

function make(ready: string[][] = [], engines: { id: string; name: string; model: string; baseUrl: string }[] = [], gate?: Promise<void>) {
  const settings = new Map<string, unknown>()
  const commands: string[] = []
  const alerts: string[] = []
  let readyNow: string[] = []
  const a = new Automations({
    store: { getSetting: (k: string) => settings.get(k) ?? null, setSetting: (k: string, v: unknown) => settings.set(k, v) } as never,
    sync: {} as never,
    keys: {} as never,
    ssh: { exec: async (c: string) => (commands.push(c), await gate, { code: 0, stdout: 'Done: 1 to-do.', stderr: '' }) } as never,
    projects: { get: (id: string) => ({ id, name: 'Site', dir: '/home/sam/projects/site' }) } as never,
    notifier: { alert: (n: { title: string }) => alerts.push(n.title) } as never,
    ready: () => true,
    engines: () => engines,
  })
  a.readyTasks = () => readyNow
  const setReady = (r: string[]) => (readyNow = r)
  void ready
  return { a, commands, alerts, setReady, engines }
}
const settle = () => new Promise((r) => setTimeout(r, 10))

describe('automations', () => {
  it('builds the claude command for what it may do without asking', () => {
    expect(claudeCommand("it's", 'notes')).toBe(`claude -p 'it'\\''s' --allowedTools 'mcp__reconnotes'`)
    expect(claudeCommand('x', 'edit')).toContain('--permission-mode acceptEdits')
    expect(claudeCommand('x', 'all')).toContain('--dangerously-skip-permissions')
    // on your own model: Claude Code sent to Ollama's Anthropic-compatible API
    const local = claudeCommand('x', 'notes', { id: 'a', name: 'Ollama', model: 'qwen3-coder', baseUrl: 'http://127.0.0.1:11434' })
    expect(local).toBe(`ANTHROPIC_BASE_URL='http://127.0.0.1:11434' ANTHROPIC_AUTH_TOKEN=ollama ANTHROPIC_API_KEY= claude --model 'qwen3-coder' -p 'x' --allowedTools 'mcp__reconnotes'`)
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
echo '{"type":"result","subtype":"success","is_error":false,"result":"Done: 1 to-do."}'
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
    expect(r.stdout.trim().split('\n').pop()).toBe('✓ Done: 1 to-do.')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('names the terminal tab each automation runs in', () => {
    expect(sessionLabel('Work on Ready for AI to-dos!')).toBe('auto-work-on-ready-for-ai-to-dos')
  })
})
