import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WORKSPACE_DOC, createNote, extractNote, getContent, noteDocName, noteToMarkdown, updateNote } from '@reconnotes/core'
import { loadConfig } from '../src/config'
import { createApp, type App } from '../src/app'
import { designModel, layoutIssues, partBoxes, sameScript, spreadRadial, dropProse, findModel, fixAssembly, fixParts, fixSweeps, fixTubes, dropEmptyBevel, readModel, modelsIn, scriptFrom, scriptPrompt, tidyScript, titleOf, withLine } from '../src/models3d'
import { listConversations } from '../src/askHistory'

describe('3D model pieces', () => {
  it('reads a local model’s words around the script as comments', async () => {
    expect(tidyScript('b = box(1,1,1) // base\n// top\nt = text3d("http://x")')).toBe('b = box(1,1,1) # base\n# top\nt = text3d("http://x")')
    // a stand-in for `sculta lint`: any line with ':' or '.' outside a comment stops it
    const lint = async (s: string) => {
      const i = s.split('\n').findIndex((l) => !l.trim().startsWith('#') && /[:.]/.test(l))
      return i < 0 ? { ok: true, messages: 'OK' } : { ok: false, messages: `ERR: line ${i + 1}: unexpected character ':'` }
    }
    expect(await dropProse('Here is the model:\nb = box(80,60,5)\n\n1. **Base**: 80 mm wide\nThis makes a stand.', lint)).toBe(
      '# Here is the model:\nb = box(80,60,5)\n\n# 1. **Base**: 80 mm wide\n# This makes a stand.',
    )
    // real code that's wrong stays, for the AI to fix
    expect(await dropProse('for i in range(3):\n  b = box(1,1,1)', lint)).toBe('for i in range(3):\n  b = box(1,1,1)')
    expect(withLine("ERR: line 2: unexpected character ':'", 'a = 1\nb = box(w: 1)')).toContain('Line 2 is:\nb = box(w: 1)')
    // a name used before it's made: the names there are, and how to make it
    const u = withLine("ERR: line 4: unknown identifier 'chair'", 'units("mm")\nseat = box(1,1,1)\n_leg = cyl(1,1)\nchair | add(seat)')
    expect(u).toContain('the names made before that line are: seat, _leg')
    expect(u).toContain('chair = seat | add(_leg)')
    // the spec's placeholders, and a material on a line of its own
    expect(withLine("ERR: line 2: unknown identifier 'edges'", 'units("mm")\na = box(1,1,1) | bevel(edges, 2)')).toContain('bevel(all, 2)')
    expect(withLine("ERR: line 2: pipe into 'mat': expected mesh", 'units("mm")\nc = (0.5,0.3,0.1) | mat("wood")')).toContain('go at the end of the line that makes it')
  })

  it('reads bevel(edges, …) as bevel(all, …), unless the script names something edges', () => {
    expect(tidyScript('a = box(1,1,1) | bevel(edges, 2) | bevel( edges )')).toBe('a = box(1,1,1) | bevel(all, 2) | bevel(all)')
    expect(tidyScript('edges = 3\na = box(1,1,1) | bevel(edges, 2)')).toBe('edges = 3\na = box(1,1,1) | bevel(edges, 2)')
  })


  it('takes the script out of an AI’s answer', () => {
    expect(scriptFrom('Here you go:\n```sculta\nbox 40 30 20 | bevel 2\n```\nEnjoy')).toBe('box 40 30 20 | bevel 2')
    expect(scriptFrom('<think>hmm</think>box 1 1 1')).toBe('box 1 1 1')
  })
  it('takes the script out of loosely fenced answers from local models', () => {
    expect(scriptFrom('```sculta\r\nbox 1 1 1\r\n```\r\n')).toBe('box 1 1 1')
    expect(scriptFrom('```Sculta Pipe\nbox 1 1 1\n```')).toBe('box 1 1 1')
    expect(scriptFrom('```sculta\nbox 1 1 1 | bevel 1\n')).toBe('box 1 1 1 | bevel 1')
    expect(scriptFrom('```sculta box 2 2 2```')).toBe('box 2 2 2')
    expect(scriptFrom('`box 3 3 3`')).toBe('box 3 3 3')
    expect(scriptFrom('<think>try ```sculta\nbox 9\n```</think>\n```sculta\nbox 4 4 4\n```')).toBe('box 4 4 4')
    expect(scriptFrom('<think>never closed ```x\nbox 9')).toBe('')
    expect(scriptFrom('Here:\n```\nbox 5 5 5\n```\nand ```sculta\nbox 6 6 6\n```')).toBe('box 6 6 6')
    expect(scriptFrom('box 7 7 7\n```')).toBe('box 7 7 7')
  })
  it('asks for a change to the script there is, and passes on what Sculta said', () => {
    const p = scriptPrompt('SPEC', 'make it taller', 'box 10 10 10', { script: 'box 10 10 99 |', messages: 'line 1: dangling |' })
    expect(p).toContain('SPEC')
    expect(p).toContain('box 10 10 10')
    expect(p).toContain('make it taller')
    expect(p).toContain('dangling |')
    // a new model gets an example that builds and the rules small models miss
    const n = scriptPrompt('SPEC', 'a curvy chair', '')
    expect(n).toContain('units("mm")')
    expect(n).toContain('only use a name after the line that makes it')
    expect(p).not.toContain('An example that builds')
  })
})

