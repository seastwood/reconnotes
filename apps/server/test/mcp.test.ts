import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WORKSPACE_DOC, createFolder, createNote, getContent, noteDocName, updateFolder } from '@reconnotes/core'
import { loadConfig } from '../src/config'
import { createApp, type App } from '../src/app'

const TOKEN = 'test-token-0123456789abcdef'
let app: App
let base: string
let dir: string
const F = { work: 'foldermcpwork001', site: 'foldermcpsite001', home: 'foldermcphome001', locked: 'foldermcplock001', inLocked: 'foldermcplockin1' }

const para = (t: string) => {
  const p = new Y.XmlElement('paragraph')
  p.insert(0, [new Y.XmlText(t)])
  return p
}

async function addNote(id: string, folderId: string | null, title: string, body: Y.XmlElement[] = []) {
  await app.sync.change(WORKSPACE_DOC, (ws) => void createNote(ws, { id, title, folderId }))
  await app.sync.change(noteDocName(id), (doc) => getContent(doc).insert(0, [para(title), ...body]))
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-mcp-'))
  app = createApp(loadConfig({ RECON_TOKEN: TOKEN, RECON_DATA_DIR: dir, RECON_AUTO_HANDWRITING: 'false' }), { backups: false })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await app.sync.change(WORKSPACE_DOC, (ws) => {
    createFolder(ws, { id: F.work, name: 'Work' })
    createFolder(ws, { id: F.site, name: 'Website', parentId: F.work })
    createFolder(ws, { id: F.home, name: 'Home' })
    createFolder(ws, { id: F.locked, name: 'Secret' })
    createFolder(ws, { id: F.inLocked, name: 'Inside', parentId: F.locked })
    updateFolder(ws, F.locked, { lock: { salt: '00', hash: 'ff', iter: 1 } })
  })
  // a bug list with a picture
  const png = fs.readFileSync(path.join(__dirname, '../../web/public/icon-180.png'))
  await fetch(`${base}/api/attachments/mcppicture000001`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'image/png', 'X-File-Name': 'screenshot.png' }, body: new Uint8Array(png) })
  const list = new Y.XmlElement('taskList')
  for (const [t, done] of [['login button broken', false], ['dark mode colours', true]] as const) {
    const item = new Y.XmlElement('taskItem')
    item.setAttribute('checked', done as unknown as string)
    item.insert(0, [para(t)])
    list.push([item])
  }
  const img = new Y.XmlElement('image')
  img.setAttribute('attachmentId', 'mcppicture000001')
  img.setAttribute('alt', 'Login screen')
  await addNote('notemcpbugs00001', F.site, 'Website bugs', [list, img])
  await addNote('notemcpwork00001', F.work, 'Work plan zebra')
  await addNote('notemcphome00001', F.home, 'Garden zebra')
  await addNote('notemcpsecret001', F.inLocked, 'Secret zebra')
  await addNote('notemcploose0001', null, 'Loose zebra')
  app.sync.hocuspocus.flushPendingStores()
  await new Promise((r) => setTimeout(r, 400))
})

afterAll(async () => {
  await app.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

const api = async (method: string, p: string, body?: unknown, token = TOKEN) => {
  const res = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, body: await res.json().catch(() => null) }
}
let nextId = 1
const rpc = async (key: string, method: string, params?: unknown) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const tool = async (key: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc(key, 'tools/call', { name, arguments: args })
  return r.body.result as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean }
}
const text = (r: { content: { text?: string }[] }) => r.content.map((c) => c.text ?? '').join('\n')

