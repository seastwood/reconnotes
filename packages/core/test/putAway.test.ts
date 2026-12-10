import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'
import { AI_ATTRS, appendPutAway, createFolder, createNote, dayNote, finishedAiTasks, finishedFolder, FINISHED_FOLDER, findAiTasks, getContent, isPutAwayLine, listFolders, noteToMarkdown, removePutAway } from '../src'

const para = (text: string) => {
  const p = new Y.XmlElement('paragraph')
  p.insert(0, [new Y.XmlText(text)])
  return p
}
const item = (text: string, ai?: { id: string; status: string; at?: number }, kids: Y.XmlElement[] = []) => {
  const i = new Y.XmlElement('taskItem')
  i.setAttribute('checked', (ai?.status === 'done') as unknown as string)
  if (ai) {
    i.setAttribute(AI_ATTRS.id, ai.id)
    i.setAttribute(AI_ATTRS.status, ai.status)
    if (ai.at) i.setAttribute(AI_ATTRS.at, ai.at as unknown as string)
  }
  i.insert(0, [para(text), ...kids])
  return i
}
const list = (items: Y.XmlElement[]) => {
  const l = new Y.XmlElement('taskList')
  l.insert(0, items)
  return l
}
const md = (d: Y.Doc) => noteToMarkdown(d).trim()

describe('putting away finished AI to-dos', () => {
  it('finds the done and dropped ones, not what is inside one that goes', () => {
    const doc = new Y.Doc()
    getContent(doc).insert(0, [
      list([
        item('a', { id: 'a', status: 'done' }, [para('✅ did it'), list([item('a1', { id: 'a1', status: 'done' })])]),
        item('b', { id: 'b', status: 'ready' }),
        item('c', { id: 'c', status: 'dropped' }),
        item('mine'),
      ]),
    ])
    expect(finishedAiTasks(doc).map((t) => t.id)).toEqual(['a', 'c'])
    expect(finishedAiTasks(doc, ['c']).map((t) => t.id)).toEqual(['c'])
  })

  it('moves them to the day note and leaves one line with the links', () => {
    const src = new Y.Doc()
    getContent(src).insert(0, [para('Prompts'), list([item('a', { id: 'a', status: 'done' }, [para('✅ did it')]), item('b', { id: 'b', status: 'ready' })]), para('after')])
    const day = new Y.Doc()
    const tasks = finishedAiTasks(src)
    appendPutAway(day, 'Finished AI prompts · Thu 10 Dec 2026', { id: 'src', title: 'Prompts' }, tasks.map((t) => t.el))
    removePutAway(src, tasks.map((t) => t.el), [{ noteId: 'day1', title: 'Finished AI prompts · Thu 10 Dec 2026', label: 'Thu 10 Dec' }])

    expect(findAiTasks(day).map((t) => [t.id, t.status, t.details])).toEqual([['a', 'done', ['✅ did it']]])
    expect(md(day)).toContain('# Finished AI prompts · Thu 10 Dec 2026')
    expect(md(day)).toContain('From [[Prompts]]')
    expect(findAiTasks(src).map((t) => t.id)).toEqual(['b'])
    const kids = getContent(src).toArray() as Y.XmlElement[]
    expect(kids.map((k) => k.nodeName)).toEqual(['paragraph', 'taskList', 'paragraph', 'paragraph'])
    expect(isPutAwayLine(kids[2])).toBe(true)
    expect(md(src)).toContain('📦 Put away:')
  })

  it('an emptied list makes way for the line, and a second put-away joins the same line', () => {
    const src = new Y.Doc()
    getContent(src).insert(0, [list([item('a', { id: 'a', status: 'done' })]), list([item('b', { id: 'b', status: 'done' }), item('c')])])
    removePutAway(src, finishedAiTasks(src, ['a']).map((t) => t.el), [{ noteId: 'd1', title: 'one', label: 'one' }])
    let kids = getContent(src).toArray() as Y.XmlElement[]
    expect(kids.map((k) => k.nodeName)).toEqual(['paragraph', 'taskList'])
    // the second list's item: its own line after that list
    removePutAway(src, finishedAiTasks(src, ['b']).map((t) => t.el), [{ noteId: 'd2', title: 'two', label: 'two' }])
    kids = getContent(src).toArray() as Y.XmlElement[]
    expect(kids.map((k) => k.nodeName)).toEqual(['paragraph', 'taskList', 'paragraph'])
    // one more from that list: the same line, both links
    ;(kids[1] as Y.XmlElement).push([item('d', { id: 'd', status: 'done' })])
    removePutAway(src, finishedAiTasks(src, ['d']).map((t) => t.el), [{ noteId: 'd1', title: 'one', label: 'one' }])
    kids = getContent(src).toArray() as Y.XmlElement[]
    expect(kids.map((k) => k.nodeName)).toEqual(['paragraph', 'taskList', 'paragraph'])
    const links = kids[2].toArray().filter((c) => c instanceof Y.XmlElement).map((c) => (c as Y.XmlElement).getAttribute('noteId'))
    expect(links).toEqual(['d1', 'd2'])
  })

  it('a second batch from the same note goes into the same list', () => {
    const src = new Y.Doc()
    getContent(src).insert(0, [list(['a', 'b', 'c'].map((id) => item(id, { id, status: 'done' })))])
    const el = (id: string) => finishedAiTasks(src, [id]).map((t) => t.el)
    const day = new Y.Doc()
    appendPutAway(day, 'T', { id: 's', title: 'S' }, el('a'))
    appendPutAway(day, 'T', { id: 's', title: 'S' }, el('b'))
    appendPutAway(day, 'T', { id: 'o', title: 'O' }, el('c'))
    expect((getContent(day).toArray() as Y.XmlElement[]).map((k) => k.nodeName)).toEqual(['heading', 'paragraph', 'taskList', 'paragraph', 'taskList'])
    expect(findAiTasks(day).map((t) => t.id)).toEqual(['a', 'b', 'c'])
  })

  it('makes the folder and the day note once', () => {
    const ws = new Y.Doc()
    const proj = createFolder(ws, { name: 'proj' })
    const f = finishedFolder(ws, proj)!
    expect(finishedFolder(ws, proj)).toBe(f)
    expect(listFolders(ws).find((x) => x.id === f)).toMatchObject({ name: FINISHED_FOLDER, parentId: proj })
    expect(finishedFolder(ws, f)).toBeNull()
    const a = dayNote(ws, f, 'T')
    expect(a.made).toBe(true)
    expect(dayNote(ws, f, 'T')).toEqual({ id: a.id, made: false })
    createNote(ws, { folderId: proj, title: 'T' })
    expect(dayNote(ws, f, 'T').id).toBe(a.id)
  })
})
