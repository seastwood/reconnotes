import * as Y from 'yjs'
import { getContent, newId, noteDocName } from '@reconnotes/core'
import type { Ai } from './ai'
import type { Jobs } from './jobs'
import { JobCancelledError, jobSignal, reportAgent, reportProgress } from './jobs'
import type { YourAi } from './yourAi'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import { FORMATS, Sculta, type Format } from './sculta'
import { log } from './log'

/**
 * 3D models in notes
 * ==================
 *
 * A note can hold 3D models (the `model3d` block): a Sculta script, the
 * model built from it (.glb, an attachment) and a picture of it (.png), with
 * every earlier version. Describe one ("a phone stand, 70 mm wide") or a
 * change ("make it taller", "add a hole for an M4 screw") and your AI on the
 * server writes the script – the agents for Ask your notes, so your own by
 * default – Sculta builds it, and if Sculta finds a problem the AI is told
 * what and tries again. A script can be edited by hand too. AI apps can make
 * and change models over MCP, writing the script themselves or asking your AI.
 *
 * Everything lives in the note (synced, offline, in its version history); the
 * files are ordinary attachments (backed up, exported).
 */

export const MODEL_NODE = 'model3d'
const MAX_VERSIONS = 25
const TRIES = 3
/** "Made by": Claude Code on your Claude plan (else an agent's id, or '' for Settings › AI) */
export const CLAUDE_CODE = 'claude'

export interface ModelVersion {
  script: string
  glb: string
  png: string | null
  request: string
  at: number
  by: string
}

export interface ModelInfo {
  modelId: string
  title: string
  script: string
  glb: string | null
  png: string | null
  status: string
  error: string
  versions: ModelVersion[]
}

function walk(el: Y.XmlFragment | Y.XmlElement, fn: (e: Y.XmlElement) => boolean | void): boolean {
  for (const c of el.toArray()) {
    if (!(c instanceof Y.XmlElement)) continue
    if (fn(c) === true || walk(c, fn)) return true
  }
  return false
}

export function findModel(doc: Y.Doc, modelId: string): Y.XmlElement | null {
  let found: Y.XmlElement | null = null
  walk(getContent(doc), (e) => (e.nodeName === MODEL_NODE && e.getAttribute('modelId') === modelId ? ((found = e), true) : false))
  return found
}

export function readModel(el: Y.XmlElement): ModelInfo {
  let versions: ModelVersion[] = []
  try {
    versions = JSON.parse(String(el.getAttribute('versions') ?? '[]')) as ModelVersion[]
  } catch {
    versions = []
  }
  const s = (k: string) => String(el.getAttribute(k) ?? '')
  return { modelId: s('modelId'), title: s('title'), script: s('script'), glb: s('glb') || null, png: s('png') || null, status: s('status'), error: s('error'), versions }
}

export function modelsIn(doc: Y.Doc): ModelInfo[] {
  const out: ModelInfo[] = []
  walk(getContent(doc), (e) => void (e.nodeName === MODEL_NODE && out.push(readModel(e))))
  return out
}

/**
 * The script out of an AI's answer: its ```sculta block (or the whole answer).
 * Local models are loose with fences – `\r\n`, "```sculta pipe", a fence left
 * open, the script on the fence's line, one-backtick `code`, think blocks with
 * code in them – so any backtick fence or quote left over is taken off too.
 */
export function scriptFrom(answer: string): string {
  const text = answer
    .replace(/\r\n?/g, '\n')
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, '')
    .replace(/^[\s\S]*<\/think>/i, '')
  const blocks = [...text.matchAll(/```[ \t]*([^\n`]*)\n([\s\S]*?)(?:```|$)/g)].map((m) => ({ lang: m[1].trim().toLowerCase(), body: m[2] }))
  const block = blocks.find((b) => b.lang.startsWith('sculta')) ?? blocks.filter((b) => b.body.trim()).pop()
  let script = block ? block.body : text
  if (!block) {
    // "```sculta box 1 1 1```" on one line, or `box 1 1 1`
    const inline = /```(?:sculta[\w-]*\s+)?([^`]+)```/i.exec(text) ?? /`([^`\n]+)`/.exec(text)
    if (inline && !/\n/.test(text.trim())) script = inline[1]
  }
  return script
    .split('\n')
    .filter((l) => !/^\s*`{3,}/.test(l))
    .join('\n')
    .replace(/^`+|`+$/g, '')
    .trim()
}

