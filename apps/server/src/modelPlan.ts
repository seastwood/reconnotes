import { layoutIssues, layoutTable, type PartBox } from './models3d'

/**
 * A 3D model planned before it's written
 * ======================================
 *
 * Small models asked straight for a Sculta script make "blobs": a humanoid
 * robot when a competition robot was meant, the game's field pieces made into
 * parts of it, parts floating or piled at the origin. So first they're asked
 * only for the design, as data: what the real thing looks like and its parts,
 * each a simple shape with a size and a place. The code checks that plan (do
 * the parts meet? does it stand on the floor? does it keep to its size
 * limit?) and has it fixed once; the plan then becomes a script that builds
 * with every part in place (planScript), which the AI is asked to refine –
 * and which is kept if what it writes is worse.
 */

export type PlanShape = 'box' | 'cylinder' | 'cylinder-x' | 'cylinder-y' | 'sphere'
const SHAPES: PlanShape[] = ['box', 'cylinder', 'cylinder-x', 'cylinder-y', 'sphere']

export interface PlanPart {
  name: string
  shape: PlanShape
  /** mm: x (left–right), y (front–back), z (up) */
  size: [number, number, number]
  /** mm: the part's centre in x and y, and its bottom in z (the floor is z=0) */
  at: [number, number, number]
  color?: [number, number, number]
  what?: string
}

export interface ModelPlan {
  looksLike: string
  /** mm, the most it may take up (x, y, z), if the notes give a limit */
  limit?: [number, number, number]
  parts: PlanPart[]
}

export const MAX_PLAN_PARTS = 30