describe('MCP for AI apps', () => {
  let workKey = ''
  let allKey = ''

  it('makes keys for AI apps that choose folders', async () => {
    expect((await api('POST', '/api/agent-keys', { name: 'Nothing' })).status).toBe(400)
    const made = await api('POST', '/api/agent-keys', { name: 'Claude Code', folders: [F.work] })
    expect(made.status).toBe(201)
    workKey = made.body.token
    expect(workKey).toMatch(/^rna_/)
    expect(made.body.key).toMatchObject({ name: 'Claude Code', all: false, folders: [F.work] })
    allKey = (await api('POST', '/api/agent-keys', { name: 'Everything', all: true })).body.token
  })

  it('an AI app’s key opens nothing but /mcp, and the app’s keys don’t open /mcp', async () => {
    expect((await api('GET', '/api/auth/check', undefined, workKey)).status).toBe(401)
    expect((await rpc(TOKEN, 'initialize')).status).toBe(401)
    expect((await rpc('rna_nonsense', 'initialize')).status).toBe(401)
  })

  it('speaks MCP: initialize, tools/list, notifications', async () => {
    const init = await rpc(workKey, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.status).toBe(200)
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'reconnotes' }, capabilities: { tools: {} } })
    const note = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${workKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
    expect(note.status).toBe(202)
    const list = await rpc(workKey, 'tools/list')
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_folders', 'list_notes', 'search_notes', 'read_note', 'list_tasks'])
    expect((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${workKey}` } })).status).toBe(405)
  })

  it('refuses web pages from other sites', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${workKey}`, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })
    expect(res.status).toBe(403)
  })

  it('sees only its folders and what is inside them', async () => {
    const folders = text(await tool(workKey, 'list_folders'))
    expect(folders).toContain('Work (id: foldermcpwork001)')
    expect(folders).toContain('Work / Website')
    expect(folders).not.toContain('Home')
    const found = text(await tool(workKey, 'search_notes', { query: 'zebra' }))
    expect(found).toContain('Work plan zebra')
    expect(found).not.toContain('Garden')
    expect(found).not.toContain('Loose')
    expect((await tool(workKey, 'read_note', { note: 'notemcphome00001' })).isError).toBe(true)
  })

  it('with all notes: everything but password-protected folders', async () => {
    const found = text(await tool(allKey, 'search_notes', { query: 'zebra' }))
    for (const t of ['Work plan zebra', 'Garden zebra', 'Loose zebra']) expect(found).toContain(t)
    expect(found).not.toContain('Secret')
    expect(text(await tool(allKey, 'list_folders'))).not.toContain('Secret')
    expect((await tool(allKey, 'read_note', { note: 'notemcpsecret001' })).isError).toBe(true)
  })

  it('lists a folder’s notes, by name', async () => {
    const r = text(await tool(workKey, 'list_notes', { folder: 'website' }))
    expect(r).toContain('Website bugs (id: notemcpbugs00001) – Work / Website')
    expect(r).not.toContain('Work plan')
  })

  it('reads a whole note, by title, with its picture as an image', async () => {
    const r = await tool(workKey, 'read_note', { note: 'website bugs' })
    expect(r.isError).toBeFalsy()
    const md = r.content[0].text!
    expect(md).toContain('- [ ] login button broken')
    expect(md).toContain('- [x] dark mode colours')
    expect(md).toContain('![Login screen](#image-1)')
    expect(r.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(Buffer.from(r.content[1].data!, 'base64').subarray(1, 4).toString()).toBe('PNG')
    const noImages = await tool(workKey, 'read_note', { note: 'notemcpbugs00001', images: false })
    expect(noImages.content).toHaveLength(1)
  })

  it('a changed key sees what it’s given now; a switched-off key nothing', async () => {
    const id = (await api('GET', '/api/agent-keys')).body.keys.find((k: { name: string }) => k.name === 'Claude Code').id
    await api('PUT', `/api/agent-keys/${id}`, { folders: [F.home] })
    expect(text(await tool(workKey, 'search_notes', { query: 'zebra' }))).toContain('Garden zebra')
    const keys = (await api('POST', `/api/agent-keys/${id}/revoke`)).body.keys
    expect(keys.find((k: { id: string }) => k.id === id).revokedAt).toBeTruthy()
    expect(keys.find((k: { id: string }) => k.id === id).lastTool).toBe('search_notes')
    expect((await rpc(workKey, 'tools/list')).status).toBe(401)
    expect((await api('DELETE', `/api/agent-keys/${id}`)).status).toBe(200)
  })

  it('the stdio bridge carries messages to the server', async () => {
    const res = await fetch(`${base}/mcp/bridge.mjs`)
    const file = path.join(dir, 'bridge.mjs')
    fs.writeFileSync(file, await res.text())
    const child = spawn(process.execPath, [file, base, allKey])
    const lines: string[] = []
    let buf = ''
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) (lines.push(buf.slice(0, i)), (buf = buf.slice(i + 1)))
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_notes', arguments: { query: 'garden' } } }) + '\n')
    const start = Date.now()
    while (lines.length < 2 && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 20))
    child.kill()
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]).result.serverInfo.name).toBe('reconnotes')
    expect(JSON.parse(lines[1]).result.content[0].text).toContain('Garden zebra')
  })
})