/** `//` comments (C, JS) as Sculta's `#` – only outside "strings". */
export function tidyScript(script: string): string {
  // the spec writes bevel(edges, w), and small models copy `edges` as it is: Sculta wants an edge set
  const edgesNamed = /^\s*edges\s*=(?!=)/m.test(script)
  return script
    .split('\n')
    .map((line) => (edgesNamed ? line : line.replace(/\bbevel\(\s*edges\s*(?=[,)])/g, 'bevel(all')))
    // `def seat = box(…)`: the spec shows `def f(a=1)=expr` and small models put def (or JS's let/var/const)
    // before a plain name – Sculta then wants the def's "(" ("expected '(', got '='")
    .map((line) => line.replace(/^(\s*)(?:def|let|var|const)\s+([A-Za-z_]\w*)\s*=(?!=)/, '$1$2 ='))
    // the spec's "pass --scene (CLI)" copied as a line (`pass --scene`, `chair --scene`), or a bare
    // `pass`: every part is shown already
    .map((line) => (/^\s*(pass|[A-Za-z_]\w*\s+--[a-z][\w-]*)\s*(#.*)?$/.test(line) ? line.replace(/^(\s*)/, '$1# ') : line))
    // Python's math: `math.sin(math.radians(a))` → `sin(a*pi/180)`
    .map((line) =>
      line
        .replace(/\bmath\.(?=[a-z])/g, '')
        .replace(/\b(?:radians|deg2rad)\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g, '(($1)*pi/180)')
        .replace(/\bdegrees\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g, '(($1)*180/pi)'),
    )
    // [(x,y,z) for x,y,z in zip([…], […], […])]: Sculta has no zip, so the points written out
    .map((line) => {
      const m = /\[\s*\(\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)+)\s*\)\s+for\s+\(?\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)+)\s*\)?\s+in\s+zip\(/.exec(line)
      if (!m) return line
      const open = m.index + m[0].length - 1
      const close = closesAt(line, open)
      const vars = m[2].split(',').map((v) => v.trim())
      const outs = m[1].split(',').map((v) => v.trim())
      const lists = close < 0 ? [] : splitArgs(line.slice(open + 1, close)).map((a) => (/^\[.*\]$/.test(a) ? splitArgs(a.slice(1, -1)) : null))
      const end = close < 0 ? -1 : line.slice(close + 1).search(/\S/)
      if (lists.length !== vars.length || lists.some((l) => !l || l.length !== lists[0]!.length) || end < 0 || line[close + 1 + end] !== ']' || outs.some((o) => !vars.includes(o))) return line
      const pts = lists[0]!.map((_, i) => `(${outs.map((o) => lists[vars.indexOf(o)]![i]).join(', ')})`)
      return `${line.slice(0, m.index)}[${pts.join(', ')}]${line.slice(close + 2 + end)}`
    })
    // color(r=1, g=0.5, b=0): Sculta takes the colour positional (r, g, b[, a])
    .map((line) =>
      line.replace(/\bcolor\(\s*r\s*=\s*([^,()]+?)\s*,\s*g\s*=\s*([^,()]+?)\s*,\s*b\s*=\s*([^,()]+?)\s*(?:,\s*a\s*=\s*([^,()]+?)\s*)?\)/g, (_, r, g, b, a) => `color(${[r, g, b, ...(a ? [a] : [])].join(', ')})`),
    )
    .map((line) => {
      let quoted = false
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') quoted = !quoted
        else if (!quoted && line[i] === '/' && line[i + 1] === '/' && (i === 0 || /\s/.test(line[i - 1]))) return `${line.slice(0, i)}#${line.slice(i + 2)}`
      }
      return line
    })
    .join('\n')
}

