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

export type PlanSide = 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right'
const SIDES: PlanSide[] = ['top', 'bottom', 'front', 'back', 'left', 'right']
export type PlanAlign = 'center' | 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom'
const ALIGNS: PlanAlign[] = ['center', 'front', 'back', 'left', 'right', 'top', 'bottom']

export interface PlanPart {
  name: string
  shape: PlanShape
  /** mm: x (left–right), y (front–back), z (up) */
  size: [number, number, number]
  /** mm: the part's centre in x and y, and its bottom in z (the floor is z=0) */
  at: [number, number, number]
  /** the part it's mounted on, and on which side of it: the code works out `at` from this (small models get relations right far more often than coordinates) */
  on?: string
  side?: PlanSide
  /** where on that side: its middle (center), or pushed to an edge */
  align?: PlanAlign
  color?: [number, number, number]
  what?: string
  /** made by the code (a robot's drive base), not the AI */
  base?: boolean
}

export interface ModelPlan {
  looksLike: string
  /** mm, the most it may take up (x, y, z), if the notes give a limit */
  limit?: [number, number, number]
  parts: PlanPart[]
}

export const MAX_PLAN_PARTS = 30

export function planPrompt(request: string, o: { notes?: string; conversation?: string; pictures?: string; robot?: RobotBase | null } = {}): string {
  const base = o.robot
  return [
    `You are designing a 3D model of a real object: “${request}”.`,
    o.conversation ? `The conversation it was asked in (what was said about it before):\n${o.conversation}` : '',
    o.notes ? `What it must be and do, from the user's notes (inches into mm: 1 in = 25.4 mm):\n${o.notes}` : '',
    o.pictures ? `What it should look like, from reference pictures:\n${o.pictures}` : '',
    `Design it as it is really built and used: the real, working thing, not a cartoon or a toy version of it. For example, a competition robot (FRC, FTC, VEX, MinneTrials) is a low rectangular drive base on wheels with bumpers round its edge, and mechanisms mounted on that base to do the game's jobs (an intake at the front to pick up game pieces, a lift, arm or conveyor to carry them, a shooter or gripper to score them) – never a humanoid with a head, arms and legs.`,
    `Only the object's own parts: what it works with (game pieces, the field, goals, ramps, tables, the floor) is not part of it. Use the notes' sizes and limits: its overall size must stay inside any size limit given, and each part's size must suit the objects it handles.`,
    base
      ? `The drive base is already designed – don't list it, its wheels or its bumpers: “drive_base”, a frame ${base.frame[0]} wide (x) and ${base.frame[1]} deep (y), its top ${base.top} mm above the floor, on ${base.wheels} wheels, with bumpers round it; ${base.limit.map(Math.round).join(' × ')} mm overall at most. List only the mechanisms that do the game's jobs (and the structure that holds them up), each mounted on "drive_base" or on another mechanism. Size each one for the game pieces it handles and the heights it must reach.`
      : '',
    `Answer with only JSON, no words before or after it:
{
  "looks_like": "2-4 sentences: what the real thing looks like and how its parts are arranged",
  "limit": [x, y, z] or null,   // mm: the largest it may be, if the notes give a size limit
  "parts": [
${base ? '' : `    { "name": "drive_base", "shape": "box", "size": [x, y, z], "color": [r, g, b], "what": "what it is for" },\n`}    { "name": "lift", "shape": "box", "size": [x, y, z], "on": "drive_base", "side": "top", "align": "back", "color": [r, g, b], "what": "what it is for" }
  ]
}
Shapes: "box"; "cylinder" (standing up, round in x–y); "cylinder-x" (lying along x, e.g. a wheel that rolls forward, an axle or roller across the robot); "cylinder-y" (lying along y); "sphere".
size is in mm along x (left–right), y (front–back) and z (up). Front is -y.
Say where each part goes by what it is mounted on – the code works out the coordinates: "on" is the part it's attached to (listed before it), "side" is which side of that part it's on ("top", "bottom", "front", "back", "left", "right"), and "align" is where along that side ("center", or pushed to its "front", "back", "left", "right", "top" or "bottom" edge). ${base ? 'Every part needs "on".' : 'The first part stands on the floor and needs no "on"; every other part needs one.'} color is 0–1. ${base ? 3 : 6} to ${MAX_PLAN_PARTS} parts; name them in snake_case.`,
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

const safeName = (v: unknown) =>
  String(v ?? 'part').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'p$1') || 'part'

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
    // no place given: on the first part (settlePlan puts it)
    const on = typeof p.on === 'string' && p.on.trim() ? safeName(p.on) : !triple(p.at) && parts.length ? parts[0].name : undefined
    const at = triple(p.at) ?? [0, 0, 0]
    if (!size || size.some((n) => n <= 0)) continue
    const side = String(p.side ?? '').toLowerCase() as PlanSide
    const align = String(p.align ?? '').toLowerCase() as PlanAlign
    const shape = String(p.shape ?? 'box').toLowerCase().replace(/_/g, '-') as PlanShape
    let name = safeName(p.name)
    for (let i = 2; names.has(name); i++) name = `${name.replace(/_\d+$/, '')}_${i}`
    names.add(name)
    const color = triple(p.color)
    parts.push({
      name,
      shape: SHAPES.includes(shape) ? shape : shape.startsWith('cyl') ? 'cylinder' : 'box',
      size,
      at,
      ...(on ? { on, side: SIDES.includes(side) ? side : 'top' } : {}),
      ...(on && ALIGNS.includes(align) && align !== 'center' ? { align } : {}),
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

type V3 = [number, number, number]
const boxOf = (p: PlanPart): PartBox => planBoxes({ looksLike: '', parts: [p] })[0]
const volume = (b: PartBox) => [0, 1, 2].reduce((v, i) => v * Math.max(b.max[i] - b.min[i], 1e-6), 1)
const overlapVol = (a: PartBox, b: PartBox) => [0, 1, 2].reduce((v, i) => v * Math.max(0, Math.min(a.max[i], b.max[i]) - Math.max(a.min[i], b.min[i])), 1)
/** how far apart two boxes are along each axis (0 where they meet or overlap), signed: + if b is further along than a */
const gaps = (a: PartBox, b: PartBox): V3 => [0, 1, 2].map((i) => (b.min[i] > a.max[i] ? b.min[i] - a.max[i] : a.min[i] > b.max[i] ? b.max[i] - a.min[i] : 0)) as V3

/** Where a part goes, mounted on `parent` on its side, pushed to an edge by align: its centre in x and y, its bottom in z. */
export function placeOn(parent: PartBox, p: Pick<PlanPart, 'size' | 'side' | 'align'>): V3 {
  const [sx, sy, sz] = p.size
  const side = p.side ?? 'top'
  let x = (parent.min[0] + parent.max[0]) / 2
  let y = (parent.min[1] + parent.max[1]) / 2
  let z = parent.min[2]
  if (side === 'top') z = parent.max[2]
  else if (side === 'bottom') z = parent.min[2] - sz
  else if (side === 'front') y = parent.min[1] - sy / 2
  else if (side === 'back') y = parent.max[1] + sy / 2
  else if (side === 'left') x = parent.min[0] - sx / 2
  else x = parent.max[0] + sx / 2
  const flat = side === 'top' || side === 'bottom'
  const a = p.align
  if (a === 'front' && (flat || side === 'left' || side === 'right')) y = parent.min[1] + sy / 2
  if (a === 'back' && (flat || side === 'left' || side === 'right')) y = parent.max[1] - sy / 2
  if (a === 'left' && (flat || side === 'front' || side === 'back')) x = parent.min[0] + sx / 2
  if (a === 'right' && (flat || side === 'front' || side === 'back')) x = parent.max[0] - sx / 2
  if (a === 'top' && !flat) z = parent.max[2] - sz
  return [x, y, z]
}

/** A part that landed in another's space (two mechanisms both "on top, centre") slides along the face it's on until it's clear. */
function slideClear(p: PlanPart, others: PartBox[]): void {
  const axes = p.side === 'front' || p.side === 'back' ? [0, 2] : p.side === 'left' || p.side === 'right' ? [1, 2] : [1, 0]
  for (let round = 0; round < 4; round++) {
    const me = boxOf(p)
    const hit = others.find((o) => overlapVol(me, o) > 0.3 * Math.min(volume(me), volume(o)))
    if (!hit) return
    let best: { at: V3; d: number } | null = null
    for (const i of axes) {
      for (const d of [hit.max[i] - me.min[i], hit.min[i] - me.max[i]]) {
        if (i === 2 && d < 0) continue
        const at = [...p.at] as V3
        at[i] += d
        const moved = boxOf({ ...p, at })
        const bad = others.some((o) => overlapVol(moved, o) > 0.3 * Math.min(volume(moved), volume(o)))
        const cost = Math.abs(d) + (bad ? 1e6 : 0)
        if (!best || cost < best.d) best = { at, d: cost }
      }
    }
    if (!best) return
    p.at = best.at
  }
}

/** Moved inside the box lo..hi, and cut down only where it's bigger than it. */
function clampInto(p: PlanPart, lo: V3, hi: V3): void {
  const me = boxOf(p)
  const min = [...me.min] as V3
  const max = [...me.max] as V3
  for (const i of [0, 1, 2]) {
    const room = hi[i] - lo[i]
    if (max[i] - min[i] > room) [min[i], max[i]] = [Math.max(min[i], lo[i]), Math.min(max[i], hi[i])]
    if (max[i] - min[i] > room || max[i] <= min[i]) [min[i], max[i]] = [lo[i], hi[i]]
    if (min[i] < lo[i]) [min[i], max[i]] = [lo[i], max[i] + lo[i] - min[i]]
    if (max[i] > hi[i]) [min[i], max[i]] = [min[i] - (max[i] - hi[i]), hi[i]]
  }
  p.size = [0, 1, 2].map((i) => max[i] - min[i]) as V3
  p.at = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, min[2]]
}

/** A robot's room: its size limit round its drive base, from the floor up. */
function robotRoom(plan: ModelPlan): { lo: V3; hi: V3 } | null {
  const base = plan.parts.filter((p) => p.base)
  if (!base.length || !plan.limit) return null
  const bb = bounds(base.map(boxOf))
  const c = [(bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2]
  return { lo: [c[0] - plan.limit[0] / 2, c[1] - plan.limit[1] / 2, 0], hi: [c[0] + plan.limit[0] / 2, c[1] + plan.limit[1] / 2, plan.limit[2]] }
}

/** Every part put where it says it's mounted, in order (what it's on first); a robot's parts kept inside its size limit as they go, so what's on them is put against their final place. */
function placeAll(plan: ModelPlan): void {
  const room = robotRoom(plan)
  if (room) for (const p of plan.parts) if (!p.base && (!p.on || !plan.parts.some((q) => q.name === p.on))) clampInto(p, room.lo, room.hi)
  const byName = new Map(plan.parts.map((p) => [p.name, p]))
  const done = new Set(plan.parts.filter((p) => p.base || !p.on || p.on === p.name || !byName.has(p.on)).map((p) => p.name))
  for (let pass = 0; pass < plan.parts.length && done.size < plan.parts.length; pass++) {
    for (const p of plan.parts) {
      if (done.has(p.name) || !done.has(p.on!)) continue
      p.at = placeOn(boxOf(byName.get(p.on!)!), p)
      slideClear(p, plan.parts.filter((q) => q !== p && q.name !== p.on && done.has(q.name)).map(boxOf))
      if (room) clampInto(p, room.lo, room.hi)
      done.add(p.name)
    }
  }
}

const bounds = (boxes: PartBox[]) => ({
  min: [0, 1, 2].map((i) => Math.min(...boxes.map((b) => b.min[i]))) as V3,
  max: [0, 1, 2].map((i) => Math.max(...boxes.map((b) => b.max[i]))) as V3,
})

function toFloor(plan: ModelPlan): void {
  const low = bounds(planBoxes(plan)).min[2]
  if (Math.abs(low) > 0.01) for (const p of plan.parts) p.at = [p.at[0], p.at[1], p.at[2] - low]
}

/** A part touching nothing moves to meet the part nearest it. */
function joinFloaters(plan: ModelPlan): void {
  for (let round = 0; round < 3; round++) {
    let moved = false
    for (const p of plan.parts) {
      if (p.base) continue
      const me = boxOf(p)
      const rest = plan.parts.filter((q) => q !== p).map(boxOf)
      if (!rest.length) return
      const gapsTo = rest.map((o) => gaps(me, o))
      if (gapsTo.some((g) => g.every((d) => Math.abs(d) < 1))) continue
      const nearest = gapsTo.reduce((a, b) => (Math.hypot(...b) < Math.hypot(...a) ? b : a))
      p.at = [p.at[0] + nearest[0], p.at[1] + nearest[1], p.at[2] + nearest[2]]
      moved = true
    }
    if (!moved) return
  }
}

/** Kept inside the size limit: a robot's mechanisms are cut down to it (its base already fits); anything else is scaled down whole. */
function fitLimit(plan: ModelPlan): boolean {
  const limit = plan.limit
  if (!limit) return false
  const b = bounds(planBoxes(plan))
  const size = [0, 1, 2].map((i) => b.max[i] - b.min[i])
  if (size.every((n, i) => n <= limit[i] * 1.02)) return false
  const room = robotRoom(plan)
  if (room) {
    for (const p of plan.parts) if (!p.base) clampInto(p, room.lo, room.hi)
    return true
  }
  const k = Math.min(...size.map((n, i) => limit[i] / n))
  const cx = (b.min[0] + b.max[0]) / 2
  const cy = (b.min[1] + b.max[1]) / 2
  for (const p of plan.parts) {
    p.size = p.size.map((n) => n * k) as V3
    p.at = [cx + (p.at[0] - cx) * k, cy + (p.at[1] - cy) * k, (p.at[2] - b.min[2]) * k]
  }
  return true
}

/**
 * The plan put together by the code, not the AI: each part where it says it's mounted,
 * standing on the floor, nothing floating, inside the size limit. Small models name the
 * right relations ("the lift is on top of the base, at the back") far more often than
 * they get the coordinates right.
 */
export function settlePlan(plan: ModelPlan): ModelPlan {
  placeAll(plan)
  if (fitLimit(plan)) placeAll(plan)
  toFloor(plan)
  joinFloaters(plan)
  toFloor(plan)
  fitLimit(plan)
  return plan
}

/** A competition robot's drive base, made by the code to the size limit: frame, wheels, bumpers. */
export interface RobotBase {
  limit: V3
  frame: [number, number]
  /** mm, the frame's top above the floor */
  top: number
  wheels: number
  parts: PlanPart[]
}

const BUMPER = 89 // 3.5 in: FRC bumpers, 2.5 in pool noodle on ¾ in plywood
const WHEEL = 152 // 6 in
const TREAD = 38

export function robotBase(limit: V3 | null): RobotBase {
  const lim: V3 = limit ?? [762, 762, 1143]
  const fx = Math.max(250, lim[0] - 2 * (BUMPER + TREAD))
  const fy = Math.max(250, lim[1] - 2 * BUMPER)
  const r = WHEEL / 2
  const frameZ = r - 25
  const frameH = 50
  const gray: V3 = [0.62, 0.64, 0.68]
  const dark: V3 = [0.12, 0.12, 0.12]
  const red: V3 = [0.8, 0.12, 0.12]
  const wy = fy / 2 - r - 20
  const wheel = (name: string, x: number, y: number): PlanPart => ({ name, shape: 'cylinder-x', size: [TREAD, WHEEL, WHEEL], at: [x, y, 0], color: dark, base: true })
  const wx = fx / 2 + TREAD / 2
  const outer = fx + 2 * TREAD
  const parts: PlanPart[] = [
    { name: 'drive_base', shape: 'box', size: [fx, fy, frameH], at: [0, 0, frameZ], color: gray, what: 'the frame: aluminium tube, the drivetrain inside it', base: true },
    wheel('wheel_front_left', -wx, -wy),
    wheel('wheel_front_right', wx, -wy),
    wheel('wheel_back_left', -wx, wy),
    wheel('wheel_back_right', wx, wy),
    { name: 'bumper_left', shape: 'box', size: [BUMPER, fy, 127], at: [-(outer + BUMPER) / 2, 0, 20], color: red, what: 'bumper: pool noodle on plywood, in the alliance colour', base: true },
    { name: 'bumper_right', shape: 'box', size: [BUMPER, fy, 127], at: [(outer + BUMPER) / 2, 0, 20], color: red, base: true },
    { name: 'bumper_front', shape: 'box', size: [outer + 2 * BUMPER, BUMPER, 127], at: [0, -(fy + BUMPER) / 2, 20], color: red, base: true },
    { name: 'bumper_back', shape: 'box', size: [outer + 2 * BUMPER, BUMPER, 127], at: [0, (fy + BUMPER) / 2, 20], color: red, base: true },
  ]
  return { limit: lim, frame: [Math.round(fx), Math.round(fy)], top: Math.round(frameZ + frameH), wheels: 4, parts }
}

const BASE_PART = /^(drive_?base|drive_?train|chassis|frame|base|robot_?base|robot_?frame)(_\d+)?$|wheel|bumper|tire|tyre/

/** The AI's mechanisms on the code's drive base: its own base, wheels and bumpers go (what was on them goes on the frame). */
export function onRobotBase(plan: ModelPlan, base: RobotBase): ModelPlan {
  const gone = new Set(plan.parts.filter((p) => BASE_PART.test(p.name)).map((p) => p.name))
  const keep = plan.parts
    .filter((p) => !gone.has(p.name))
    .map((p) => (!p.on || gone.has(p.on) ? { ...p, on: 'drive_base', side: p.on ? (p.side ?? 'top') : 'top' } : p))
    // "in front of the drive base" is on it at its front edge: the bumpers are round it, and the size limit takes them in
    .map((p) => (p.on === 'drive_base' && p.side && p.side !== 'top' && p.side !== 'bottom' ? { ...p, side: 'top' as const, align: p.side } : p))
  return { ...plan, limit: base.limit, parts: [...base.parts.map((p) => ({ ...p, at: [...p.at] as V3, size: [...p.size] as V3 })), ...keep].slice(0, MAX_PLAN_PARTS + base.parts.length) }
}

/** A competition robot (FRC, FTC, VEX, MinneTrials…), not a humanoid or a robot arm. */
export function isCompetitionRobot(text: string): boolean {
  return /\brobots?\b/i.test(text) && /\b(FRC|FTC|VEX|MinneTrials|competition|game manual|manual|bumpers?|alliance|drive ?(base|train)|match|game( pieces?)?|field|scor(e|es|ing)|autonomous|tele-?op(erated)?|starting (volume|configuration))\b/i.test(text) && !/\b(humanoid|robot arm|robotic arm|android)\b/i.test(text)
}

/** "36” long x 36” wide x 40” tall", "30 x 30 x 45 in", "500 × 400 × 300 mm": the first size limit in the text, in mm (x, y, z). */
export function limitFromText(text: string): V3 | null {
  const n = String.raw`(\d+(?:\.\d+)?)\s*(”|"|''|in(?:ch(?:es)?)?\b|mm\b|cm\b)?\s*(?:long|wide|deep|tall|high|length|width|depth|height|[LWDH]\b)?`
  const m = new RegExp(String.raw`${n}\s*[x×]\s*${n}\s*[x×]\s*${n}`, 'i').exec(text)
  if (!m) return null
  const units = [m[2], m[4], m[6]].filter(Boolean).join(' ').toLowerCase()
  const after = text.slice(m.index + m[0].length, m.index + m[0].length + 12).toLowerCase()
  const k = /mm/.test(units) || /^\s*mm/.test(after) ? 1 : /cm/.test(units) || /^\s*cm/.test(after) ? 10 : /”|"|''|in/.test(units) || /^\s*(in|”|")/.test(after) ? 25.4 : 0
  if (!k) return null
  const [a, b, c] = [m[1], m[3], m[5]].map((v) => Number(v) * k)
  // "long x wide x tall": long is front–back (y)
  const lim: V3 = [b, a, c]
  return lim.every((v) => v >= 50 && v <= 5000) ? lim : null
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
 * Plan the model: the AI's plan, put together by the code (settlePlan), checked and
 * fixed once. A competition robot gets its drive base from the code, sized to the
 * limit in the notes; the AI designs only the mechanisms on it. null if no usable
 * plan came back (then the script is written the old way).
 */
export async function planModel(o: {
  request: string
  notes?: string
  conversation?: string
  pictures?: string
  write: (prompt: string) => Promise<string>
  onTry?: (t: { plan: ModelPlan | null; issues: string[] }) => void
}): Promise<{ plan: ModelPlan; issues: string[] } | null> {
  const told = [o.request, o.notes, o.conversation].filter(Boolean).join('\n')
  const toldLimit = limitFromText([o.notes, o.request, o.conversation].filter(Boolean).join('\n'))
  let robot = isCompetitionRobot(told) ? robotBase(toldLimit) : null
  const settle = (p: ModelPlan | null): ModelPlan | null => {
    if (!p) return null
    if (!robot) return settlePlan(p)
    // no limit in the notes, but the AI found one: the base is made to it
    if (!toldLimit && p.limit && p.limit.every((v) => v >= 200 && v <= 3000)) robot = robotBase(p.limit)
    // only a base, if that's all that came back: still a robot, not nothing
    return settlePlan(onRobotBase(p, robot))
  }
  const first = planPrompt(o.request, { ...o, robot })
  let plan = settle(parsePlan(await o.write(first)))
  if (!plan) plan = settle(parsePlan(await o.write(`${first}\n\nYour last answer wasn't that JSON. Answer with only the JSON.`)))
  if (!plan) {
    o.onTry?.({ plan: null, issues: [] })
    return null
  }
  let issues = planIssues(plan)
  o.onTry?.({ plan, issues })
  if (issues.length) {
    const fixed = settle(parsePlan(await o.write(`${first}\n\n${planReview(plan, issues)}`)))
    if (fixed) {
      const now = planIssues(fixed)
      o.onTry?.({ plan: fixed, issues: now })
      if (now.length <= issues.length && fixed.parts.length >= Math.min(3, plan.parts.length)) [plan, issues] = [fixed, now]
    }
  }
  return { plan, issues }
}