describe('tasks for AI', () => {
  let worker = ''
  let other = ''
  let reader = ''
  const todo = (text: string, ai?: { id: string; status: string }) => {
    const item = new Y.XmlElement('taskItem')
    item.setAttribute('checked', false as unknown as string)
    if (ai) {
      item.setAttribute('aiId', ai.id)
      item.setAttribute('aiStatus', ai.status)
    }
    item.insert(0, [para(text)])
    return item
  }
  const items = () => {
    const out: Record<string, Record<string, unknown>> = {}
    const walk = (el: Y.XmlElement | Y.XmlFragment) => {
      for (const c of el.toArray()) {
        if (!(c instanceof Y.XmlElement)) continue
        if (c.nodeName === 'taskItem' && c.getAttribute('aiId')) out[c.getAttribute('aiId') as string] = { ...c.getAttributes(), text: c.toArray().map((p) => (p as Y.XmlElement).toString()).join('|') }
        walk(c)
      }
    }
    walk(getContent(app.sync.getDoc(noteDocName('notemcptasks0001'))!))
    return out
  }

  beforeAll(async () => {
    const list = new Y.XmlElement('taskList')
    list.insert(0, [todo('Fix the login button', { id: 'aitask0000001', status: 'ready' }), todo('Write release notes', { id: 'aitask0000002', status: 'ready' }), todo('Not for AI')])
    await addNote('notemcptasks0001', F.site, 'Sprint list', [list])
    worker = (await api('POST', '/api/agent-keys', { name: 'Claude Code', folders: [F.work], tasks: true })).body.token
    other = (await api('POST', '/api/agent-keys', { name: 'Home Ollama', all: true, tasks: true })).body.token
    reader = (await api('POST', '/api/agent-keys', { name: 'Reader', all: true })).body.token
  })

  it('only keys allowed to work on tasks get the tools that change them', async () => {
    const names = async (k: string) => (await rpc(k, 'tools/list')).body.result.tools.map((t: { name: string }) => t.name)
    expect(await names(worker)).toEqual(expect.arrayContaining(['list_tasks', 'claim_task', 'complete_task', 'drop_task', 'ask_user', 'update_task']))
    expect(await names(reader)).toContain('list_tasks')
    expect(await names(reader)).not.toContain('claim_task')
    expect((await rpc(reader, 'tools/call', { name: 'claim_task', arguments: { task: 'notemcptasks0001:aitask0000001' } })).body.error).toBeTruthy()
  })

  it('lists the to-dos marked Ready for AI, with ids; read_note shows them too', async () => {
    const r = text(await tool(worker, 'list_tasks'))
    expect(r).toContain('notemcptasks0001:aitask0000001 – Fix the login button')
    expect(r).toContain('Write release notes')
    expect(r).not.toContain('Not for AI')
    expect(text(await tool(worker, 'read_note', { note: 'Sprint list' }))).toContain('- [ ] Fix the login button  ⟨AI task notemcptasks0001:aitask0000001 · ready⟩')
  })

  it('a claim is one agent’s: shown in the note, refused to another', async () => {
    const c = await tool(worker, 'claim_task', { task: 'notemcptasks0001:aitask0000001' })
    expect(c.isError).toBeFalsy()
    expect(text(c)).toContain('- [ ] Fix the login button')
    expect(items().aitask0000001).toMatchObject({ aiStatus: 'working', aiBy: 'Claude Code' })
    const again = await tool(other, 'claim_task', { task: 'notemcptasks0001:aitask0000001' })
    expect(again.isError).toBe(true)
    expect(text(again)).toContain('Claude Code is working on this task')
    expect(text(await tool(other, 'list_tasks'))).not.toContain('Fix the login button')
    await tool(worker, 'update_task', { task: 'notemcptasks0001:aitask0000001', progress: 'Found it: a missing handler' })
    expect(items().aitask0000001.aiNote).toBe('Found it: a missing handler')
  })

  it('finishing ticks the item and writes the summary under it, with a result note', async () => {
    expect((await tool(other, 'complete_task', { task: 'notemcptasks0001:aitask0000001', summary: 'nope' })).isError).toBe(true)
    const done = await tool(worker, 'complete_task', { task: 'notemcptasks0001:aitask0000001', summary: 'Added the click handler.', details: '## What changed\n\n- `login.ts`: handler added' })
    expect(text(done)).toContain('Done')
    const it = items().aitask0000001
    expect(it).toMatchObject({ aiStatus: 'done', checked: true })
    expect(it.aiLease).toBeUndefined()
    expect(it.text).toContain('✅ Added the click handler.')
    expect(it.text).toContain('<notelink noteId=')
    const resultNote = [...app.sync.noteMeta().values()].find((n) => n.title.startsWith('Result: Fix the login button'))!
    expect(resultNote.folderId).toBe(F.site)
    expect(text(await tool(worker, 'read_note', { note: resultNote.id }))).toContain('login.ts')
    // the note as it was before is in its history
    const versions = (await api('GET', '/api/notes/notemcptasks0001/versions')).body
    expect(JSON.stringify(versions)).toContain('Before Claude Code wrote in it')
  })

  it('a question waits for the user; a dropped task says why', async () => {
    await tool(other, 'claim_task', { task: 'notemcptasks0001:aitask0000002' })
    await tool(other, 'ask_user', { task: 'notemcptasks0001:aitask0000002', question: 'For which version?' })
    expect(items().aitask0000002).toMatchObject({ aiStatus: 'question', aiBy: 'Home Ollama' })
    expect(items().aitask0000002.text).toContain('❓ For which version?')
    expect((await tool(other, 'claim_task', { task: 'notemcptasks0001:aitask0000002' })).isError).toBe(true)
    expect(text(await tool(other, 'list_tasks', { status: 'question' }))).toContain('Write release notes')
    // the user answers and makes it ready again (as the app does)
    await app.sync.change(noteDocName('notemcptasks0001'), (doc) => {
      const walk = (el: Y.XmlElement | Y.XmlFragment) => {
        for (const c of el.toArray()) if (c instanceof Y.XmlElement) (c.getAttribute('aiId') === 'aitask0000002' ? c.setAttribute('aiStatus', 'ready') : walk(c))
      }
      walk(getContent(doc))
    })
    await tool(other, 'claim_task', { task: 'notemcptasks0001:aitask0000002' })
    await tool(other, 'drop_task', { task: 'notemcptasks0001:aitask0000002', reason: 'Already written last week.' })
    expect(items().aitask0000002).toMatchObject({ aiStatus: 'dropped', checked: false })
    expect(items().aitask0000002.text).toContain('Dropped: Already written last week.')
  })

  it('a claim that ran out can be taken by another agent', async () => {
    await app.sync.change(noteDocName('notemcptasks0001'), (doc) => {
      const list = getContent(doc).toArray().find((c) => c instanceof Y.XmlElement && c.nodeName === 'taskList') as Y.XmlElement
      list.push([todo('Long job', { id: 'aitask0000003', status: 'ready' })])
    })
    await tool(worker, 'claim_task', { task: 'notemcptasks0001:aitask0000003' })
    await app.sync.change(noteDocName('notemcptasks0001'), (doc) => {
      const walk = (el: Y.XmlElement | Y.XmlFragment) => {
        for (const c of el.toArray()) if (c instanceof Y.XmlElement) (c.getAttribute('aiId') === 'aitask0000003' ? c.setAttribute('aiLease', (Date.now() - 1000) as unknown as string) : walk(c))
      }
      walk(getContent(doc))
    })
    expect(text(await tool(other, 'list_tasks'))).toContain('Claude Code stopped working on it')
    expect((await tool(other, 'claim_task', { task: 'notemcptasks0001:aitask0000003' })).isError).toBeFalsy()
    expect(items().aitask0000003).toMatchObject({ aiStatus: 'working', aiBy: 'Home Ollama' })
    expect((await tool(worker, 'complete_task', { task: 'notemcptasks0001:aitask0000003', summary: 'late' })).isError).toBe(true)
  })
})
