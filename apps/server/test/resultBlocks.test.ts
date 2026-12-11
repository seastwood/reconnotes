import { test, expect } from 'vitest'
import * as Y from 'yjs'
import { resultBlocks } from '../src/aiTaskWrite'

test('a question with a list keeps every line under the to-do', () => {
  const d = new Y.Doc()
  const f = d.getXmlFragment('c')
  f.push(resultBlocks('❓ I need two things to go on:\n1. The error text\n2. How you inserted it\n- [ ] a\n## Head'))
  expect(f.toString()).toBe(
    '<paragraph>❓ I need two things to go on:</paragraph><paragraph>1. The error text</paragraph><paragraph>2. How you inserted it</paragraph><paragraph>• a</paragraph><paragraph>Head</paragraph>',
  )
})
