import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WORKSPACE_DOC, createFolder, createNote, getContent, getNotes, listFolders, noteDocName, readNote } from '@reconnotes/core'
import { loadConfig } from '../src/config'
import { createApp, type App } from '../src/app'
import { NOTHING_RAN, claimsAction, parseTaskReply } from '../src/yourAi'

const TOKEN = 'test-token-0123456789abcdef'
let app: App
let base: string
let dir: string
let ollama: http.Server
const prompts: string[] = []
/** the fake model's answer to a prompt */
const answer = (p: string) => {
  if (/handed you this to-do/.test(p)) {
    // the to-do itself (the note around it comes later in the prompt)
    const item = /^- \[ \] (.*)$/m.exec(p)?.[1] ?? ''
    if (/packing list/i.test(item)) return 'SUMMARY: Made a packing list for the camping trip.\n\n## Packing list\n- Tent\n- Stove\n- Sleeping bags'
    if (/email the boss/i.test(item)) return 'QUESTION: Which boss – Dana or Lee?'
    if (/fix the roof/i.test(item)) return 'CANNOT: Someone has to get up on the roof.'
    return 'SUMMARY: Done.'
  }
  if (/List every person/.test(p)) return '- Dana (lead)\n- Lee (design)'
  return 'The launch is on Friday [1].'
}
const F = { trip: 'folderyouraitrip', work: 'folderyouraiwork' }

const para = (t: string) => {
  const p = new Y.XmlElement('paragraph')
  p.insert(0, [new Y.XmlText(t)])
  return p
}
const todo = (text: string, ai?: Record<string, string>) => {
  const item = new Y.XmlElement('taskItem')
  item.setAttribute('checked', false as unknown as string)
  for (const [k, v] of Object.entries(ai ?? {})) item.setAttribute(k, v)
  item.insert(0, [para(text)])
  return item
}
async function addNote(id: string, folderId: string | null, title: string, body: Y.XmlElement[] = []) {
  await app.sync.change(WORKSPACE_DOC, (ws) => void createNote(ws, { id, title, folderId }))
  await app.sync.change(noteDocName(id), (doc) => getContent(doc).insert(0, [para(title), ...body]))
}
const items = (noteId: string) => {
  const out: Record<string, Record<string, unknown>> = {}
  const walk = (el: Y.XmlElement | Y.XmlFragment) => {
    for (const c of el.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue
      if (c.nodeName === 'taskItem' && c.getAttribute('aiId')) out[c.getAttribute('aiId') as string] = { ...c.getAttributes(), text: c.toArray().map((p) => (p as Y.XmlElement).toString()).join('|') }
      walk(c)
    }
  }
  walk(getContent(app.sync.getDoc(noteDocName(noteId))!))
  return out
}
/** wait for a condition (the job queue runs in the background) */
const until = async (ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out')
    app.sync.hocuspocus.flushPendingStores()
    await new Promise((r) => setTimeout(r, 50))
  }
}

