import { describe, expect, it } from 'vitest'
import { parsePlan, planIssues, planModel, planPrompt, planScript } from '../src/modelPlan'

const part = (name: string, size: number[], at: number[], shape = 'box') => ({ name, shape, size, at })
const robot = {
  looks_like: 'A low drive base on wheels. A lift stands on it.',
  limit: [762, 762, 1143],
  parts: [part('drive base', [660, 660, 60], [0, 0, 50]), part('wheel', [40, 100, 100], [-300, -250, 0], 'cylinder-x'), part('lift', [300, 80, 900], [0, 0, 110])],
}

describe('model plans', () => {
  it('reads the plan out of a small model’s answer: fenced, commented, trailing commas, names made safe', () => {
    const text = 'Sure!\n```json\n' + JSON.stringify(robot).replace('"limit"', '// the rules\n"limit"').replace(/\]\}$/, '],}') + '\n```'
    const p = parsePlan(text)!
    expect(p.parts.map((x) => x.name)).toEqual(['drive_base', 'wheel', 'lift'])
    expect(p.limit).toEqual([762, 762, 1143])
    expect(parsePlan('units("mm")\nbox 1 1 1')).toBeNull()
  })
  it('turns the plan into a script with each part where it was put (at is the centre in Sculta)', () => {
    const s = planScript(parsePlan(JSON.stringify(robot))!)
    expect(s).toContain('drive_base = box(660, 660, 60, at=(0, 0, 80))')
    expect(s).toContain('wheel = cyl(50, 40, segs=48, axis=x, at=(-300, -250, 50))')
    expect(s).toContain('lift = box(300, 80, 900, at=(0, 0, 560))')
  })
  it('finds floating parts, parts off the floor and a robot over its size limit', () => {
    const p = parsePlan(JSON.stringify({ ...robot, parts: [...robot.parts.map((x) => ({ ...x, at: [x.at[0], x.at[1], x.at[2] + 100] })), part('arm', [900, 50, 50], [0, 0, 2000])] }))!
    const issues = planIssues(p).join(' ')
    expect(issues).toContain("'arm' touches no other part")
    expect(issues).toContain('z_bottom 0')
    expect(issues).toContain('over the size limit')
    expect(planIssues(parsePlan(JSON.stringify(robot))!)).toEqual([])
  })
  it('asks for the real thing, from the notes and the chat, without the things it works with', () => {
    const p = planPrompt('a robot for Cookie Chaos', { notes: 'Max 30 in tall', conversation: 'Asked: what does an FRC robot look like?' })
    expect(p).toContain('never a humanoid')
    expect(p).toContain('Max 30 in tall')
    expect(p).toContain('what does an FRC robot look like')
    expect(p).toContain('is not part of it')
  })
  it('has a plan with problems fixed once, keeping the better one', async () => {
    const bad = { ...robot, parts: [...robot.parts, part('arm', [100, 50, 50], [0, 0, 3000])] }
    const answers = ['not json', JSON.stringify(bad), JSON.stringify(robot)]
    const prompts: string[] = []
    const r = await planModel({ request: 'a robot', write: async (q) => (prompts.push(q), answers.shift()!) })
    expect(r!.issues).toEqual([])
    expect(r!.plan.parts).toHaveLength(3)
    expect(prompts[1]).toContain("wasn't that JSON")
    expect(prompts[2]).toContain("'arm' touches no other part")
  })
})