describe('3D parts small models get wrong', () => {
  it('makes a path piped into a change a tube along it', () => {
    expect(fixParts('c = bezier([(0,0,0),(0,0,300)])\nleg = c | move(1,0,0)')).toBe('c = bezier([(0,0,0),(0,0,300)])\nleg = tube(c, r=10) | move(1,0,0)')
    expect(fixParts('b = bezier([(0,0,0),(0,0,30)]) | mat("wood")')).toBe('b = tube(bezier([(0,0,0),(0,0,30)]), r=1) | mat("wood")')
    expect(fixParts('c = bezier([(0,0,0),(0,0,300)])\ns = box(1,1,1) | add(c)')).toContain('| add(tube(c, r=10))')
    // a path where one belongs is left alone
    expect(fixParts('c = bezier([(0,0,0),(0,0,300)])\nleg = tube(c, r=4)')).toBe('c = bezier([(0,0,0),(0,0,300)])\nleg = tube(c, r=4)')
  })
  it('turns a list of shapes into parts, and changes to it into changes to each', () => {
    const s = fixParts('legs = [cyl(15,450) | move(i*100,0,0) for i in range(2)]\nlegs = legs | move(0,0,5)\nchair = seat | add(legs)')
    expect(s.split('\n')).toEqual(['legs_0 = cyl(15,450) | move(0*100,0,0)', 'legs_1 = cyl(15,450) | move(1*100,0,0)', 'legs_0 = legs_0 | move(0,0,5)', 'legs_1 = legs_1 | move(0,0,5)', 'chair = seat | add(legs_0) | add(legs_1)'])
    expect(fixParts('f = [seat, rail] | move(0,0,1)')).toBe('f = seat | add(rail) | move(0,0,1)')
    // a list of points stays a list
    const pts = 'pts = [(cos(i*60)*50, sin(i*60)*50, 0) for i in range(6)]'
    expect(fixParts(pts)).toBe(pts)
  })
  it('says what was piped in when it is not a part', () => {
    expect(withLine("ERR: line 2: pipe into 'move': expected mesh", 'h = 450\nseat = h | move(0,0,1)')).toContain("'h' is `450`, which isn't a part")
  })
})