const NAME_DEF = /^(\s*)([A-Za-z_]\w*)\s*=(?!=)\s*(.*?)\s*$/
const COMPREHENSION = /^\[(.+)\s+for\s+([A-Za-z_]\w*)\s+in\s+range\(\s*(-?\d+)\s*(?:,\s*(-?\d+)\s*)?\)\s*\]\s*(#.*)?$/
/** a 3D path (bezier, nurbs, a list of points): fine for tube/sweep, but it isn't a part */
const PATH_DEF = /^(bezier|nurbs|bspline)\(|^\[\s*\(\s*-?[\d.]/
const SHAPE_CALL = /^\s*(box|cyl|cylinder|prism|cone|frustum|sphere|torus|pipe|hollow_cyl|revolve|extrude2d|loft|sheet|gear|arc_tube|tube|thread|text3d|text|sweep)\(/
/** ops that take one part: `| add(legs)` */
const ONE_PART_OPS = /\|\s*(add|union|cut|sub|diff|intersect)\(\s*([A-Za-z_]\w*)\s*\)/g

/** Where the bracket opened at `i` closes (or the end). */
function closing(s: string, i: number): number {
  let depth = 0
  for (let j = i; j < s.length; j++) {
    if ('([{'.includes(s[j])) depth++
    else if (')]}'.includes(s[j]) && --depth === 0) return j
  }
  return s.length - 1
}

/** A tube radius that suits a path: about a 30th of its size, from the numbers in it. */
function tubeRadius(def: string): number {
  const pts = [...def.matchAll(/\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/g)].map((m) => [1, 2, 3].map((k) => Number(m[k])))
  if (pts.length < 2) return 5
  const span = [0, 1, 2].map((k) => Math.max(...pts.map((p) => p[k])) - Math.min(...pts.map((p) => p[k])))
  const r = Math.hypot(...span) / 30
  return Math.min(40, Math.max(1, Math.round(r * 10) / 10))
}

/**
 * Parts small models make that Sculta can't use, rewritten into ones it can:
 * - `legs = [box(…) | move(i*50,0,0) for i in range(4)]` makes no part at all
 *   (a list isn't one): it becomes legs_0 … legs_3, and `legs | move(…)` or
 *   `| add(legs)` later on are done to each of them.
 * - `back = [seat, rail]` (a list of parts) becomes `seat | add(rail)`.
 * - a path piped into a change (`leg = curve | move(…)`, "pipe into 'move':
 *   expected mesh") is made a tube along it first: `tube(curve, r=…) | move(…)`.
 */
export function fixParts(script: string): string {
  const lists = new Map<string, number[]>() // name → its numbers (legs → [0,1,2,3])
  const paths = new Map<string, number>() // name → tube radius
  const out: string[] = []
  for (const line of script.split('\n')) {
    const d = NAME_DEF.exec(line)
    if (!d) {
      out.push(line)
      continue
    }
    const [, indent, name, value] = d
    let rhs = value
    // a list of parts made with a loop
    const c = COMPREHENSION.exec(rhs)
    if (c) {
      const [, body, v, a, b] = c
      const from = b === undefined ? 0 : Number(a)
      const to = b === undefined ? Number(a) : Number(b)
      // only a list of shapes (a list of numbers or points is fine: tube(pts, r=5))
      if (to - from >= 1 && to - from <= 24 && (body.includes('|') || SHAPE_CALL.test(body))) {
        const ks = Array.from({ length: to - from }, (_, j) => from + j)
        lists.set(name, ks)
        paths.delete(name)
        for (const k of ks) out.push(`${indent}${name}_${k} = ${body.replace(new RegExp(`\\b${v}\\b`, 'g'), k < 0 ? `(${k})` : String(k))}`)
        continue
      }
    }
    // a list of part names
    const names = /^\[\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)+)\s*\]\s*(\|.*)?$/.exec(rhs)
    if (names) {
      const [first, ...rest] = names[1].split(',').map((s) => s.trim())
      rhs = `${first}${rest.map((r) => ` | add(${r})`).join('')}${names[2] ? ` ${names[2]}` : ''}`
    }
    // a list made above, changed as a whole: change each one
    const head = /^([A-Za-z_]\w*)\s*(\|.*)$/.exec(rhs)
    const each = head ? lists.get(head[1]) : undefined
    if (head && each) {
      lists.set(name, each)
      for (const k of each) out.push(`${indent}${name}_${k} = ${head[1]}_${k} ${head[2]}`)
      continue
    }
    rhs = rhs.replace(ONE_PART_OPS, (all, op: string, arg: string) => {
      const ks = lists.get(arg)
      if (ks) return ks.map((k) => `| ${op}(${arg}_${k})`).join(' ')
      const r = paths.get(arg)
      return r ? `| ${op}(tube(${arg}, r=${r}))` : all
    })
    // a path where a part should be
    if (head && paths.has(head[1])) rhs = `tube(${head[1]}, r=${paths.get(head[1])}) ${head[2]}`
    else {
      const call = /^(bezier|nurbs|bspline)\(/.test(rhs) ? rhs.slice(0, closing(rhs, rhs.indexOf('(')) + 1) : ''
      const rest = call ? /^\s*(\|.*)$/.exec(rhs.slice(call.length)) : null
      if (rest) rhs = `tube(${call}, r=${tubeRadius(call)}) ${rest[1]}`
    }
    if (PATH_DEF.test(rhs) && !/\|/.test(rhs)) paths.set(name, tubeRadius(rhs))
    else paths.delete(name)
    lists.delete(name)
    out.push(rhs === value ? line : `${indent}${name} = ${rhs}`)
  }
  return out.join('\n')
}

/** The top-level arguments of a call's inside: `a, f(b, c), d=[1,2]` → three. */
function splitArgs(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '"') quoted = !quoted
    else if (quoted) continue
    else if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) depth--
    else if (ch === ',' && depth === 0) {
      out.push(s.slice(start, i).trim())
      start = i + 1
    }
  }
  if (s.trim()) out.push(s.slice(start).trim())
  return out
}

/** How many numbers the first tuple of a literal list of points has: `[(1,2),…]` → 2. */
function tupleSize(expr: string): number {
  const m = /^\[\s*\(([^()]*)\)/.exec(expr.trim())
  return m ? splitArgs(m[1]).length : 0
}

/**
 * sweep(profile2d, path3d, …) as small models get it wrong ("sweep(): expected
 * list of (a, b) pairs"):
 * - the path first and the profile second: swapped;
 * - a profile of (x, y, z) points: made (x, y);
 * - a circle as the profile (`circle(r)`, or none at all with `r=`): a round
 *   profile, or simply a tube along the path.
 */
export function fixSweeps(script: string): string {
  const kinds = new Map<string, 'path' | 'profile'>()
  const kindOf = (e: string): 'path' | 'profile' | undefined => {
    const t = e.trim()
    if (/^(bezier|nurbs|bspline|helix)\(/.test(t)) return 'path'
    if (/^[A-Za-z_]\w*$/.test(t)) return kinds.get(t)
    const n = tupleSize(t)
    return n === 3 ? 'path' : n === 2 ? 'profile' : undefined
  }
  const round = (r: string) => `[(${r}*cos(i*pi/12), ${r}*sin(i*pi/12)) for i in range(24)]`
  const lists = new Map<string, string>() // name → its [(x, y), …] as written
  /** a profile of plain numbers with no area (all on a line, or under 3 points): a round one as wide */
  const flat = (e: string): string | undefined => {
    const t = (/^[A-Za-z_]\w*$/.test(e.trim()) ? lists.get(e.trim()) : e)?.trim()
    if (!t || !/^\[[\s\d.,()+-]*\]$/.test(t)) return undefined
    const pts = [...t.matchAll(/\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/g)].map((m) => [Number(m[1]), Number(m[2])])
    if (!pts.length || pts.some((p) => p.some((n) => !Number.isFinite(n)))) return undefined
    let area = 0
    for (let i = 0; i < pts.length; i++) {
      const [a, b] = [pts[i], pts[(i + 1) % pts.length]]
      area += a[0] * b[1] - b[0] * a[1]
    }
    if (pts.length >= 3 && Math.abs(area) > 1e-6) return undefined
    const span = Math.max(...[0, 1].map((k) => Math.max(...pts.map((p) => p[k])) - Math.min(...pts.map((p) => p[k]))))
    return round(String(Math.max(1, Math.round((span / 2) * 10) / 10) || 5))
  }
  return script
    .split('\n')
    .map((line) => {
      const d = NAME_DEF.exec(line)
      let out = line
      let from = 0
      for (;;) {
        const at = out.slice(from).search(/\bsweep\(/)
        if (at < 0) break
        const open = from + at + 'sweep'.length
        const close = closing(out, open)
        const args = splitArgs(out.slice(open + 1, close))
        const pos = args.filter((a) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(a))
        const named = args.filter((a) => /^[A-Za-z_]\w*\s*=(?!=)/.test(a))
        const r = named.find((a) => /^(r|radius)\s*=/.test(a))?.replace(/^\w+\s*=\s*/, '')
        const rest = named.filter((a) => !/^(r|radius|profile|path)\s*=/.test(a))
        let profile = named.find((a) => /^profile\s*=/.test(a))?.replace(/^\w+\s*=\s*/, '') ?? pos[0]
        let path = named.find((a) => /^path\s*=/.test(a))?.replace(/^\w+\s*=\s*/, '') ?? (named.some((a) => /^profile\s*=/.test(a)) ? pos[0] : pos[1])
        let call: string | undefined
        if (profile !== undefined && path === undefined && kindOf(profile) === 'path') {
          // sweep(path, r=5): a tube
          call = `tube(${profile}, r=${r ?? 5})`
        } else if (profile !== undefined && path !== undefined) {
          if (kindOf(profile) === 'path' && kindOf(path) !== 'path') [profile, path] = [path, profile]
          const circle = /^circle\(\s*([^,()]+)/.exec(profile.trim())
          if (circle) profile = round(circle[1].trim())
          else if (profile.trim().startsWith('[') && tupleSize(profile) === 3) {
            profile = profile.replace(/\(\s*([^(),]+)\s*,\s*([^(),]+)\s*,\s*[^(),]+\s*\)/g, '($1, $2)')
          }
          // "sweep requires a non-degenerate 2D profile with non-zero area"
          profile = flat(profile) ?? profile
          call = `sweep(${[profile, path, ...rest].join(', ')})`
        }
        const was = out.slice(from + at, close + 1)
        if (call && call !== was) out = out.slice(0, from + at) + call + out.slice(close + 1)
        from = from + at + (call ?? was).length
      }
      if (d) {
        const k = /\|/.test(d[3]) ? undefined : kindOf(d[3])
        if (k) kinds.set(d[2], k)
        else kinds.delete(d[2])
        if (k === 'profile' && d[3].trim().startsWith('[')) lists.set(d[2], d[3])
        else lists.delete(d[2])
      }
      return out
    })
    .join('\n')
}

/**
 * A last line that puts every part together (`chair = seat | back | legs`, `seat + back`,
 * `add(seat, back, legs)`, `group(…)`): Sculta has no such thing ("expected '(', got '|'",
 * "arithmetic: expected number"), and it needn't: every part is shown. Such a line
 * becomes `seat | add(back) | add(legs)` when the name is used further on, else a comment.
 */
export function fixAssembly(script: string): string {
  const parts = new Set<string>()
  const lines = script.split('\n')
  const SHAPE = /^(box|cyl|cylinder|cone|sphere|torus|pipe|revolve|extrude2d|loft|sheet|gear|arc_tube|tube|thread|text3d|sweep)\(/
  return lines
    .map((line, i) => {
      const d = NAME_DEF.exec(line)
      if (!d) return line
      const [, indent, name, value] = d
      const rhs = value.replace(/\s+#.*$/, '')
      let names: string[] | null = null
      const call = /^(add|union|group|combine|merge|assemble)\(\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)+)\s*\)$/.exec(rhs)
      if (call) names = call[2].split(',').map((n) => n.trim())
      else if (/^[A-Za-z_]\w*(\s*[|+]\s*[A-Za-z_]\w*)+$/.test(rhs)) names = rhs.split(/[|+]/).map((n) => n.trim())
      if (names && names.length > 1 && names.every((n) => parts.has(n))) {
        parts.add(name)
        const usedLater = lines.slice(i + 1).some((l) => new RegExp(`\\b${name}\\b`).test(l.replace(/#.*$/, '')))
        if (usedLater) return `${indent}${name} = ${names[0]}${names.slice(1).map((n) => ` | add(${n})`).join('')}`
        return `${indent}# ${line.trim()}  (every part is shown anyway)`
      }
      const head = /^([A-Za-z_]\w*)\b/.exec(rhs)?.[1]
      if (SHAPE.test(rhs) || (head && parts.has(head) && !/^[A-Za-z_]\w*\s*\(/.test(rhs))) parts.add(name)
      else parts.delete(name)
      return line
    })
    .join('\n')
}

/** Where the bracket opened at `i` closes, or -1 if it never does on this line. */
function closesAt(s: string, i: number): number {
  let depth = 0
  let quoted = false
  for (let j = i; j < s.length; j++) {
    if (s[j] === '"') quoted = !quoted
    else if (quoted) continue
    else if ('([{'.includes(s[j])) depth++
    else if (')]}'.includes(s[j]) && --depth === 0) return j
  }
  return -1
}

/**
 * Tubes and placement as qwen3:8b writes them (seen against its real answers):
 * - `| at=(0,-50,0)` as a step of the pipe ("expected '(', got '='"): `| move(0,-50,0)`;
 * - `tube(bezier([…], r=40) | radial(2, r=0)) | mat(…)`: the radius inside the path and
 *   tube's ")" after the changes, or missing ("pipe into 'mat': expected mesh", "bezier():
 *   unknown keyword argument 'r'"): `tube(bezier([…]), r=40) | radial(2, r=0) | mat(…)`;
 * - `move(x=1, y=2, z=3)` (and rot, scale): positional, as Sculta takes them;
 * - `tube(path)` without r= (builds, but paper-thin): a radius that suits the path.
 */
export function fixTubes(script: string): string {
  return script
    .split('\n')
    .map((line) => {
      let out = line
        .replace(/\|\s*at\s*=\s*\(/g, '| move(')
        // move(x=-150, y=0, z=15): Sculta takes these positional only
        .replace(/\b(move|rot|scale)\(\s*((?:[xyz]\s*=\s*[^,()=]+\s*,?\s*){1,3})\)/g, (all, op: string, args: string) => {
          const v: Record<string, string> = {}
          for (const a of splitArgs(args)) {
            const m = /^([xyz])\s*=\s*(.+)$/.exec(a)
            if (!m) return all
            v[m[1]] = m[2].trim()
          }
          const none = op === 'scale' ? '1' : '0'
          return `${op}(${['x', 'y', 'z'].map((k) => v[k] ?? none).join(', ')})`
        })
      let from = 0
      for (;;) {
        const at = out.slice(from).search(/\btube\(\s*(bezier|nurbs|bspline|helix)\(/)
        if (at < 0) break
        const start = from + at
        const open = start + 'tube'.length
        const pathOpen = out.indexOf('(', open + 1)
        const pathClose = closesAt(out, pathOpen)
        if (pathClose < 0) break
        const pathName = out.slice(open + 1, pathOpen).trim()
        const pathArgs = splitArgs(out.slice(pathOpen + 1, pathClose))
        const r = pathArgs.find((a) => /^(r|radius)\s*=/.test(a))?.replace(/^\w+\s*=\s*/, '')
        const path = `${pathName}(${pathArgs.filter((a) => !/^(r|radius)\s*=/.test(a)).join(', ')})`
        const tubeClose = closesAt(out, open)
        const after = out.slice(pathClose + 1)
        let call: string
        let end: number
        if (tubeClose >= 0 && /^\s*(,|\))/.test(after)) {
          // tube(path, …): the radius from the path's inside, or one that suits it
          const tubeArgs = splitArgs(out.slice(pathClose + 1, tubeClose).replace(/^\s*,/, ''))
          const hasR = tubeArgs.some((a) => /^(r|radius)\s*=/.test(a) || !/=/.test(a))
          call = `tube(${[path, ...tubeArgs, ...(hasR ? [] : [`r=${r ?? tubeRadius(path)}`])].join(', ')})`
          end = tubeClose + 1
        } else if (/^\s*\|/.test(after)) {
          // changes inside tube's brackets (closed after them, or never): tube closed after the path
          const middle = tubeClose >= 0 ? out.slice(pathClose + 1, tubeClose) : after
          call = `tube(${path}, r=${r ?? tubeRadius(path)})${middle.replace(/\s+$/, '')}`
          end = tubeClose >= 0 ? tubeClose + 1 : out.length
        } else break
        out = out.slice(0, start) + call + out.slice(end)
        from = start + 'tube('.length
      }
      return out
    })
    .join('\n')
}

/**
 * "line 3: | bevel(): bevel: edge selector matched 0 edges": that line without the bevel
 * (it only rounds edges, and small models repeat it on every try), or null.
 */
export function dropEmptyBevel(script: string, messages: string): string | null {
  const m = /line (\d+):[^\n]*bevel[^\n]*matched 0 edges/.exec(messages)
  if (!m) return null
  const lines = script.split('\n')
  const i = Number(m[1]) - 1
  const line = lines[i]
  if (line === undefined) return null
  const at = line.search(/\|\s*bevel\(/)
  if (at < 0) return null
  const close = closesAt(line, line.indexOf('(', at))
  if (close < 0) return null
  lines[i] = (line.slice(0, at).replace(/\s+$/, '') + ' ' + line.slice(close + 1).replace(/^\s+/, '')).replace(/\s+$/, '')
  return lines.join('\n')
}

/** A line of words, not code (a sentence or list item, not `for i in …:`): "Here is the model:", "1. **Base**: 80 mm", "This makes a stand." */
function looksLikeProse(line: string): boolean {
  const t = line.trim()
  return Boolean(t) && !t.includes('=') && !t.startsWith('|') && !t.startsWith('#') && /^([A-Z]|\d+[.)]|[-*>•])/.test(t) && /[A-Za-z*]{2,}\s+[A-Za-z]{2,}/.test(t)
}

/**
 * Local models often put words around the script – "Here is the model:",
 * a numbered explanation after it – which Sculta can't read
 * ("line 33: unexpected character ':'"). Lines Sculta stops at that are
 * plainly words, not code, are made comments, until it reads the rest
 * (or stops at real code: then the AI is told what to fix).
 */
export async function dropProse(script: string, lint: (s: string) => Promise<{ ok: boolean; messages: string }>, max = 40): Promise<string> {
  let lines = script.split('\n')
  for (let n = 0; n < max; n++) {
    const r = await lint(lines.join('\n'))
    if (r.ok) break
    const m = /line (\d+):/.exec(r.messages)
    const i = m ? Number(m[1]) - 1 : -1
    if (i < 0 || i >= lines.length || !looksLikeProse(lines[i])) break
    lines = [...lines.slice(0, i), `# ${lines[i].trim()}`, ...lines.slice(i + 1)]
  }
  return lines.join('\n')
}

/** The part names a script makes before a line (`seat = …`, `_leg = …`). */
function namesBefore(lines: string[], n: number): string[] {
  const names = lines.slice(0, n).map((l) => /^\s*([A-Za-z_]\w*)\s*=(?!=)/.exec(l)?.[1]).filter((s): s is string => Boolean(s))
  return [...new Set(names)]
}

/**
 * Sculta's messages, with the line it names quoted: small models can't count
 * lines. A name used before it's made ("unknown identifier 'chair'": `chair | add(seat)`)
 * also gets the names there are and how to make a new part.
 */
export function withLine(messages: string, script: string): string {
  const m = /line (\d+):/.exec(messages)
  const lines = script.split('\n')
  const line = m ? lines[Number(m[1]) - 1] : undefined
  if (line === undefined) return messages
  let out = `${messages}\n\nLine ${m![1]} is:\n${line}`
  const unknown = /unknown identifier '([^']+)'/.exec(messages)
  if (unknown) {
    const names = namesBefore(lines, Number(m![1]) - 1)
    const sets = EDGE_SETS[unknown[1]]
    if (sets) return `${out}\n\n'${unknown[1]}' is a placeholder in the spec, not a name: write one of ${sets}, e.g. ${unknown[1] === 'edges' ? 'bevel(all, 2)' : 'extrude(top, 5)'}.`
    out += `\n\n'${unknown[1]}' is used there before anything is assigned to it. Every part must first be made with a line \`name = shape(...) | ...\`${names.length ? `; the names made before that line are: ${names.join(', ')}` : ''}. To join parts into one, write e.g. \`${unknown[1]} = ${names[0] ?? 'seat'} | add(${names[1] ?? 'box(...)'})\` – or just leave them as separate parts: all of them are shown.`
  }
  else if (/expected mesh/.test(messages) && !/\|\s*(mat|color)\(/.test(line.replace(/^[^|]*/, ''))) {
    // the thing piped in isn't a part: a number, a point, a list, a path
    const head = /^\s*(?:[A-Za-z_]\w*\s*=\s*)?([A-Za-z_]\w*)\s*\|/.exec(line)?.[1]
    const def = head ? lines.slice(0, Number(m![1]) - 1).reverse().map((l) => new RegExp(`^\\s*${head}\\s*=(?!=)\\s*(.*)$`).exec(l)?.[1]).find(Boolean) : undefined
    out += `\n\n${head && def ? `'${head}' is \`${def.trim().slice(0, 120)}\`, which` : 'What comes before the first |'} isn't a part (a shape like box, cyl, tube, revolve, loft or sweep). Changes after | (move, rot, add, mat…) only work on a part, not on a number, a point (x,y,z), a list [...] or a path from bezier(...). Make the part first, e.g. \`leg = tube(bezier([...]), r=12) | move(0,0,10)\` or \`seat = box(400, 400, 30) | move(0,0,450)\`, and write each part on its own line (no lists of parts).`
  }
  else if (/expected '\(', got '='/.test(messages) && /^\s*def\b/.test(line)) {
    out += `\n\ndef is only for a function with parameters: \`def leg(x=0) = cyl(15, 450) | move(x, 0, 0)\`, used as \`leg(100)\`. For a part or a number, write the name alone: \`seat = box(400, 400, 30)\`.`
  }
  else if (/sweep\(\): expected list of \(a, b\) pairs/.test(messages)) {
    out += `\n\nsweep's first argument is the cross-section: a list of 2D points [(x,y), ...] (no z, no circle()); the second is the 3D path: bezier([...]) or [(x,y,z), ...]. E.g. \`rail = sweep([(-10,-5),(10,-5),(10,5),(-10,5)], bezier([(0,0,0),(0,80,120),(0,0,240)]))\`. For a round rod along a path, use tube(path, r=10) instead.`
  }
  else if (/expected mesh/.test(messages) && /\b(mat|color)\b/.test(line)) {
    out += `\n\nmat(...) and color(...) change a part, so they go at the end of the line that makes it: \`seat = box(400, 400, 30) | mat("wood", color=(0.6,0.4,0.2))\`. A material can't be made on a line of its own or kept in a name.`
  }
  return out
}

/** What bevel / extrude / inset take where the spec says `edges` / `faces`. */
const EDGE_SETS: Record<string, string> = {
  edges: 'vertical, top_rim, bottom_rim, outer_rim, sharp, all',
  faces: 'top, bottom, sides, all',
}

/** A short script that builds, for small models to follow (a table, not what's usually asked for). */
const EXAMPLE = `units("mm")
# a round side table, 500 mm tall: each part on its own line, name = shape | changes
top = cyl(250, 24, segs=64, z0=476) | bevel(top_rim, 6)
# a curved leg along a bezier curve; a name starting with _ is a helper, not shown
_leg = tube(bezier([(60,0,0),(180,0,150),(40,0,330),(90,0,476)]), r=14)
legs = _leg | radial(3, r=0)
ring = torus(100, 8, at=(0,0,160))`

export function scriptPrompt(spec: string, request: string, current: string, failed?: { script: string; messages: string }): string {
  return [
    'You write 3D models in Sculta-Pipe, the modelling language of Sculta (a headless 3D modelling engine). Sizes are in millimetres unless asked otherwise.',
    spec ? `The language, as Sculta describes it:\n\n${spec}` : 'Write Sculta-Pipe: a pipeline of operations joined by |, e.g. `box 40 30 20 | bevel 2 | shell 2`.',
    current
      ? ''
      : `An example that builds:\n\n\`\`\`sculta\n${EXAMPLE}\n\`\`\`\n\nRules: start with units("mm"). Make each part on its own line as \`name = shape(...) | change | change\`, and only use a name after the line that makes it. Every part is shown together, so a model can be several parts (seat, back, legs). Place parts with at=(x,y,z) or z0=; Z is up. For curves and organic shapes use tube(bezier([...]), r=), sweep(profile, path) (profile: the 2D cross-section as [(x,y),...] points; path: bezier([...]) or [(x,y,z),...]; e.g. \`rail = sweep([(-10,-5),(10,-5),(10,5),(-10,5)], bezier([(0,0,0),(0,80,120),(0,0,240)]))\`), revolve, loft, deform("bend", ...), subsurf and bevel. bevel's first argument is which edges: vertical, top_rim, bottom_rim, outer_rim, sharp or all (e.g. bevel(all, 2)); extrude and inset take top, bottom, sides or all. mat(...) and color(...) go at the end of a part's own line (\`seat = box(400, 400, 30) | mat("wood", color=(0.6,0.4,0.2))\`), never on a line of their own. Changes after | work only on a part: bezier(...) is a path, so use it inside tube(bezier([...]), r=) or sweep, never pipe it. For repeated parts (four legs) use radial, array or mirror on one part, or write each part on its own line: a list [...] makes no part.`,
    current ? `The model's script now:\n\n\`\`\`sculta\n${current}\n\`\`\`\n\nChange it as asked, keeping the rest as it is:` : 'Make this model:',
    request,
    failed ? `Your last script:\n\n\`\`\`sculta\n${failed.script}\n\`\`\`\n\nSculta couldn't build it. It said:\n\n${failed.messages}\n\nFix the script.` : '',
    'Answer with only the whole script, in one ```sculta block: no words before or after it, and no backticks inside it. Comments start with # (never //). Arguments are name=value (never name: value). No Python-style blocks ending in ":" – numbers can be listed with [expr for i in range(n)] and functions are def f(a=1)=expr. No ** (write x*x).',
  ]
    .filter(Boolean)
    .join('\n\n')
}

export class Models3d {
  readonly sculta: Sculta

  constructor(
    private ctx: {
      store: Store
      sync: SyncEngine
      ai: Ai
      jobs: Jobs
      dataDir: string
      yourAi?: YourAi
      /** Claude Code on your Claude plan, as the terminal's user: one answer, no tools (null: not set up) */
      claudeCode?: (prompt: string) => Promise<string>
    },
  ) {
    this.sculta = new Sculta(ctx.dataDir, {
      get: () => ({ auto: ctx.store.getSetting<{ auto: boolean }>('addons.sculta')?.auto ?? false }),
      set: (v) => ctx.store.setSetting('addons.sculta', v),
    })
    this.sculta.startAutoUpdates()
  }

  register() {
    this.ctx.jobs.register('model3d', async (job) => {
      const noteId = String(job.input.noteId ?? '')
      const modelId = String(job.input.modelId ?? '')
      const request = String(job.input.request ?? '').trim().slice(0, 4000)
      const maker = typeof job.input.maker === 'string' ? job.input.maker : ''
      // AI apps over MCP sometimes send the script still in its ``` fence
      const given = typeof job.input.script === 'string' ? job.input.script.slice(0, 100_000) : null
      const handScript = given !== null && given.includes('`') ? scriptFrom(given) : given
      // a note that exists (never a document made up for a wrong id)
      if (!this.ctx.sync.noteMeta().has(noteId)) throw new Error('That note doesn’t exist any more.')
      await this.set(noteId, modelId, { status: 'working', error: '', since: String(Date.now()) })
      try {
        // asked by an AI app: only on the agents apps may use (your own, unless you allow others)
        const keyId = typeof job.input.keyId === 'string' ? job.input.keyId : null
        // (an AI app gets your AI as you've set it up, not Claude on your plan)
        const go = () => this.make(noteId, modelId, request, handScript, keyId ? '' : maker)
        const r = keyId && this.ctx.yourAi ? await this.ctx.yourAi.asApp(go) : await go()
        return { result: { modelId, tries: r.tries }, agent: r.by }
      } catch (e) {
        // cancelled or paused: back as it was (a paused job sets it working again when it resumes)
        const stopped = e instanceof JobCancelledError || jobSignal()?.aborted
        await this.set(noteId, modelId, stopped ? { status: '', error: '' } : { status: 'error', error: (e as Error).message.slice(0, 2000) })
        throw e
      }
    })
  }

  private async set(noteId: string, modelId: string, attrs: Record<string, string> | ((now: ModelInfo) => Record<string, string>)) {
    await this.ctx.sync.change(noteDocName(noteId), (doc) => {
      const el = findModel(doc, modelId)
      if (!el) return
      for (const [k, v] of Object.entries(typeof attrs === 'function' ? attrs(readModel(el)) : attrs)) el.setAttribute(k, v)
    })
  }

  /** Stop here if the job was cancelled or paused (nothing more is written). */
  private check() {
    if (jobSignal()?.aborted) throw new JobCancelledError('cancel')
  }

  /** Write (or take) the script, build it, keep the files and put the new version in the note. */
  private async make(noteId: string, modelId: string, request: string, handScript: string | null, maker = ''): Promise<{ tries: number; by: string }> {
    const doc = this.ctx.sync.getDoc(noteDocName(noteId))
    const el = doc ? findModel(doc, modelId) : null
    if (!el) throw new Error('That 3D model isn’t in the note any more.')
    const current = readModel(el)
    let script = handScript ?? ''
    let by = 'you'
    let built = handScript !== null ? await this.sculta.build(script) : null
    let tries = 0
    if (handScript === null) {
      if (!request) throw new Error('Say what to make, or what to change.')
      reportProgress('Getting Sculta ready…')
      const spec = await this.sculta.spec().catch(() => '')
      let failed: { script: string; messages: string } | undefined
      while (tries < TRIES) {
        tries++
        reportProgress(tries === 1 ? 'Writing the model…' : `Fixing the model (try ${tries} of ${TRIES})…`)
        this.check()
        const { text, agent } = await this.write(scriptPrompt(spec, request, current.script, failed), maker)
        by = agent
        script = fixAssembly(fixTubes(fixSweeps(fixParts(tidyScript(scriptFrom(text))))))
        script = await dropProse(script, (s) => this.sculta.lint(s)).catch(() => script)
        this.check()
        reportProgress('Building it…')
        built = await this.sculta.build(script)
        // a bevel that finds no edges (a cylinder's "vertical") is only looks: built without it
        for (let n = 0; n < 8 && !built.ok; n++) {
          const less = dropEmptyBevel(script, built.messages)
          if (!less) break
          script = less
          built = await this.sculta.build(script)
        }
        if (built.ok) break
        failed = { script, messages: withLine(built.messages, script) }
        log.info(`3D model: try ${tries} didn't build: ${built.messages.split('\n')[0]}\n${script}`)
      }
    }
    if (!built?.ok || !built.files.glb) throw new Error(`Sculta couldn’t build the model${tries > 1 ? ` after ${tries} tries` : ''}: ${built?.messages.split('\n').slice(0, 6).join(' ') || 'no model came out'}`)
    this.check()
    const glb = this.keep(built.files.glb, 'glb', current.title || 'model')
    const png = built.files.png ? this.keep(built.files.png, 'png', current.title || 'model') : null
    const version: ModelVersion = { script, glb, png, request: handScript !== null ? 'edited the script' : request, at: Date.now(), by }
    // as the note is now (a name typed meanwhile, another version added): only what this adds changes
    let title = ''
    await this.set(noteId, modelId, (now) => {
      title = now.title || (request ? request.replace(/[.!]+$/, '').slice(0, 60) : '3D model')
      return { script, glb, png: png ?? '', title, status: '', error: '', versions: JSON.stringify([...now.versions, version].slice(-MAX_VERSIONS)) }
    })
    log.info(`3D model “${title}” built (${tries || 'by hand'}${tries ? ` tr${tries > 1 ? 'ies' : 'y'}` : ''}, ${by})`)
    return { tries, by }
  }

  /** The script from whoever was picked under "Made by": Claude Code on your plan, one of your AI agents, or as Settings › AI says. */
  private async write(prompt: string, maker: string): Promise<{ text: string; agent: string }> {
    if (maker !== CLAUDE_CODE) return this.ctx.ai.writeCode(prompt, maker || undefined)
    if (!this.ctx.claudeCode) throw new Error('Claude Code isn’t set up on the server: it runs as the terminal’s user (Workspace).')
    reportAgent('Claude (your Claude plan)')
    return { text: await this.ctx.claudeCode(prompt), agent: 'Claude' }
  }

  private keep(data: Buffer, format: Format, title: string): string {
    const id = newId()
    const name = `${title.replace(/[^\w -]+/g, '').trim().slice(0, 60) || 'model'}.${format}`
    this.ctx.store.putAttachment({ id, mime: FORMATS[format], name, size: data.length, created_at: Date.now() }, data, 'skipped')
    return id
  }

  /** A new model at the end of a note; it's made by a job (your AI writes it, or the script given is built). */
  async add(noteId: string, o: { title?: string; request?: string; script?: string; maker?: string }, origin: { device?: string | null; keyId?: string } = {}): Promise<{ modelId: string; jobId: string }> {
    const modelId = newId()
    let ok = false
    await this.ctx.sync.change(noteDocName(noteId), (doc) => {
      const el = new Y.XmlElement(MODEL_NODE)
      for (const [k, v] of Object.entries({ modelId, maker: o.maker ?? '', title: o.title ?? '', script: '', glb: '', png: '', status: 'working', since: String(Date.now()), error: '', versions: '[]' })) el.setAttribute(k, v)
      const content = getContent(doc)
      content.insert(content.length, [el, new Y.XmlElement('paragraph')])
      ok = true
    })
    if (!ok) throw new Error('No such note.')
    return { modelId, jobId: this.change(noteId, modelId, o, origin) }
  }

  /** A change to a model: described (your AI rewrites the script) or a new script. Returns the job's id. */
  change(noteId: string, modelId: string, o: { request?: string; script?: string; title?: string; maker?: string }, origin: { device?: string | null; keyId?: string } = {}): string {
    const job = this.ctx.jobs.submit({
      kind: 'model3d',
      title: o.title || o.request?.slice(0, 60) || '3D model',
      noteId,
      input: { noteId, modelId, request: o.request ?? '', ...(o.maker ? { maker: o.maker } : {}), ...(typeof o.script === 'string' ? { script: o.script } : {}), ...(origin.keyId ? { keyId: origin.keyId } : {}) },
      device: origin.device ?? null,
    })
    // the note shows it working (and which job), whoever asked – an AI app too
    void this.set(noteId, modelId, { status: 'working', since: String(Date.now()), job: job.id, error: '' }).catch(() => {})
    return job.id
  }

  /** A model's script as a file to print or open elsewhere (.stl, .3mf, .step, .obj, .glb). */
  async export(script: string, format: Format): Promise<Buffer> {
    const r = await this.sculta.build(script, [format])
    const data = r.files[format]
    if (!data) throw new Error(`Sculta couldn’t make a .${format}: ${r.messages.split('\n').slice(0, 4).join(' ')}`)
    return data
  }
}