beforeAll(async () => {
  ollama = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const json = JSON.parse(body || '{}')
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ capabilities: ['completion'] }))
    }
    const prompt: string = req.url === '/api/generate' ? json.prompt : (json.messages?.map((m: { content: string }) => m.content).join('\n') ?? '')
    prompts.push(prompt)
    const content = answer(prompt)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(req.url === '/api/generate' ? { response: content, done_reason: 'stop', eval_count: 5 } : { message: { role: 'assistant', content }, done_reason: 'stop', eval_count: 5 }))
  })
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', () => r()))
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-yourai-'))
  app = createApp(loadConfig({ RECON_TOKEN: TOKEN, RECON_DATA_DIR: dir, RECON_AUTO_HANDWRITING: 'false' }), { backups: false })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const agent = app.ai.agents.save({ name: 'Local', kind: 'ollama', baseUrl: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`, model: 'qwen3:8b' })
  app.ai.agents.updateSettings({ routing: { ...app.ai.agents.settings().routing, compile: [agent.id], ask: [agent.id] } })
  await app.sync.change(WORKSPACE_DOC, (ws) => {
    createFolder(ws, { id: F.trip, name: 'Trips' })
    createFolder(ws, { id: F.work, name: 'Work' })
  })
  await addNote('noteyouraiplan01', F.work, 'Launch plan', [para('The launch is on Friday. Dana leads, Lee designs.')])
})

afterAll(async () => {
  await app.close()
  ollama.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

const api = async (method: string, p: string, body?: unknown) => {
  const res = await fetch(base + p, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, body: await res.json().catch(() => null) }
}
let nextId = 1
const rpc = async (key: string, method: string, params?: unknown) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  })
  return (await res.json()) as { result?: { content: { text?: string }[]; isError?: boolean; tools?: { name: string }[]; instructions?: string }; error?: unknown }
}
const tool = async (key: string, name: string, args: Record<string, unknown> = {}) => (await rpc(key, 'tools/call', { name, arguments: args })).result!
const text = (r: { content: { text?: string }[] }) => r.content.map((c) => c.text ?? '').join('\n')

describe('reading your AI’s reply to a to-do', () => {
  it('a summary line and a result', () => {
    expect(parseTaskReply('SUMMARY: Made a list.\n\n- a\n- b')).toEqual({ status: 'done', words: 'Made a list.', details: '- a\n- b' })
    expect(parseTaskReply('**Summary:** Looked it up.')).toEqual({ status: 'done', words: 'Looked it up.', details: '' })
  })
  it('a short answer goes with the summary; no summary line: the first sentence', () => {
    expect(parseTaskReply('SUMMARY: The code is 4411.\n\nIt was in the March note.')).toEqual({ status: 'done', words: 'The code is 4411. It was in the March note.', details: '' })
    expect(parseTaskReply('<think>hmm</think>Here is the plan. First…\n\n1. Book\n2. Pack')).toMatchObject({ status: 'done', words: 'Here is the plan.' })
  })
  it('a question, or can’t be done', () => {
    expect(parseTaskReply('QUESTION: Which one?')).toEqual({ status: 'question', words: 'Which one?', details: '' })
    expect(parseTaskReply('CANNOT: Needs a person.')).toEqual({ status: 'dropped', words: 'Needs a person.', details: '' })
  })
  it('says so when it claims to have run something it can’t', () => {
    expect(parseTaskReply('SUMMARY: Committed, pushed, and merged to main.').words).toBe(`${NOTHING_RAN} Committed, pushed, and merged to main.`)
    expect(parseTaskReply('SUMMARY: Done.\n\nI have committed and pushed your changes.').words.startsWith(NOTHING_RAN)).toBe(true)
    expect(parseTaskReply('SUMMARY: Your changes have been pushed to GitHub.').words.startsWith(NOTHING_RAN)).toBe(true)
    // steps for the user, or a commit message to use, are fine
    expect(parseTaskReply('SUMMARY: Steps for you: commit and push.\n\n```\ngit commit -am "x"\ngit push\n```').words).toBe('Steps for you: commit and push.')
    expect(parseTaskReply('SUMMARY: A commit message for the menu work.').words).toBe('A commit message for the menu work.')
    expect(claimsAction('Run git push once you have committed.')).toBe(false)
  })
})

describe('to-dos for your AI', () => {
  beforeAll(async () => {
    const list = new Y.XmlElement('taskList')
    list.insert(0, [
      todo('Make a packing list for the camping trip', { aiId: 'yourai000001', aiStatus: 'ready', aiFor: 'your-ai' }),
      todo('Email the boss about Friday', { aiId: 'yourai000002', aiStatus: 'ready', aiFor: 'your-ai' }),
      todo('Fix the roof', { aiId: 'yourai000003', aiStatus: 'ready', aiFor: 'your-ai' }),
      todo('For Claude', { aiId: 'yourai000004', aiStatus: 'ready' }),
    ])
    await addNote('noteyouraitrip01', F.trip, 'Camping', [list])
  })

  it('picks up the to-dos marked for it, does them and reports in the note', async () => {
    await until(() => items('noteyouraitrip01').yourai000001?.aiStatus === 'done')
    const done = items('noteyouraitrip01').yourai000001
    expect(done).toMatchObject({ aiStatus: 'done', aiBy: 'Your AI', checked: true })
    expect(done.text).toMatch(/✅ <italic>[^<]+:<\/italic> Made a packing list for the camping trip\./)
    expect(done.text).toContain('<notelink')
    // the result, as a note in the "AI results" folder inside the to-do's folder
    const notes = [...getNotes(app.sync.getDoc(WORKSPACE_DOC)!).entries()].map(([id, m]) => ({ ...readNote(m), id }))
    const result = notes.find((n) => n.title.startsWith('Result: Make a packing list'))!
    expect(listFolders(app.sync.getDoc(WORKSPACE_DOC)!).find((f) => f.id === result.folderId)).toMatchObject({ name: 'AI results', parentId: F.trip })
    expect(getContent(app.sync.getDoc(noteDocName(result.id))!).toString()).toContain('Sleeping bags')
    // what it was given: the to-do and its note
    expect(prompts.find((p) => /packing list/.test(p))).toContain('“Camping”')
  })

  it('asks when it needs to know more, and drops what it can’t do', async () => {
    await until(() => items('noteyouraitrip01').yourai000002?.aiStatus === 'question' && items('noteyouraitrip01').yourai000003?.aiStatus === 'dropped')
    expect(items('noteyouraitrip01').yourai000002.text).toMatch(/❓ <italic>[^<]+:<\/italic> Which boss – Dana or Lee\?/)
    expect(items('noteyouraitrip01').yourai000003.text).toMatch(/Dropped: <italic>[^<]+:<\/italic> Someone has to get up on the roof\./)
  })

  it('leaves to-dos meant for AI apps alone', () => {
    expect(items('noteyouraitrip01').yourai000004).toMatchObject({ aiStatus: 'ready' })
    expect(prompts.some((p) => /^- \[ \] (.*)$/m.exec(p)?.[1] === 'For Claude')).toBe(false)
  })

  it('AI apps see to-dos for your AI but can’t claim them', async () => {
    const key = (await api('POST', '/api/agent-keys', { name: 'Claude Code', all: true, tasks: true })).body.token
    const list = text(await tool(key, 'list_tasks', { status: 'all' }))
    expect(list).toContain('For Claude')
    expect(text(await tool(key, 'list_tasks'))).not.toContain('Make a packing list')
    // answered: ready for your AI again – an app can't take it meanwhile
    await app.sync.change(noteDocName('noteyouraitrip01'), (doc) => {
      const walk = (el: Y.XmlElement | Y.XmlFragment) => {
        for (const c of el.toArray()) if (c instanceof Y.XmlElement) (c.getAttribute('aiId') === 'yourai000002' ? c.setAttribute('aiStatus', 'ready') : walk(c))
      }
      walk(getContent(doc))
    })
    const refused = await tool(key, 'claim_task', { task: 'noteyouraitrip01:yourai000002' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain('for the user’s own AI')
    expect(text(await tool(key, 'claim_task', { task: 'noteyouraitrip01:yourai000004' }))).toContain('Claimed')
  })
})

describe('a to-do for your AI that comes after another', () => {
  it('waits until the one before it is ticked, then is done with its brief', async () => {
    const list = new Y.XmlElement('taskList')
    list.insert(0, [todo('Book the campsite', { aiId: 'youraifirst1' }), todo('Write the trip itinerary', { aiId: 'youraiafter1', aiStatus: 'ready', aiFor: 'your-ai', aiAfter: 'youraifirst1' })])
    await addNote('noteyouraigraph1', F.trip, 'Trip order', [list])
    await new Promise((r) => setTimeout(r, 600))
    app.sync.hocuspocus.flushPendingStores()
    expect(items('noteyouraigraph1').youraiafter1).toMatchObject({ aiStatus: 'ready' })
    expect(prompts.some((p) => /^- \[ \] Write the trip itinerary$/m.test(p))).toBe(false)
    // the user ticks the campsite: the itinerary is free, and your AI does it
    await app.sync.change(noteDocName('noteyouraigraph1'), (doc) => {
      const first = (getContent(doc).get(1) as Y.XmlElement).get(0) as Y.XmlElement
      first.setAttribute('checked', true as unknown as string)
    })
    await until(() => items('noteyouraigraph1').youraiafter1?.aiStatus === 'done', 12000)
    const prompt = prompts.find((p) => /^- \[ \] Write the trip itinerary$/m.test(p))!
    expect(prompt).toContain('It comes after: noteyouraigraph1:youraifirst1 “Book the campsite” – done')
  })
})

describe('AI apps and your AI (MCP)', () => {
  let key = ''
  let reader = ''
  beforeAll(async () => {
    key = (await api('POST', '/api/agent-keys', { name: 'Claude Desktop', folders: [F.work], tasks: true, askAi: true, aiWork: true, aiTasks: true })).body.token
    reader = (await api('POST', '/api/agent-keys', { name: 'Reader', folders: [F.work], askAi: true })).body.token
  })

  it('offers each app only the tools for your AI the user allowed it', async () => {
    const names = async (k: string) => (await rpc(k, 'tools/list')).result!.tools!.map((t) => t.name)
    expect(await names(key)).toEqual(expect.arrayContaining(['ask_home_ai', 'home_ai_work', 'home_ai_result', 'hand_to_home_ai']))
    expect(await names(reader)).toContain('ask_home_ai')
    expect(await names(reader)).not.toContain('home_ai_work')
    expect(await names(reader)).not.toContain('hand_to_home_ai')
    expect(text(await tool(reader, 'ask_home_ai', { question: 'a recipe', about: 'anything' }))).toContain('about their notes only')
    // an app not allowed any: none of them
    const none = (await api('POST', '/api/agent-keys', { name: 'Plain', folders: [F.work], tasks: true })).body.token
    expect((await names(none)).filter((n: string) => /home_ai/.test(n))).toEqual([])
    expect((await rpc(none, 'tools/call', { name: 'ask_home_ai', arguments: { question: 'x' } })).error).toBeTruthy()
    expect((await rpc(key, 'initialize', { protocolVersion: '2025-06-18' })).result!.instructions).toContain('ask_home_ai')
    expect((await rpc(none, 'initialize', { protocolVersion: '2025-06-18' })).result!.instructions).not.toContain('home_ai')
  })

  it('shows which of your agents count as your own network, and keeps settings', async () => {
    const r = await api('GET', '/api/agent-keys')
    expect(r.body.yourAi).toMatchObject({ available: true, settings: { ownOnly: true, perHour: 30 }, agents: [{ name: 'Local (qwen3:8b)', own: true }] })
    expect(r.body.keys.find((k: { name: string }) => k.name === 'Reader')).toMatchObject({ askAi: true, aiWork: false, aiTasks: false })
    expect((await api('PUT', '/api/ai-apps/settings', { perHour: 5000 })).body.settings.perHour).toBe(1000)
    await api('PUT', '/api/ai-apps/settings', { perHour: 30 })
  })

  it('only your own network: a cloud agent is never used for an app', async () => {
    const cloud = app.ai.agents.save({ name: 'Claude API', kind: 'anthropic', apiKey: 'sk-test', model: 'claude-x' })
    const before = app.ai.agents.settings().routing
    app.ai.agents.updateSettings({ routing: { ...before, ask: [cloud.id], compile: [] } })
    try {
      // no agent of its own on the network: the tools aren't offered
      expect((await rpc(key, 'tools/list')).result!.tools!.map((t) => t.name)).not.toContain('ask_home_ai')
      // with the local one behind the cloud one: only the local one answers
      app.ai.agents.updateSettings({ routing: { ...before, ask: [cloud.id, before.ask[0]], compile: [] } })
      const r = text(await tool(key, 'ask_home_ai', { question: 'When is the launch?' }))
      expect(r).toContain('(Local')
      // never even tried
      expect(app.ai.agents.viewOf(cloud.id)!.status.lastErrorAt).toBeNull()
    } finally {
      app.ai.agents.updateSettings({ routing: before })
      app.ai.agents.remove(cloud.id)
    }
  })

  it('an app gets only so many requests an hour', async () => {
    const limited = (await api('POST', '/api/agent-keys', { name: 'Busy', folders: [F.work], askAi: true })).body.token
    await api('PUT', '/api/ai-apps/settings', { perHour: 1 })
    try {
      expect(text(await tool(limited, 'ask_home_ai', { question: 'When is the launch?' }))).toContain('Friday')
      const second = await tool(limited, 'ask_home_ai', { question: 'And again?' })
      expect(second.isError).toBe(true)
      expect(text(second)).toContain('used its 1 requests')
    } finally {
      await api('PUT', '/api/ai-apps/settings', { perHour: 30 })
    }
  })

  it('asks your AI about the notes it may see, and gets the answer with its notes', async () => {
    const r = text(await tool(key, 'ask_home_ai', { question: 'When is the launch?' }))
    expect(r).toContain('The launch is on Friday')
    expect(r).toContain('answered by the user’s own AI')
    expect(r).toContain('Launch plan (id: noteyouraiplan01)')
    // only the folders the app may see
    expect(prompts.at(-1)).not.toContain('Camping')
  })

  it('hands your AI a text job, with a note read on the server', async () => {
    const r = text(await tool(key, 'home_ai_work', { instructions: 'List every person and their role', note: 'Launch plan' }))
    expect(r).toContain('Dana (lead)')
    expect(prompts.at(-1)).toContain('Dana leads, Lee designs.')
    expect((await tool(key, 'home_ai_work', { instructions: 'x', note: 'Camping' })).isError).toBe(true)
  })

  it('passes a task on to your AI', async () => {
    const list = new Y.XmlElement('taskList')
    list.insert(0, [todo('Make a packing list for the offsite', { aiId: 'yourai000010', aiStatus: 'ready' })])
    await addNote('noteyouraiwork01', F.work, 'Offsite', [list])
    const claimed = await tool(key, 'claim_task', { task: 'noteyouraiwork01:yourai000010' })
    expect(text(claimed)).toContain('Claimed')
    expect(text(await tool(key, 'hand_to_home_ai', { task: 'noteyouraiwork01:yourai000010' }))).toContain('Passed')
    await until(() => items('noteyouraiwork01').yourai000010?.aiStatus === 'done')
    expect(items('noteyouraiwork01').yourai000010).toMatchObject({ aiBy: 'Your AI', aiFor: 'your-ai' })
  })
})