describe('3D models in a note', () => {
  const TOKEN = 'test-token-0123456789abcdef'
  let app: App
  let base: string
  let dir: string
  const NOTE = 'notemodel3d00001'

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-3d-'))
    // a stand-in for Sculta: writes the files it's asked for (or fails on "broken")
    const fake = path.join(dir, 'fake-sculta.sh')
    fs.writeFileSync(
      fake,
      `#!/bin/bash
if [ "$1" = spec ]; then echo "Sculta-Pipe: box W D H | bevel R"; exit 0; fi
shift
script="\${@: -1}"
grep -q broken "$script" && { echo "line 1: unknown op broken" >&2; exit 2; }
while [ $# -gt 1 ]; do
  case "$1" in --out|--render) printf 'model:%s' "$(cat "$script")" > "$2"; shift 2;; *) shift;; esac
done
`,
      { mode: 0o755 },
    )
    process.env.RECON_SCULTA = fake
    app = createApp(loadConfig({ RECON_TOKEN: TOKEN, RECON_DATA_DIR: dir, RECON_AUTO_HANDWRITING: 'false' }), { backups: false })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    await app.sync.change(WORKSPACE_DOC, (ws) => void createNote(ws, { id: NOTE, title: 'Stand' }))
    await app.sync.change(noteDocName(NOTE), (d) => {
      const el = new Y.XmlElement('model3d')
      for (const [k, v] of Object.entries({ modelId: 'model0000000001', title: 'Phone stand', script: '', glb: '', png: '', status: '', error: '', versions: '[]' })) el.setAttribute(k, v)
      getContent(d).insert(0, [el])
    })
  })
  afterAll(async () => {
    delete process.env.RECON_SCULTA
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const call = (p: string, body: unknown) =>
    fetch(base + p, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const model = () => readModel(findModel(app.sync.getDoc(noteDocName(NOTE))!, 'model0000000001')!)
  const settled = async () => {
    for (let i = 0; i < 100 && ['working', ''].includes(model().status) && !model().glb; i++) await new Promise((r) => setTimeout(r, 50))
    for (let i = 0; i < 100 && model().status === 'working'; i++) await new Promise((r) => setTimeout(r, 50))
  }

  it('builds a script given by hand: the model, its picture and a version, in the note', async () => {
    expect((await call('/api/models3d/change', { noteId: NOTE, modelId: 'model0000000001', script: 'box 70 60 8' })).status).toBe(202)
    await settled()
    const m = model()
    expect(m).toMatchObject({ script: 'box 70 60 8', status: '', error: '' })
    expect(fs.readFileSync(app.store.blobPath(m.glb!), 'utf8')).toBe('model:box 70 60 8')
    expect(m.png).toBeTruthy()
    expect(m.versions).toHaveLength(1)
    // what AIs (and Markdown exports) see: its picture and its script
    const md = noteToMarkdown(app.sync.getDoc(noteDocName(NOTE))!)
    expect(md).toContain('3D model: Phone stand')
    expect(md).toContain('```sculta\nbox 70 60 8\n```')
  })

  it('stays itself through AI edits, goes along offline, and is found by its name', () => {
    const doc = app.sync.getDoc(noteDocName(NOTE))!
    const md = noteToMarkdown(doc, { attachmentPlaceholder: (kind, id) => `⟦${kind.toUpperCase()}:${id}⟧` })
    expect(md).toContain('⟦MODEL3D:model0000000001⟧')
    expect(md).not.toContain('```sculta')
    const n = extractNote(doc)
    expect(n.attachments).toEqual(expect.arrayContaining([model().glb, model().png]))
    expect(n.text).toContain('Phone stand')
  })

  it('says what went wrong when Sculta can’t build it, and keeps the version there was', async () => {
    await call('/api/models3d/change', { noteId: NOTE, modelId: 'model0000000001', script: 'broken' })
    for (let i = 0; i < 100 && model().status !== 'error'; i++) await new Promise((r) => setTimeout(r, 50))
    expect(model()).toMatchObject({ status: 'error', script: 'box 70 60 8' })
    expect(model().error).toContain('unknown op broken')
    expect(model().versions).toHaveLength(1)
  })

  it('leaves a read-only note alone', async () => {
    await app.sync.change(WORKSPACE_DOC, (ws) => updateNote(ws, NOTE, { readOnly: true }))
    expect((await call('/api/models3d/change', { noteId: NOTE, modelId: 'model0000000001', script: 'box 1 1 1' })).status).toBe(409)
    await app.sync.change(WORKSPACE_DOC, (ws) => updateNote(ws, NOTE, { readOnly: false }))
  })

  it('gives the model as a file to print', async () => {
    const r = await call('/api/models3d/export', { script: 'box 1 2 3', format: 'stl', name: 'Phone stand' })
    expect(r.status).toBe(200)
    expect(r.headers.get('content-disposition')).toContain('Phone stand.stl')
    expect(await r.text()).toBe('model:box 1 2 3')
  })

  it('is made by the AI picked under “Made by”', async () => {
    const r = await fetch(`${base}/api/models3d/makers`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const { makers } = (await r.json()) as { makers: { id: string }[] }
    // no terminal set up here: Claude on your plan isn't offered
    expect(makers.some((m) => m.id === 'claude')).toBe(false)
    expect((await call('/api/models3d/change', { noteId: NOTE, modelId: 'model0000000001', request: 'taller', maker: '../x' })).status).toBe(400)
    // an agent that's gone: said, not some other AI used instead
    expect((await call('/api/models3d/change', { noteId: NOTE, modelId: 'model0000000001', request: 'taller', maker: 'goneagent0000001' })).status).toBe(202)
    for (let i = 0; i < 100 && model().status !== 'error'; i++) await new Promise((r) => setTimeout(r, 50))
    expect(model().error).toContain('gone or switched off')
  })

  it('is made to look like the pictures given: described for the AI that writes it', async () => {
    const pic = 'refpicture000001'
    app.store.putAttachment({ id: pic, mime: 'image/png', name: 'chair.png', size: 3, created_at: Date.now() }, Buffer.from('png'), 'skipped')
    const ai = app.ai as unknown as Record<string, unknown>
    const was = { describe: ai.describeForModel, write: ai.writeCode }
    const seen: { mime: string }[][] = []
    const prompts: string[] = []
    ai.describeForModel = async (pics: { mime: string }[]) => (seen.push(pics), { text: 'A chair with a tall curved back on four splayed legs.', agent: 'Pictures' })
    ai.writeCode = async (prompt: string) => (prompts.push(prompt), { text: '```sculta\nbox 10 10 10\n```', agent: 'Coder' })
    try {
      const before = model().versions.length
      expect((await call('/api/models3d/change', { noteId: NOTE, modelId: 'model0000000001', request: 'make it like this', refs: [pic, '../bad'] })).status).toBe(202)
      for (let i = 0; i < 100 && model().versions.length === before; i++) await new Promise((r) => setTimeout(r, 50))
      expect(seen).toEqual([[expect.objectContaining({ mime: 'image/png' })]])
      expect(prompts[0]).toContain('A chair with a tall curved back')
      expect(model().versions.at(-1)).toMatchObject({ request: 'make it like this', refs: [pic], by: 'Coder' })
      // a picture the server hasn't got yet: said
      await call('/api/models3d/change', { noteId: NOTE, modelId: 'model0000000001', request: 'again', refs: ['notuploaded00001'] })
      for (let i = 0; i < 100 && model().status !== 'error'; i++) await new Promise((r) => setTimeout(r, 50))
      expect(model().error).toContain('hasn’t reached the server')
    } finally {
      ai.describeForModel = was.describe
      ai.writeCode = was.write
    }
  })

  it('is made in the chat when asked there, and goes in a note only when added', async () => {
    const ai = app.ai as unknown as Record<string, unknown>
    const was = ai.writeCode
    ai.writeCode = async () => ({ text: '```sculta\nbox 20 20 20\n```', agent: 'Coder' })
    try {
      const before = modelsIn(app.sync.getDoc(noteDocName(NOTE))!).length
      const r = await call('/api/models3d/add', { request: 'make a 3D model of a dice tray', chat: { question: 'make a 3D model of a dice tray', notes: [NOTE], folders: [] } })
      expect(r.status).toBe(202)
      const { jobId } = (await r.json()) as { jobId: string }
      for (let i = 0; i < 100 && app.jobs.get(jobId)?.status !== 'done'; i++) await new Promise((res) => setTimeout(res, 50))
      expect(app.jobs.get(jobId)?.status).toBe('done')
      // nothing went in the note: the model is in the chat
      expect(modelsIn(app.sync.getDoc(noteDocName(NOTE))!)).toHaveLength(before)
      const turn = listConversations(app.store, `note:${NOTE}`).find((c) => c.id === jobId)!.turns[0]
      expect(turn.model).toMatchObject({ job: jobId, title: 'Dice tray', script: 'box 20 20 20' })
      expect(fs.readFileSync(app.store.blobPath(turn.model!.glb), 'utf8')).toBe('model:box 20 20 20')
      // "Add to this note": as it was built
      const p = await call('/api/models3d/place', { chat: jobId, job: jobId, noteId: NOTE })
      expect(p.status).toBe(200)
      const models = modelsIn(app.sync.getDoc(noteDocName(NOTE))!)
      expect(models).toHaveLength(before + 1)
      expect(models.at(-1)).toMatchObject({ title: 'Dice tray', script: 'box 20 20 20', glb: turn.model!.glb, status: '' })
      expect(listConversations(app.store, `note:${NOTE}`).find((c) => c.id === jobId)!.turns[0].model?.placed).toEqual([NOTE])
      expect((await call('/api/models3d/place', { chat: jobId, job: 'nosuchjob0000001', noteId: NOTE })).status).toBe(404)
    } finally {
      ai.writeCode = was
    }
  })

  it('designs a new model first, and keeps the design’s own script when what the AI writes from it doesn’t build', async () => {
    const ai = app.ai as unknown as Record<string, unknown>
    const was = ai.writeCode
    const prompts: string[] = []
    const plan = { looks_like: 'A drive base on wheels.', parts: [{ name: 'base', shape: 'box', size: [600, 600, 60], at: [0, 0, 50] }, { name: 'wheel', shape: 'cylinder-x', size: [40, 100, 100], at: [-300, 0, 0] }] }
    ai.writeCode = async (p: string) => (prompts.push(p), { text: prompts.length === 1 ? JSON.stringify(plan) : '```sculta\nbroken\n```', agent: 'Coder' })
    try {
      const history = [{ question: 'what does an FRC robot look like?', answer: 'A drive base with bumpers and mechanisms.', sources: [] }]
      const r = await call('/api/models3d/add', { request: 'now build one as a 3D model', chat: { question: 'now build one as a 3D model', thread: 'chatthread000001', history, notes: [NOTE], folders: [] } })
      const { jobId } = (await r.json()) as { jobId: string }
      for (let i = 0; i < 200 && !['done', 'failed'].includes(String(app.jobs.get(jobId)?.status)); i++) await new Promise((res) => setTimeout(res, 50))
      expect(app.jobs.get(jobId)?.status).toBe('done')
      // the chat so far went to the designer, and the design to the one writing the script
      expect(prompts[0]).toContain('what does an FRC robot look like?')
      // a competition robot: the code made its drive base (the AI's own base and wheels went)
      expect(prompts[0]).toContain('The drive base is already designed')
      expect(prompts[1]).toContain('drive_base = box(508, 584, 50')
      const model = (app.jobs.get(jobId)!.result as { model: { script: string } }).model
      expect(model.script).toContain('wheel_front_left = cyl(76, 38, segs=48, axis=x')
      expect(model.script).not.toContain('\nbase = ')
    } finally {
      ai.writeCode = was
    }
  })

  it('leaves a command of your own (RECON_SCULTA) alone', async () => {
    const r = await fetch(`${base}/api/addons`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect((await r.json()).sculta).toMatchObject({ custom: true, installed: null })
  })
})

describe('def before a plain name', () => {
  it('is dropped, so Sculta reads it as a name', () => {
    expect(tidyScript('def seat = box(400, 400, 30)\n  let back = box(1,1,1)\ndef leg(x=0) = cyl(15, 450)')).toBe('seat = box(400, 400, 30)\n  back = box(1,1,1)\ndef leg(x=0) = cyl(15, 450)')
  })
  it('gets a hint when it’s left', () => {
    expect(withLine("ERR: line 1: expected '(', got '='", 'def f = 1')).toContain('def is only for a function with parameters')
  })
})

describe('fixTubes', () => {
  it('turns `| at=(…)` used as a step into move', () => {
    expect(fixTubes('seat = box(480, 280, 60) | bevel(all, 10) | at=(0,-50,0)')).toBe('seat = box(480, 280, 60) | bevel(all, 10) | move(0,-50,0)')
  })
  it('makes move/rot/scale keywords positional', () => {
    expect(fixTubes('a = leg1 | move(x=-250,y=0,z=0) | rot(z=15) | scale(z=2)')).toBe('a = leg1 | move(-250, 0, 0) | rot(0, 0, 15) | scale(1, 1, 2)')
  })
  it('moves r= out of the path and closes tube before the changes (qwen3:8b)', () => {
    expect(fixTubes('leg = tube(bezier([(0,0,0),(30,0,80)], r=15) | radial(2, r=0)) | mat("m")')).toBe('leg = tube(bezier([(0,0,0),(30,0,80)]), r=15) | radial(2, r=0) | mat("m")')
  })
  it('closes a tube that is never closed, with a radius that suits the path', () => {
    expect(fixTubes('arm = tube(bezier([(0,0,0),(60,0,80)], segs=32) | mat("m", color=(1,1,1))')).toBe('arm = tube(bezier([(0,0,0),(60,0,80)], segs=32), r=3.3) | mat("m", color=(1,1,1))')
  })
  it('gives a tube without r= a radius, and leaves right ones alone', () => {
    expect(fixTubes('e = tube(bezier([(0,0,0),(60,0,80)]))')).toBe('e = tube(bezier([(0,0,0),(60,0,80)]), r=3.3)')
    const ok = 'a = tube(bezier([(0,0,0),(1,2,3)]), r=4) | move(1,2,3)\nb = box(1, 2, 3, at=(1,2,3))'
    expect(fixTubes(ok)).toBe(ok)
  })
})

describe('dropEmptyBevel', () => {
  it('takes off the bevel Sculta found no edges for', () => {
    const s = 'units("mm")\nstand = box(80, 20, 60)\nsupport = cyl(10, 40, z0=30) | bevel(vertical, 4) | mat("metal")'
    expect(dropEmptyBevel(s, 'ERR: line 3: | bevel(): bevel: edge selector matched 0 edges')).toBe('units("mm")\nstand = box(80, 20, 60)\nsupport = cyl(10, 40, z0=30) | mat("metal")')
    expect(dropEmptyBevel(s, 'ERR: line 3: something else')).toBeNull()
  })
})

describe('fixSweeps', () => {
  const sq = '[(-5,-5),(5,-5),(5,5),(-5,5)]'
  const path = 'bezier([(0,0,0),(0,50,100),(0,0,200)])'
  it('leaves a right sweep alone', () => {
    expect(fixSweeps(`a = sweep(${sq}, ${path}, twist=10)`)).toBe(`a = sweep(${sq}, ${path}, twist=10)`)
  })
  it('swaps the path and the profile', () => {
    expect(fixSweeps(`a = sweep(${path}, ${sq}) | move(1,0,0)`)).toBe(`a = sweep(${sq}, ${path}) | move(1,0,0)`)
    expect(fixSweeps(`p = ${path}\ns = ${sq}\na = sweep(p, s)`)).toBe(`p = ${path}\ns = ${sq}\na = sweep(s, p)`)
  })
  it('drops z from a 3D profile', () => {
    expect(fixSweeps(`a = sweep([(0,0,0),(10,0,0),(10,10,0)], ${path})`)).toBe(`a = sweep([(0, 0),(10, 0),(10, 10)], ${path})`)
  })
  it('makes circle() a round profile, and sweep(path, r=) a tube', () => {
    expect(fixSweeps(`a = sweep(circle(8), ${path})`)).toBe(`a = sweep([(8*cos(i*pi/12), 8*sin(i*pi/12)) for i in range(24)], ${path})`)
    expect(fixSweeps(`a = sweep(${path}, r=6) | mat("wood")`)).toBe(`a = tube(${path}, r=6) | mat("wood")`)
  })
})


describe('fixAssembly', () => {
  const parts = 'seat = box(400,400,30)\nlegs = tube([(0,0,0),(0,0,400)], r=14) | radial(4, r=200)\nback = seat | move(0,0,300)'
  it('drops a line that only puts the parts together (all are shown)', () => {
    for (const join of ['seat | back | legs', 'seat + back + legs', 'add(seat, back, legs)', 'group(seat, back, legs)']) {
      expect(fixAssembly(`${parts}\nchair = ${join}`).split('\n')[3]).toBe(`# chair = ${join}  (every part is shown anyway)`)
    }
  })
  it('makes it one part when it is used further on', () => {
    expect(fixAssembly(`${parts}\nchair = seat + legs\nchair = chair | move(0,0,1)`).split('\n')[3]).toBe('chair = seat | add(legs)')
  })
  it('leaves sums of numbers alone', () => {
    expect(fixAssembly('w = 3\nh = 4\nd = w + h')).toBe('w = 3\nh = 4\nd = w + h')
  })
})

describe('flat sweep profiles', () => {
  const path = 'bezier([(0,0,0),(0,80,120),(0,0,240)])'
  it('makes a profile with no area round', () => {
    expect(fixSweeps(`a = sweep([(-10,0),(10,0)], ${path})`)).toBe(`a = sweep([(10*cos(i*pi/12), 10*sin(i*pi/12)) for i in range(24)], ${path})`)
    expect(fixSweeps(`p = [(0,0),(20,0),(40,0)]\na = sweep(p, ${path})`).split('\n')[1]).toContain('20*cos')
  })
  it('keeps a real one', () => {
    expect(fixSweeps(`a = sweep([(-10,-5),(10,-5),(10,5),(-10,5)], ${path})`)).toBe(`a = sweep([(-10,-5),(10,-5),(10,5),(-10,5)], ${path})`)
  })
})

describe('tidyScript: Python habits', () => {
  it('comments out "pass --scene" and the like', () => {
    expect(tidyScript('pass --scene\nchair --scene\npass\na = box(1,1,1)')).toBe('# pass --scene\n# chair --scene\n# pass\na = box(1,1,1)')
  })
  it('turns math.* into Sculta math', () => {
    expect(tidyScript('x = h * math.sin(math.radians(lean))')).toBe('x = h * sin(((lean)*pi/180))')
    expect(tidyScript('y = math.pi * 2')).toBe('y = pi * 2')
  })
  it('makes color(r=, g=, b=) positional', () => {
    expect(tidyScript('a = cyl(8, 60) | color(r=1,g=0.5,b=0) | move(0,0,1)')).toBe('a = cyl(8, 60) | color(1, 0.5, 0) | move(0,0,1)')
  })
})

describe('tidyScript: zip', () => {
  it('writes the points out', () => {
    expect(tidyScript('s = tube([(x,y,z) for x,y,z in zip([0,end_x], [0,end_y], [20,h+20])], r=5)')).toBe('s = tube([(0, 0, 20), (end_x, end_y, h+20)], r=5)')
  })
})

describe('fixAssembly: add() chains', () => {
  it('drops `chair = seat | add(back) | add(legs)` when nothing uses it', () => {
    const parts = 'seat = box(400,400,30)\nback = box(400,30,400)\nlegs = cyl(10,400) | radial(4, r=150)'
    expect(fixAssembly(`${parts}\nchair = seat | add(back) | add(legs)`).split('\n')[3]).toBe('# chair = seat | add(back) | add(legs)  (every part is shown anyway)')
  })
  it('takes back its own commented line copied without the #', () => {
    const parts = 'seat = box(400,400,30)\nback = box(400,30,400)'
    expect(fixAssembly(`${parts}\nchair = seat | back  (every part is shown anyway)`).split('\n')[2]).toBe('# chair = seat | back  (every part is shown anyway)')
  })
})

describe('how the parts are put together', () => {
  const said = (rows: string[]) => `OK [5ms] parts=${rows.length} unit=mm\n${rows.join('\n  tags: top(1)\n')}`
  const row = (name: string, min: number[], max: number[]) => `- ${name}: V=8 F=6 WT=ok vol=1 bbox=[${min.map((n) => n.toFixed(2)).join(',')}]..[${max.map((n) => n.toFixed(2)).join(',')}] size=[1,1,1]`
  it('reads where Sculta says each part is (not helpers)', () => {
    expect(partBoxes(said([row('seat', [-200, -200, 420], [200, 200, 450]), row('_leg', [0, 0, 0], [1, 1, 1])]))).toEqual([{ name: 'seat', min: [-200, -200, 420], max: [200, 200, 450] }])
  })
  it('finds a floating part and parts piled together', () => {
    const chair = partBoxes(said([row('seat', [-200, -200, 420], [200, 200, 450]), row('legs', [-160, -160, 0], [160, 160, 420]), row('back', [-200, 170, 450], [200, 200, 850])]))
    expect(layoutIssues(chair)).toEqual([])
    const bad = partBoxes(said([row('seat', [-200, -200, -15], [200, 200, 15]), row('pad', [-190, -190, -10], [190, 190, 10]), row('back', [-200, 170, 600], [200, 200, 900])]))
    const issues = layoutIssues(bad).join('\n')
    expect(issues).toContain("'back' touches no other part")
    expect(issues).toContain("'pad' is mostly inside 'seat'")
  })
  it('spreads radial copies that all meet on the axis', () => {
    const s = 'seat = box(400, 400, 30, z0=420)\nlegs = tube(bezier([(0,0,0),(0,20,420)]), r=10) | radial(4, r=0)'
    expect(spreadRadial(s, "ERR: line 2: invariant violation on 'legs': non-manifold result")?.split('\n')[1]).toBe('legs = tube(bezier([(0,0,0),(0,20,420)]), r=10) | radial(4, r=160)')
    expect(spreadRadial(s, 'ERR: line 2: something else')).toBeNull()
  })
  it('sees the same script under other spacing and comments', () => {
    expect(sameScript('a = box(1,1,1) # x\n\nb = a', 'a = box(1, 1, 1)\nb = a  # y')).toBe(true)
    expect(sameScript('a = box(1,1,1)', 'a = box(1,1,2)')).toBe(false)
  })
})

describe('designModel', () => {
  const ok = { ok: true, messages: 'OK [1ms] parts=1 unit=mm\n- seat: V=8 bbox=[-200,-200,420]..[200,200,450] size=[1,1,1]', files: {} }
  const sculta = { build: async () => ok, lint: async () => ({ ok: true, messages: 'OK' }) }
  it('asks for a new design once a change comes back unchanged', async () => {
    const old = 'units("mm")\nseat = box(401, 402, 30, z0=420)'
    const prompts: string[] = []
    const answers = [old, 'units("mm")\nseat = box(450, 420, 30, z0=430)']
    const r = await designModel({ sculta, spec: '', request: 'That looks nothing like a chair...', current: { script: old, what: 'a curvy chair' }, write: async (p) => (prompts.push(p), '```sculta\n' + answers.shift() + '\n```') })
    expect(r.script).toContain('box(450')
    expect(prompts[0]).toContain("The model's script now")
    // the second time it isn't shown the old script to copy back
    expect(prompts[1]).not.toContain('box(401, 402, 30')
    expect(prompts[1]).toContain('a curvy chair')
    expect(prompts[1]).toContain('turned down: “That looks nothing like a chair...”')
  })
  it('says so when every try comes back unchanged', async () => {
    const old = 'units("mm")\nseat = box(401, 402, 30, z0=420)'
    await expect(designModel({ sculta, spec: '', request: 'nicer', current: { script: old, what: 'a chair' }, write: async () => old })).rejects.toThrow(/same model each time/)
  })
})

describe('titleOf', () => {
  it('names a model by what was asked for', () => {
    expect(titleOf('make a 3D model of a phone stand.')).toBe('Phone stand')
    expect(titleOf('Can you 3D print a cable clip')).toBe('Cable clip')
    expect(titleOf('design a 3D printable hook for my bag')).toBe('Design a 3D printable hook for my bag')
    expect(titleOf('based on this manual, can you make a 3D model of a robot that wins')).toBe('Robot that wins')
  })
})