export function planPrompt(request: string, o: { notes?: string; conversation?: string; pictures?: string } = {}): string {
  return [
    `You are designing a 3D model of a real object: “${request}”.`,
    o.conversation ? `The conversation it was asked in (what was said about it before):\n${o.conversation}` : '',
    o.notes ? `What it must be and do, from the user's notes (inches into mm: 1 in = 25.4 mm):\n${o.notes}` : '',
    o.pictures ? `What it should look like, from reference pictures:\n${o.pictures}` : '',
    `Design it as it is really built and used: the real, working thing, not a cartoon or a toy version of it. For example, a competition robot (FRC, FTC, VEX, MinneTrials) is a low rectangular drive base on wheels with bumpers round its edge, and mechanisms mounted on that base to do the game's jobs (an intake at the front to pick up game pieces, a lift, arm or conveyor to carry them, a shooter or gripper to score them) – never a humanoid with a head, arms and legs.`,
    `Only the object's own parts: what it works with (game pieces, the field, goals, ramps, tables, the floor) is not part of it. Use the notes' sizes and limits: its overall size must stay inside any size limit given, and each part's size must suit the objects it handles.`,
    `Answer with only JSON, no words before or after it:
{
  "looks_like": "2-4 sentences: what the real thing looks like and how its parts are arranged",
  "limit": [x, y, z] or null,   // mm: the largest it may be, if the notes give a size limit
  "parts": [
    { "name": "drive_base", "shape": "box", "size": [x, y, z], "at": [x, y, z_bottom], "color": [r, g, b], "what": "what it is for" }
  ]
}
Shapes: "box"; "cylinder" (standing up, round in x–y); "cylinder-x" (lying along x, e.g. a wheel that rolls forward, an axle or roller across the robot); "cylinder-y" (lying along y); "sphere".
size is in mm along x (left–right), y (front–back) and z (up). at is the part's centre in x and y, and its bottom in z: the floor is z=0, so the parts that stand on the floor have z_bottom 0, and a part resting on another has z_bottom = that part's z_bottom + its height. Parts must meet like in the real thing (touching or joined, none floating, none inside another). color is 0–1. 6 to ${MAX_PLAN_PARTS} parts; name them in snake_case. Front is -y.`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null)
const triple = (v: unknown): [number, number, number] | null => {
  if (!Array.isArray(v) || v.length < 3) return null
  const t = v.slice(0, 3).map(num)
  return t.every((n) => n !== null) ? (t as [number, number, number]) : null
}

/** The plan out of the AI's answer (JSON, maybe fenced or with words around it); null if there isn't one. */
export function parsePlan(text: string): ModelPlan | null {
  const body = /```(?:json)?\s*\n([\s\S]*?)```/.exec(text)?.[1] ?? text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let o: Record<string, unknown>
  try {
    // // comments and trailing commas, as small models write them
    o = JSON.parse(body.slice(start, end + 1).replace(/\/\/[^\n"]*$/gm, '').replace(/,(\s*[}\]])/g, '$1'))
  } catch {
    return null
  }
  if (!o || typeof o !== 'object' || !Array.isArray(o.parts)) return null
  const names = new Set<string>()
  const parts: PlanPart[] = []
  for (const p of o.parts as Record<string, unknown>[]) {
    if (!p || typeof p !== 'object') continue
    const size = triple(p.size)
    const at = triple(p.at)
    if (!size || !at || size.some((n) => n <= 0)) continue
    const shape = String(p.shape ?? 'box').toLowerCase().replace(/_/g, '-') as PlanShape
    let name = String(p.name ?? 'part').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'p$1') || 'part'
    for (let i = 2; names.has(name); i++) name = `${name.replace(/_\d+$/, '')}_${i}`
    names.add(name)
    const color = triple(p.color)
    parts.push({
      name,
      shape: SHAPES.includes(shape) ? shape : shape.startsWith('cyl') ? 'cylinder' : 'box',
      size,
      at,
      ...(color ? { color: color.map((c) => Math.min(1, Math.max(0, c > 1 ? c / 255 : c))) as [number, number, number] } : {}),
      ...(typeof p.what === 'string' ? { what: p.what.slice(0, 200) } : {}),
    })
    if (parts.length >= MAX_PLAN_PARTS) break
  }
  if (!parts.length) return null
  const limit = triple(o.limit)
  return { looksLike: String(o.looks_like ?? o.looksLike ?? '').slice(0, 1000), ...(limit && limit.every((n) => n > 0) ? { limit } : {}), parts }
}

/** Each part's box, as Sculta would build it. */
export function planBoxes(plan: ModelPlan): PartBox[] {
  return plan.parts.map((p) => {
    const [sx, sy, sz] = p.size
    const [x, y, z] = p.at
    return { name: p.name, min: [x - sx / 2, y - sy / 2, z], max: [x + sx / 2, y + sy / 2, z + sz] }
  })
}

/** What's wrong with the plan: the layout checks a built model gets, and the floor and size limit. */
export function planIssues(plan: ModelPlan): string[] {
  const boxes = planBoxes(plan)
  const issues = layoutIssues(boxes)
  const low = Math.min(...boxes.map((b) => b.min[2]))
  if (Math.abs(low) > 5) issues.push(`The lowest part's bottom is at z=${Math.round(low)}: whatever stands on the floor must have z_bottom 0.`)
  if (plan.limit) {
    const size = [0, 1, 2].map((i) => Math.max(...boxes.map((b) => b.max[i])) - Math.min(...boxes.map((b) => b.min[i])))
    const over = [0, 1, 2].filter((i) => size[i] > plan.limit![i] * 1.02)
    if (over.length) issues.push(`It is ${size.map(Math.round).join(' × ')} mm overall, over the size limit of ${plan.limit.map(Math.round).join(' × ')} mm in ${over.map((i) => 'xyz'[i]).join(' and ')}: make it fit.`)
  }
  return issues
}

/** What the AI is told to fix in its plan. */
export function planReview(plan: ModelPlan, issues: string[]): string {
  return [`Your plan, where each part is (mm; x left–right, y front–back, z up):\n${layoutTable(planBoxes(plan))}`, `What's wrong:\n${issues.map((i) => `- ${i}`).join('\n')}`, 'Fix the plan: answer with the whole JSON again.'].join('\n\n')
}

const f = (n: number) => String(Math.round(n * 10) / 10)

/** The plan as a Sculta script that builds: every part in its place. */
export function planScript(plan: ModelPlan): string {
  const lines = ['units("mm")', ...plan.looksLike.split(/(?<=\.)\s+/).filter(Boolean).map((s) => `# ${s}`)]
  for (const p of plan.parts) {
    const [sx, sy, sz] = p.size
    const [x, y, z] = p.at
    const at = `at=(${f(x)}, ${f(y)}, ${f(z + sz / 2)})`
    const shape =
      p.shape === 'cylinder'
        ? `cyl(${f(Math.min(sx, sy) / 2)}, ${f(sz)}, segs=48, ${at})`
        : p.shape === 'cylinder-x'
        ? `cyl(${f(Math.min(sy, sz) / 2)}, ${f(sx)}, segs=48, axis=x, ${at})`
        : p.shape === 'cylinder-y'
        ? `cyl(${f(Math.min(sx, sz) / 2)}, ${f(sy)}, segs=48, axis=y, ${at})`
        : p.shape === 'sphere'
        ? `sphere(${f(Math.min(sx, sy, sz) / 2)}, ${at})`
        : `box(${f(sx)}, ${f(sy)}, ${f(sz)}, ${at})`
    if (p.what) lines.push(`# ${p.name}: ${p.what.replace(/\n/g, ' ')}`)
    lines.push(`${p.name} = ${shape}${p.color ? ` | color(${p.color.map((c) => String(Math.round(c * 100) / 100)).join(', ')})` : ''}`)
  }
  return lines.join('\n')
}

/** The plan in words, for the AI that writes the script. */
export function planText(plan: ModelPlan): string {
  return [plan.looksLike, layoutTable(planBoxes(plan))].filter(Boolean).join('\n')
}

/**
 * Plan the model: the AI's plan, checked and fixed once. null if no usable plan came
 * back (then the script is written the old way).
 */
export async function planModel(o: {
  request: string
  notes?: string
  conversation?: string
  pictures?: string
  write: (prompt: string) => Promise<string>
  onTry?: (t: { plan: ModelPlan | null; issues: string[] }) => void
}): Promise<{ plan: ModelPlan; issues: string[] } | null> {
  const first = planPrompt(o.request, o)
  let text = await o.write(first)
  let plan = parsePlan(text)
  if (!plan) {
    text = await o.write(`${first}\n\nYour last answer wasn't that JSON. Answer with only the JSON.`)
    plan = parsePlan(text)
  }
  if (!plan) {
    o.onTry?.({ plan: null, issues: [] })
    return null
  }
  let issues = planIssues(plan)
  o.onTry?.({ plan, issues })
  if (issues.length) {
    const fixed = parsePlan(await o.write(`${first}\n\n${planReview(plan, issues)}`))
    if (fixed) {
      const now = planIssues(fixed)
      o.onTry?.({ plan: fixed, issues: now })
      if (now.length <= issues.length && fixed.parts.length >= Math.min(3, plan.parts.length)) [plan, issues] = [fixed, now]
    }
  }
  return { plan, issues }
}
