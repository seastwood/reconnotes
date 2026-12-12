import { describe, expect, it } from 'vitest'
import { isCompetitionRobot, limitFromText, parsePlan, planBoxes, planIssues, planModel, planPrompt, planScript, robotBase, settlePlan } from '../src/modelPlan'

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
    expect(prompts[1]).toContain("wasn't that JSON")
    // the floating arm was joined by the code: no second round needed
    expect(prompts).toHaveLength(2)
    expect(r!.plan.parts).toHaveLength(4)
  })
  it('places parts by what they are mounted on, and slides apart two put in the same spot', () => {
    const p = settlePlan(
      parsePlan(
        JSON.stringify({
          looks_like: 'A table with a lamp and a book on it.',
          parts: [
            { name: 'top', size: [1000, 600, 40], at: [0, 0, 700] },
            { name: 'leg', size: [50, 50, 700], on: 'top', side: 'bottom', align: 'left' },
            { name: 'lamp', size: [150, 150, 400], on: 'top' },
            { name: 'book', size: [200, 250, 40], on: 'top' },
            { name: 'drawer', size: [400, 500, 100], on: 'top', side: 'front', align: 'top' },
          ],
        }),
      )!,
    )
    const b = Object.fromEntries(planBoxes(p).map((x) => [x.name, x]))
    expect(b.leg.min[2]).toBe(0)
    expect(b.top.min[2]).toBe(700)
    expect(b.leg.min[0]).toBe(-500)
    expect(b.lamp.min[2]).toBe(740)
    expect(b.book.min[2]).toBe(740)
    // not in the lamp's space
    expect(b.book.min[1] >= b.lamp.max[1] || b.book.max[1] <= b.lamp.min[1] || b.book.min[0] >= b.lamp.max[0] || b.book.max[0] <= b.lamp.min[0]).toBe(true)
    expect(b.drawer.max[1]).toBe(-300)
    expect(b.drawer.max[2]).toBe(740)
    expect(planIssues(p)).toEqual([])
  })
  it('stands it on the floor, joins floating parts and scales it into its limit', () => {
    const p = settlePlan(parsePlan(JSON.stringify({ looks_like: '', limit: [500, 500, 500], parts: [{ name: 'a', size: [800, 800, 100], at: [0, 0, 300] }, { name: 'b', size: [100, 100, 100], at: [2000, 0, 2000] }] }))!)
    expect(planIssues(p)).toEqual([])
  })
  it('reads size limits from the notes', () => {
    expect(limitFromText('R01. inside the STARTING VOLUME of 36” long x 36” wide x 40” tall')).toEqual([914.4, 914.4, 1016])
    expect(limitFromText('fits 30 x 20 x 45 in')).toEqual([508, 762, 1143])
    expect(limitFromText('at most 400 × 300 × 200 mm')).toEqual([300, 400, 200])
    expect(limitFromText('a 2x4 board')).toBeNull()
  })
  it('knows a competition robot from a humanoid', () => {
    expect(isCompetitionRobot('design a good 3D model robot\nBased on the MinneTrials game manual')).toBe(true)
    expect(isCompetitionRobot('a humanoid robot for the competition')).toBe(false)
    expect(isCompetitionRobot('a phone stand')).toBe(false)
  })
  it('gives a competition robot a real drive base and puts the AI’s mechanisms on it, inside the limit (what qwen3:8b planned)', async () => {
    // the plan behind the floating-bumper robot: a small base in mid-air, cylinders for bumpers, no wheels
    const qwen = {
      looks_like: '',
      parts: [
        { name: 'drive_base', shape: 'box', size: [300, 400, 100], at: [0, -200, 50] },
        { name: 'bumper_left', shape: 'cylinder', size: [100, 100, 20], at: [-140, -300, 70] },
        { name: 'intake', shape: 'box', size: [150, 80, 30], at: [-140, -200, 170] },
        { name: 'lift_arm', shape: 'box', size: [50, 100, 2000], on: 'drive_base', side: 'top', align: 'back' },
        { name: 'shooter', shape: 'box', size: [80, 120, 50], on: 'lift_arm', side: 'front', align: 'top' },
      ],
    }
    const prompts: string[] = []
    const r = await planModel({ request: 'design a good 3D model robot', notes: 'ROBOT must start inside the STARTING VOLUME of 36” long x 36” wide x 40” tall. COOKIE: a 7.8 in spool.', write: async (q) => (prompts.push(q), JSON.stringify(qwen)) })
    expect(prompts[0]).toContain('The drive base is already designed')
    const names = r!.plan.parts.map((p) => p.name)
    expect(names).toEqual(expect.arrayContaining(['drive_base', 'wheel_front_left', 'bumper_front', 'intake', 'lift_arm', 'shooter']))
    expect(names.filter((n) => n === 'drive_base' || n.startsWith('bumper_left'))).toHaveLength(2)
    expect(r!.issues).toEqual([])
    const b = Object.fromEntries(planBoxes(r!.plan).map((x) => [x.name, x]))
    // inside 36 × 36 × 40 in
    expect(Math.max(...Object.values(b).map((x) => x.max[2]))).toBeLessThanOrEqual(1016.5)
    expect(b.bumper_front.max[0] - b.bumper_front.min[0]).toBeCloseTo(914.4, 0)
    expect(b.lift_arm.min[2]).toBe(robotBase([914.4, 914.4, 1016]).top)
    expect(Math.min(...Object.values(b).map((x) => x.min[2]))).toBe(0)
  })
})
