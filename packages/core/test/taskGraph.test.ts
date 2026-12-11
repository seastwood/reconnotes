import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'
import { findAiTasks, fullRef, getContent, parseAfter, priorityRank, storedRef, taskNodes } from '../src'

const item = (text: string, attrs: Record<string, unknown> = {}) => {
  const el = new Y.XmlElement('taskItem')
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as string)
  const p = new Y.XmlElement('paragraph')
  p.insert(0, [new Y.XmlText(text)])
  el.insert(0, [p])
  return el
}

describe('the task graph on to-dos', () => {
  it('reads refs: bare ones are in the same note, odd ones are left out', () => {
    expect(parseAfter('abc123def notexyz12:abc123def  bad! abc123def')).toEqual(['abc123def', 'notexyz12:abc123def'])
    expect(parseAfter(undefined)).toEqual([])
    expect(fullRef('abc123def', 'note0001')).toBe('note0001:abc123def')
    expect(fullRef('other001:abc123def', 'note0001')).toBe('other001:abc123def')
    expect(storedRef('note0001:abc123def', 'note0001')).toBe('abc123def')
    expect(storedRef('other001:abc123def', 'note0001')).toBe('other001:abc123def')
    expect([priorityRank('low'), priorityRank(null), priorityRank('high')]).toEqual([2, 1, 0])
  })

  it('finds every to-do with an id – the user’s own ones too – and what it comes after', () => {
    const doc = new Y.Doc()
    const list = new Y.XmlElement('taskList')
    list.insert(0, [
      item('Order parts', { aiId: 'plain0001', checked: true }),
      item('Build it', { aiId: 'build0001', aiStatus: 'ready', aiAfter: 'plain0001', aiPri: 'high' }),
      item('No id'),
      item('Ship it', { aiId: 'ship00001', aiStatus: 'done', aiPri: 'urgent' }),
    ])
    getContent(doc).insert(0, [list])
    const nodes = taskNodes(doc)
    expect(nodes.map((n) => [n.id, n.done, n.status, n.after, n.priority])).toEqual([
      ['plain0001', true, null, [], null],
      ['build0001', false, 'ready', ['plain0001'], 'high'],
      ['ship00001', true, 'done', [], null],
    ])
    expect(findAiTasks(doc).find((t) => t.id === 'build0001')).toMatchObject({ after: ['plain0001'], priority: 'high' })
  })
})
