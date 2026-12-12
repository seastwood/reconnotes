import { WORKSPACE_DOC, effectiveFolderId, folderPaths, foldersNamedIn, listFolders, noteDocName, noteToMarkdown } from '@reconnotes/core'
import type { Store } from './store'
import type { SyncEngine } from './sync'
import type { Ai } from './ai'
import type { MeaningIndex } from './semantic'
import { annotateDates, describeDate, dueWindow, findDates, shortDate, startOfToday, timeRange, todayLabel } from './timeRange'
import { aiSkips, noteFilter, unlockedFilter, type Scope } from './access'
import { askRefs } from './askHistory'
import { documentOf } from './references'
import { overviewOf } from './overview'
import { reportPartial, reportProgress } from './jobs'
import { RULE_ID, definesRule, outline, claimMatch, findForClaim, findIn, keyLines, findTextOf, ruleIds, scoreSections, splitSections, type Section } from './sections'

/**
 * Ask your notes
 * ==============
 *
 * Find the notes most related to a question (full-text search over typed
 * text, recognised handwriting, picture text and transcripts), give them to
 * the "Compile notes" agents and ask for an answer that cites them.
 */

export const STOP = new Set(
  'a an and are as at be but by can could much many go goes did do does for from had has have how i if in into is it its me my of on or our so that the their them then there these they this to was we were what when where which who why will with would you your about any all also did didnt dont get got just know like make need should tell than want note notes wrote write written work worked working yesterday today tonight week month last past previous day days morning afternoon evening monday tuesday wednesday thursday friday saturday sunday'.split(
    ' ',
  ),
)

/** an earlier question and answer in a conversation */
export interface AskTurn {
  question: string
  answer: string
  /** the notes that answer used */
  sources?: string[]
}

export interface AskSource {
  n: number
  noteId: string
  title: string
  /** the part of the note it's from (a long note's section: "6.4 Scoring") */
  section?: string
  /** text to find when the note is opened from this source (lands on the passage) */
  find?: string
  /** (while working it out) */
  found?: boolean
}

/** One citation in the answer, in order: where in its source that sentence came from. */
export interface AskCite {
  n: number
  find?: string
}

// kept small: on a home GPU, reading the notes is most of the wait
const PER_NOTE = 3500
const TOTAL = 16000
/** a note this short is read whole, as one source */
const SMALL_NOTE = 1500
/** sections given to the AI at most */
const MAX_SECTIONS = 12
/** an answer saying the notes don't have it */
const NOT_FOUND = /\b(?:don't|do not|doesn't|does not) (?:contain|mention|say|specify|include|state)|not (?:explicitly |directly |clearly )?(?:specified|mentioned|found|included|provided|stated|given|listed)|no (?:information|mention|details?)\b/i

/**
 * A long note cut down to the parts about the question: its first lines,
 * and the lines that share words with it (with a line either side).
 */
const heading = (l: string) => /^#{1,6}\s/.test(l)
const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/

/**
 * The lines of the section a line starts or sits in: what follows it, up to a
 * gap or the next heading – but headings straight after it ("Leadership
 * Meeting" then "10/5/26") belong to it.
 */
function sectionAfter(lines: string[], i: number): number[] {
  const out: number[] = []
  let blanks = 0
  let content = false
  for (let j = i + 1; j < lines.length && j <= i + 30; j++) {
    if (!lines[j].trim()) {
      if (++blanks > 1) break
      continue
    }
    if (heading(lines[j]) && content) break
    if (!heading(lines[j])) content = true
    blanks = 0
    out.push(j)
  }
  return out
}

export function excerpt(md: string, words: string[], limit: number): string {
  if (md.length <= limit) return md
  const lines = md.split('\n')
  const hits = (l: string) => {
    const low = l.toLowerCase()
    return words.some((w) => low.includes(w))
  }
  const keep = new Set<number>([0, 1, 2])
  lines.forEach((l, i) => {
    if (!hits(l)) return
    if (i > 0) keep.add(i - 1)
    keep.add(i)
    for (const j of sectionAfter(lines, i)) keep.add(j)
  })
  let out = ''
  let last = -1
  for (const i of [...keep].sort((a, b) => a - b)) {
    const piece = (last >= 0 && i > last + 1 ? '…\n' : '') + lines[i] + '\n'
    if (out.length + piece.length > limit) break
    out += piece
    last = i
  }
  // nothing matched beyond the start: the beginning of the note
  return out.trim().length > 40 ? out : md.slice(0, limit)
}

export async function askNotes(
  store: Store,
  sync: SyncEngine,
  ai: Ai,
  question: string,
  meaning?: MeaningIndex | null,
  /** the asker's clock: their time zone (Date#getTimezoneOffset) and now */
  when: { tzOffset?: number; now?: number } = {},
  /** which folders: locked ones only if unlocked on the asking device; a chosen set of folders */
  scope: Scope = {},
  /** a follow-up: the questions and answers before it, oldest first (with the notes each used) */
  history: AskTurn[] = [],
  /** what to look for in the notes, when it isn't the question itself (a long instruction around a short request) */
  searchFor?: string,
): Promise<{ answer: string; sources: AskSource[]; cites?: AskCite[]; read?: string[]; agent: string }> {
  const meta = sync.noteMeta()
  const sought = searchFor?.trim() || question
  const allowed = noteFilter(sync, scope)
  const now = when.now ?? Date.now()
  const tz = when.tzOffset ?? 0
  // a follow-up without a time of its own ("and the second one?") keeps the conversation's
  const range = timeRange(question, now, tz) ?? history.map((h) => timeRange(h.question, now, tz)).find(Boolean) ?? null
  const allowedEarly = noteFilter(sync, scope)
  // what's due / overdue: worked out from the dates themselves – no guessing by the AI
  if (isDueQuestion(question)) return dueAnswer(sync, meta, (id) => allowedEarly(id), question, now, tz)
  const usable = (id: string) => {
    const m = meta.get(id)
    // weekly digests only when asked about directly ("Ask about this note")
    return Boolean(m && !m.trashedAt && !m.template && allowed(id) && (!aiSkips(m) || scope.notes?.includes(id)))
  }
  const wordsOf = (q: string) =>
    q
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((w) => w.length >= 3 && !STOP.has(w))
  const ownWords = wordsOf(sought)
  // a follow-up ("what about the first one?") is about what was asked before too
  const words = [...new Set([...ownWords, ...history.flatMap((h) => wordsOf(h.question))])]
  // notes that share words with the question, and notes about the same thing in
  // other words (search by meaning), merged by rank
  // rule numbers asked about (G301, R104…): the notes that have them, first
  const rules = [...new Set([...ruleIds(sought), ...history.flatMap((h) => ruleIds(h.question))])]
  const byRule = rules.length ? store.searchAny(rules.map((r) => r.toLowerCase()), 50).map((h) => h.noteId).filter(usable) : []
  const byWords = store.searchAny(words, 200).map((h) => h.noteId).filter(usable).slice(0, 30)
  const meaningQuery = [...history.map((h) => h.question), sought].join(' ')
  // the closest passages: their notes, and (below) which section of each to read
  const passages = meaning?.available ? (await meaning.searchPassages(meaningQuery, 60)).filter((h) => usable(h.noteId)) : []
  const byMeaning = [...new Set(passages.map((h) => h.noteId))].slice(0, 20)
  const score = new Map<string, number>()
  for (const list of [byWords, byMeaning]) list.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (10 + i)))
  byRule.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 - i / 100))
  // notes in a folder the question names ("what's in my FRC notes?") are read first
  const ws = sync.getDoc(WORKSPACE_DOC)
  const folders = ws ? listFolders(ws) : []
  const paths = folderPaths(folders)
  const live = new Set(paths.keys())
  const named = foldersNamedIn([...history.map((h) => h.question), sought].join(' \n '), folders)
  const folderOf = (id: string) => {
    const m = meta.get(id)
    return m ? effectiveFolderId(m, live) : null
  }
  if (named.ids.size)
    for (const m of [...meta.values()].sort((a, b) => b.updatedAt - a.updatedAt)) {
      const f = folderOf(m.id)
      if (f && named.ids.has(f) && usable(m.id)) score.set(m.id, (score.get(m.id) ?? 0) + (score.has(m.id) ? 0.6 : 0.3 - Math.min(0.2, (now - m.updatedAt) / 864e8)))
    }
  // the notes the earlier answers used come first: a follow-up is usually about them
  const earlier = [...new Set(history.flatMap((h) => h.sources ?? []))].filter(usable)
  earlier.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 - i / 100))
  let ids = [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id)
    .filter(usable)
    .slice(0, 25)
  // "Ask about this note": just those notes, as much of each as fits
  const pinned = (scope.notes ?? []).filter(usable).slice(0, 8)
  // asked about one note: the notes it refers to ("as described in R402 of the FRC manual"), chosen for it –
  // read even in a folder left out of search (you chose them); only a lock keeps them out
  const canRead = unlockedFilter(sync, scope.unlocked)
  const readable = (id: string) => id !== pinned[0] && Boolean(meta.get(id)) && !meta.get(id)!.trashedAt && canRead(id)
  const chosenRefs = pinned.length === 1 ? askRefs(store, pinned[0]).filter(readable) : []
  // the rest of each one's document (a manual split into chapters): read only for the rules the note points to
  const siblings = new Set(chosenRefs.flatMap((id) => documentOf(store, id)).filter((id) => readable(id) && !chosenRefs.includes(id)))
  const refs = [...chosenRefs, ...siblings]
  const isRef = new Set(refs)
  if (pinned.length) ids = [...pinned, ...refs]
  // a question about a time ("yesterday", "last week", "on 10/5"): the notes
  // written or edited then – those that also match its words first
  else if (range) {
    const then = notesActiveIn(store, meta, range.from, range.to).filter(usable)
    ids = [...new Set([...earlier, ...then])].sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0) || meta.get(b)!.updatedAt - meta.get(a)!.updatedAt).slice(0, 8)
  }
  // nothing matched: the latest notes
  if (!ids.length && !range)
    ids = [...meta.values()]
      .filter((n) => usable(n.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 6)
      .map((n) => n.id)
  if (!ids.length && range) return { answer: `You didn't write or edit any notes ${range.label}.`, sources: [], agent: '' }
  if (!ids.length) return { answer: "You don't have any notes yet.", sources: [], agent: '' }

  const sources: AskSource[] = []
  const texts = new Map<number, string>()
  const read = new Set<Section>()
  let rest: Section[] = []
  /** every section of the notes asked about (a whole manual, for "Ask about this note") */
  let everySection: Section[] = []
  /** …and every section before a referenced note was cut to the rules taken from it (its glossary, for terms) */
  let wholeSections: Section[] = []
  /** the rules (and their parts) the main note takes from the notes it refers to */
  let onlyPointed: Map<string, string | null> | null = null
  let context = ''
  const header = (id: string, section: string) => {
    const m = meta.get(id)!
    const path = paths.get(folderOf(id) ?? '')
    // a note referred to: said so, so the AI doesn't take its rules for the main note's
    const only = onlyPointed && [...onlyPointed].map(([r, part]) => (part ? `“${part}” of ${r}` : r)).join(', ')
    const ref = isRef.has(id)
      ? `REFERENCED DOCUMENT (applies only where "${meta.get(pinned[0])?.title || 'the main note'}" points to it${only ? ` – it uses only ${only} from it` : ''}) – `
      : ''
    return `${ref}"${m.title || 'Untitled'}"${section ? ` › ${section}` : ''} (${path ? `in folder ${path.join(' › ')}, ` : ''}created ${shortDate(m.createdAt, tz)}, last edited ${shortDate(m.updatedAt, tz)})`
  }
  const add = (id: string, md: string, sec?: Section) => {
    const n = sources.length + 1
    const section = sec?.path.join(' › ') ?? ''
    // where the answer is: the line most about the question, else the section's heading
    const find = findIn(md, words, rules) ?? (sec ? findTextOf(sec) : null)
    sources.push({ n, noteId: id, title: shortTitle(meta.get(id)!.title), ...(section ? { section } : {}), ...(find ? { find } : {}) })
    texts.set(n, md)
    context += `\n\n=== [${n}] ${header(id, section)} ===\n${md}`
  }
  if (range) {
    // notes about a time are read whole (as much as fits): what happened then
    for (const id of ids) {
      const doc = sync.getDoc(noteDocName(id))
      if (!doc) continue
      // every date explained ("5/4/26 [Mon 4 May 2026, 156 days ago]"): small models can't count days
      const md = annotateDates(excerpt(noteToMarkdown(doc, { attachmentText: true }), words, PER_NOTE), now, tz)
      if (!md.trim()) continue
      if (context.length + md.length > TOTAL) break
      add(id, md)
    }
  } else {
    // the best sections of the best notes: a long note (a manual's page) is
    // read where it's about the question, not from the top
    const all: Section[] = []
    everySection = all
    for (const id of ids) {
      const doc = sync.getDoc(noteDocName(id))
      if (!doc) continue
      // an attached PDF (a manual) whole: it's read by sections, and R402 is far past the start
      const md = annotateDates(noteToMarkdown(doc, { attachmentText: true, attachmentTextLimit: 2_000_000 }), now, tz)
      if (!md.trim()) continue
      if (md.length <= SMALL_NOTE) all.push({ noteId: id, path: [], text: md.trim(), index: 0 })
      else all.push(...splitSections(id, meta.get(id)!.title, md))
    }
    // the main note names what it takes from a referenced one ("as described in the “A. Padding” section of R402"):
    // only that is read from it – the rest of R402, and the referenced document's other rules, don't apply
    wholeSections = [...all]
    if (refs.length) {
      const mainText = all.filter((x) => !isRef.has(x.noteId)).map((x) => x.text).join('\n')
      // another chapter of a chosen reference: only where it defines a rule the note (or the question) names
      if (siblings.size) {
        const named = [...new Set([...[...mainText.matchAll(RULE_ID)].map((m) => m[0]), ...rules])]
        all.splice(0, all.length, ...all.filter((x) => !siblings.has(x.noteId) || named.some((r) => definesRule(x.text, r))))
      }
      const pointed = pointedRules(mainText, all.filter((x) => isRef.has(x.noteId)).map((x) => x.text))
      if (pointed.size) {
        const narrowed: Section[] = all.filter((sec) => !isRef.has(sec.noteId))
        // each rule out of its whole note: a long section is read in pieces, and a rule can run on
        // from one into the next ("R402 … consist of the following:" | "Padding – A minimum of…")
        for (const id of new Set(all.filter((x) => isRef.has(x.noteId)).map((x) => x.noteId))) {
          const secs = all.filter((x) => x.noteId === id).sort((a, b) => a.index - b.index)
          const whole = secs.map((x) => x.text.replace(/^#{1,6}\s.*\(continued\)\s*\n+/, '')).join('\n\n')
          for (const [r, part] of pointed) {
            const at = secs.find((x) => definesRule(x.text, r))
            const text = at ? onlyRules(whole, new Map([[r, part]])) : ''
            if (at && text) narrowed.push({ ...at, text })
          }
        }
        all.splice(0, all.length, ...narrowed)
        onlyPointed = pointed
      }
    }
    const rank = new Map(ids.map((id, i) => [id, i]))
    // a note referred to counts for much less than the one asked about: it fills in, it doesn't compete
    let scored = scoreSections(all, words, rules, { noteRank: rank, passages }).map((x) => (isRef.has(x.noteId) ? { ...x, score: x.score * 0.5 } : x))
    // the question names someone or something ("what did Sydney want…"): the notes that mention
    // them – a section that never does can't be what it's asking about, however many of its
    // other words ("wanted", "do") it shares
    // (a follow-up that names nobody – "how should we prioritize these?" – is about whoever the conversation was)
    const ownNames = namesIn(question).filter((nm) => !STOP.has(nm))
    const names = ownNames.length ? ownNames : [...new Set(history.flatMap((h) => namesIn(h.question)))].filter((nm) => !STOP.has(nm))
    const mentions = (x: Section) => {
      const low = `${meta.get(x.noteId)?.title ?? ''} ${x.path.join(' ')} ${x.text}`.toLowerCase()
      return names.some((nm) => new RegExp(`(?<![\\p{L}\\p{N}])${nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(low))
    }
    if (names.length && !pinned.length && !rules.length && scored.some(mentions)) scored = scored.filter(mentions)
    const matched = scored.some((s) => s.score > 1)
    // nothing really matched (a vague question): each note's start, best notes first
    const order = matched ? [...scored].sort((a, b) => b.score - a.score) : [...scored].sort((a, b) => rank.get(a.noteId)! - rank.get(b.noteId)! || a.index - b.index)
    // a question only about this note (or these): read more of it, and less alike
    const limit = pinned.length ? MAX_SECTIONS + 6 : MAX_SECTIONS
    const cutoff = pinned.length ? 0.2 : 0.4
    let used = 0
    const perNote = new Map<string, number>()
    for (const sec of order) {
      if (used >= limit) break
      // only sections close to the best: one about "robot" in a manual about robots is no match
      if (matched && sec.score < order[0].score * cutoff) break
      // a few sections of one note at most, unless the question is only about it
      const already = perNote.get(sec.noteId) ?? 0
      if (!pinned.length && already >= 4) continue
      if (!matched && already >= 1) continue
      const md = sec.text.length > PER_NOTE ? excerpt(sec.text, words, PER_NOTE) : sec.text
      if (context.length + md.length > TOTAL) continue
      // a small note is one section: cited as the note
      add(sec.noteId, md, sec.path.length || all.filter((x) => x.noteId === sec.noteId).length > 1 ? sec : undefined)
      read.add(sec)
      perNote.set(sec.noteId, already + 1)
      used++
    }
    // a rule the note mentions without saying it ("constructed as in R402 of the FRC manual"):
    // its definition from a note it refers to
    if (refs.length) {
      const mine = all.filter((x) => !isRef.has(x.noteId))
      const mentioned = [...new Set([...read].filter((x) => !isRef.has(x.noteId)).flatMap((x) => [...x.text.matchAll(RULE_ID)].map((m) => m[0])))]
      let added = 0
      for (const r of mentioned) {
        if (added >= 4 || mine.some((x) => definesRule(x.text, r))) continue
        const def = all.find((x) => isRef.has(x.noteId) && !read.has(x) && definesRule(x.text, r))
        if (!def || context.length > TOTAL * 1.25) continue
        add(def.noteId, def.text.length > PER_NOTE ? excerpt(def.text, [r.toLowerCase(), ...words], PER_NOTE) : def.text, def)
        read.add(def)
        added++
      }
    }
    // not read yet, best first: where to look next if the answer isn't in these
    rest = (matched ? order : [...scored].sort((a, b) => b.score - a.score)).filter((x) => !read.has(x) && (pinned.length || x.score > 0))
  }
  // the lines most about the question, first: what a small model would otherwise skim past
  // the lines most about the question – asked about one note (a manual), from anywhere in
  // it, not only the parts read (a part not read becomes a source of its own, so it's cited)
  const keyed: { n: number; line: string }[] = []
  /** the big picture: how the note is laid out (what was read marked), and the terms the key lines use, defined */
  let bigPicture = ''
  // the outline of the note asked about – or of the notes most read – with the parts read marked ★
  const outlineFor = () => {
    const counts = new Map<string, number>()
    for (const x of sources) counts.set(x.noteId, (counts.get(x.noteId) ?? 0) + 1)
    const ids = pinned.length ? pinned.slice(0, 1) : [...counts].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id)
    return ids
      .map((id) => {
        const readPaths = new Set(sources.filter((x) => x.noteId === id && x.section).map((x) => x.section!))
        const out = outline(everySection.filter((x) => x.noteId === id), readPaths)
        const title = meta.get(id)?.title || 'Untitled'
        // what the whole note is, written ahead (see overview.ts)
        const ov = overviewOf(store, id)
        return [ov ? `What "${title}" is (an overview of the whole note):\n${ov}` : '', out ? `How "${title}" is laid out (★ = the parts below):\n${out}` : ''].filter(Boolean).join('\n\n')
      })
      .filter(Boolean)
      .join('\n\n')
  }
  // the CAPITALISED terms the key lines use ("ROBOT VOLUME"), as the notes define them – a glossary, a definitions list
  const termsFor = () => {
    const terms = [...new Set(keyed.slice(0, 6).flatMap((k) => [...k.line.matchAll(TERM)].map((m) => m[0].trim())))].filter((t) => !STOP_TERMS.has(t)).sort((a, b) => b.length - a.length)
    const out: string[] = []
    for (const t of terms) {
      if (out.length >= 5) break
      // a longer term already given covers this one ("ROBOT VOLUME" covers "ROBOT")
      if (out.some((o) => o.startsWith(`- ${t} `) || o.slice(2, o.indexOf(':')).includes(t))) continue
      const def = defineIn(wholeSections, t)
      if (def && !context.includes(def.line.slice(0, 60))) out.push(`- ${t}: ${clip(def.line, 260)} (in "${shortTitle(meta.get(def.noteId)?.title ?? '')}")`)
    }
    return out.length ? `Terms these lines use, as your notes define them:\n${out.join('\n')}` : ''
  }
  if (!range) {
    const pool = new Map(texts)
    const unread = new Map<number, Section>()
    if (pinned.length) {
      const readTexts = new Set(texts.values())
      everySection.forEach((sec, i) => {
        if (!read.has(sec) && !readTexts.has(sec.text)) (pool.set(-1 - i, sec.text), unread.set(-1 - i, sec))
      })
    }
    const added = new Map<Section, number>()
    const noteOfN = (n: number) => (n < 0 ? unread.get(n)?.noteId : sources.find((x) => x.n === n)?.noteId)
    // about this question: its own words and rules – a follow-up's lines aren't the last question's
    // (one that names nothing – "and the second one?" – goes by the conversation's)
    const ownRules = ruleIds(question)
    const keyWords = ownWords.length ? ownWords : words
    const keyRules = ownWords.length || ownRules.length ? ownRules : rules
    for (const l of keyLines(pool, keyWords, keyRules, 4, 0.9, (n) => (isRef.has(noteOfN(n) ?? '') ? 0.5 : 1))) {
      const sec = unread.get(l.n)
      if (sec && !added.has(sec)) {
        add(sec.noteId, sec.text, sec)
        added.set(sec, sources.length)
      }
      keyed.push(sec ? { ...l, n: added.get(sec)! } : l)
    }
    // a key line pointing to a referenced rule for its details ("constructed as described in the “A. Padding” section of R402"):
    // those details right after it – they're the answer as much as it is
    if (onlyPointed) {
      const given = new Set<string>()
      for (let i = 0; i < keyed.length; i++) {
        const k = keyed[i]
        if (isRef.has(noteOfN(k.n) ?? '')) continue
        for (const r of onlyPointed.keys()) {
          if (given.has(r) || !new RegExp(`\\b${r}\\b`).test(k.line)) continue
          let n = sources.find((x) => isRef.has(x.noteId) && definesRule(texts.get(x.n) ?? '', r))?.n
          const def = n === undefined ? everySection.find((x) => isRef.has(x.noteId) && definesRule(x.text, r)) : undefined
          if (n === undefined && !def) continue
          // only when the question is about it: names the rule or the part, or most of its words are the rule's
          // ("can the bumper perimeter have gaps?" isn't about R402's padding, though R12 points to it)
          const part = onlyPointed.get(r)
          const ruleText = norm(n !== undefined ? texts.get(n)! : def!.text)
          const about =
            keyRules.includes(r) ||
            (part !== null && part !== undefined && keyWords.some((w) => norm(part).split(' ').some((p) => p.length > 2 && (p.startsWith(w) || w.startsWith(p))))) ||
            keyWords.filter((w) => ruleText.includes(stem(w))).length >= Math.max(2, Math.ceil(keyWords.length * 0.6))
          if (!about) continue
          if (n === undefined) {
            add(def!.noteId, def!.text.length > PER_NOTE ? excerpt(def!.text, [r.toLowerCase(), ...words], PER_NOTE) : def!.text, def!)
            n = sources.length
          }
          const text = onlyRules(texts.get(n)!, new Map([[r, onlyPointed.get(r) ?? null]]))
          const line = text
            .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
            // a PDF's page footer caught mid-rule ("Section 8 ROBOT Construction Rules (R) V11 84 of 164")
            .replace(/\s(?:Section \d+\b[^•\n]{1,60}?\s)?V\d+(?:\.\d+)?\s+\d+ of \d+(?=\s)/g, ' ')
            .replace(/^\s*[-*]\s+/gm, '• ')
            .replace(/\s+/g, ' ')
            .trim()
          if (!line) continue
          given.add(r)
          keyed.splice(i + 1, 0, { n, line: `(${r} in "${meta.get(noteOfN(n) ?? '')?.title || 'the referenced document'}", which that rule points to) ${line.length > 1200 ? `${line.slice(0, 1200)}…` : line}` })
          i++
        }
      }
    }
    // a line pointing elsewhere in its note ("see section 6.1.7 ZONE SPECIFIC RESTRICTIONS"): that section too
    const followed = new Set<string>()
    for (const k of keyed.slice(0, 6)) {
      const id = noteOfN(k.n)
      if (!id) continue
      for (const m of k.line.matchAll(SECTION_REF)) {
        const num = m[1].replace(/\.$/, '')
        if (followed.size >= 2 || followed.has(`${id}|${num}`) || context.length > TOTAL * 1.25) continue
        const at = (x: Section) => x.noteId === id && (x.path.at(-1) ?? '').startsWith(`${num} `)
        if (sources.some((x) => x.noteId === id && x.section && at({ noteId: id, path: x.section.split(' › '), text: '', index: 0 }))) continue
        // the section (its first piece, or the piece most about the question)
        const secs = everySection.filter(at)
        let sec: Section | undefined = secs.find((x) => keyWords.some((w) => x.text.toLowerCase().includes(w))) ?? secs[0]
        let text = sec ? excerpt(sec.text, keyWords, 1500) : ''
        // not a heading (a PDF's plain line "6.1.7 ZONE SPECIFIC RESTRICTIONS"): from that line on
        if (!sec) {
          const starts = new RegExp(`(?:^|\\n)\\s*(?:\\*\\*)?${num.replace(/\./g, '\\.')}\\s+\\S`)
          sec = everySection.find((x) => x.noteId === id && starts.test(x.text) && !k.line.includes(x.text.slice(0, 80)))
          if (sec) text = sec.text.slice(starts.exec(sec.text)!.index).trim().slice(0, 1500)
        }
        if (!sec || !text) continue
        followed.add(`${id}|${num}`)
        add(sec.noteId, text, sec)
        read.add(sec)
      }
    }
    bigPicture = [outlineFor(), termsFor()].filter(Boolean).join('\n\n')
  }
  const key = (_context: string) => {
    const lines = keyed
    return lines.length
      ? `\n\nThe lines of the notes above most about the question – answer from these first, and give every value in them that answers it (each limit, with when it applies: e.g. one at the start and another during a match):\n${lines.map((l) => `[${l.n}] ${l.line}`).join('\n')}`
      : ''
  }
  // the documents referred to, as the AI is told: those chosen, and the other chapters read from
  const refsNamed = () => [...new Set([...chosenRefs, ...sources.map((x) => x.noteId).filter((id) => siblings.has(id))])]
  const promptFor = (context: string) => `Answer the question using only the notes below (my own notes). Lines starting with ✍️ are handwriting, 📷 text from pictures and 🎙️ recordings.

- Start with the answer, not a restatement of the question. Then explain it: give every relevant detail the notes give – each value with its unit, and the conditions it applies under (for example one limit at the start and another during a match).
- When the answer is several things, write a Markdown list, one item per line starting with "- ". Include every item the notes give – don't leave any out or merge them.
- When the question asks what to do (tasks, to-dos, next steps), write a checklist instead: one task per line starting with "- [ ] ".
- When asked which notes there are or what was worked on, list each note by its title with a short summary of what's in it.
- After each fact or item, cite the note it came from like [1] or [2][3].
- If the notes don't contain the answer, say so plainly – don't guess or use outside knowledge.${
    refs.length
      ? `\n- "${meta.get(pinned[0])?.title || 'The main note'}" is the main document; ${refsNamed().map((id) => `"${meta.get(id)?.title || 'Untitled'}"`).join(', ')} ${refsNamed().length === 1 ? 'is' : 'are'} referred to by it. The main document decides: a referenced document's rule applies only where the main document points to it (e.g. "as described in R402"). Where the main document says something itself, or the two differ, give the main document's rule – not the referenced one's. When a fact comes from a referenced document, say so ("in the FRC manual…"). Where the main document points to a referenced rule for details ("constructed as described in R402"), give those details from it – each value with its unit.`
      : ''
  }
- Don't draw conclusions the notes don't state: a rule only allows or forbids what it says. When no line answers the question directly, say so, and give what the notes do say about it (including any exceptions, like gaps that are allowed).
- Don't add details the notes don't say (dates, days, names, what happened at a meeting). Repeat items in the note's own words.
- Before answering, work out what each line you use is – a requirement, a penalty, a definition, an exception, an example or a question and answer – from where it is in the note (its section) and what it says, and answer with that in mind. Where a line points to a section or uses a defined term given below, use what it points to.
- Read a table's values with their column heading: "+10 Pts" under PENALTY is a penalty against the team that broke the rule, not points it earns.
- Answer in the language of the question.

Today is ${todayLabel(now, tz)}.${range && !pinned.length ? `\nThe question is about ${range.label}: the notes below are the ones written or edited then.` : ''}

${
    history.length
      ? `Earlier in this conversation (the new question may refer to it):\n${history.map((h) => `Q: ${h.question}\nA: ${h.answer.slice(0, 1500)}`).join('\n\n')}\n\n`
      : ''
  }${history.length ? 'Follow-up question' : 'Question'}: ${question}

Notes:${context}${key(context)}${bigPicture ? `\n\n${bigPicture}` : ''}

${history.length ? 'Follow-up question' : 'Question'} (again): ${question}`

  // the answer as it's written: the app shows it growing, with its citations linked
  // a question that needs reasoning, not a lookup: the AI thinks it through first (see needsReasoning)
  const reason = needsReasoning(question)
  if (reason) reportProgress('Thinking it through…')
  let { text: raw, agent } = await ai.ask(promptFor(context), (soFar) => reportPartial({ answer: listify(soFar), sources }), { reason })
  // not in what was read: a second look, in the sections not read yet (a manual
  // can say "no taller than 18 in." where the question asked for "max height")
  if (NOT_FOUND.test(raw) && rest.length) {
    context = ''
    let more = 0
    for (const sec of rest) {
      if (more >= MAX_SECTIONS) break
      const md = sec.text.length > PER_NOTE ? excerpt(sec.text, words, PER_NOTE) : sec.text
      if (context.length + md.length > TOTAL) continue
      add(sec.noteId, md, sec.path.length || sec.index > 0 ? sec : undefined)
      more++
    }
    if (more) {
      // the first answer stays on screen while it looks (wiping it to write another looked like a restart)
      reportProgress('Not in the first part it read – looking further…')
      reportPartial({ answer: listify(raw), sources, looking: 'Not in the first part it read – looking further…' })
      const again = await ai.ask(promptFor(context), undefined, { reason })
      // found it there: that answer; else the first one stands
      if (!NOT_FOUND.test(again.text)) ({ text: raw, agent } = again)
    }
  }
  // the AI's own list of citations at the end ("Citations: 1 R401…"): the sources are listed under the answer already
  let text = listify(raw).replace(/\n+\s*(?:\*\*)?(?:citations|sources|references)(?:\*\*)?:?(?:\*\*)?\s*\n(?:\s*(?:[-*]\s*)?\[?\d+\]?[.):]?\s[^\n]*\n?)+\s*$/i, '')
    // …or on one line ("Citations: [1][5][9]")
    .replace(/\n+\s*(?:\*\*)?(?:citations|sources|references)(?:\*\*)?:?(?:\*\*)?[ \t]*(?:\[\d+\][\s,]*)+$/i, '')
  // the list items of the note sections the question is about, that the answer left out
  // (a yes/no question isn't asking for a list)
  const yesNo = /^\s*(?:can|could|is|are|was|were|does|do|did|should|may|must|will|would|has|have)\b/i.test(question)
  const missing = yesNo || !/^\s*(?:[-*]|\d+[.)])\s/m.test(text) ? [] : missingItems(text, sectionItems(texts, ownWords))
  if (missing.length && !/don't contain|do not contain|doesn't contain|no information|not (?:found|mentioned)/i.test(text)) {
    const box = /^\s*- \[ \]/m.test(text) ? '- [ ] ' : '- '
    text += `\n\nAlso in your notes:\n${missing.map((m) => `${box}${m.text} [${m.n}]`).join('\n')}`
  }
  // a citation by name ("[4 MATCH PLAY › 4.7 DRIVE TEAM]"): by its number
  text = citeByNumber(text, sources)
  // the note's own title quoted in the answer ('in "Manual 10-6-26"') says nothing – and its numbers mislead the citations
  for (const t of new Set(sources.map((x) => x.title).filter((t) => t.length >= 4)))
    text = text.replace(new RegExp(`\\s*(?:\\b(?:in|from|of|see)\\s+)?(?:the\\s+)?["“'‘]${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["”'’](?:\\s+(?:note|manual|document))?`, 'g'), '')
  // a citation to a source that doesn't say it, when another one does: that one
  text = recite(text, texts, sources)
  // …and by the figures it gives (2.25 in., 4 ½ in.), which another source has and the cited one hasn't
  text = reciteByFigures(text, texts)
  // …and a short list item ("Walk dogs"), by which source has its words
  text = reciteByWords(text, texts)
  // a fact without a citation: cited to the source it came from
  text = autoCite(text, texts)
  // the AI's own reasoning ("it can be inferred that…"): marked as such, not cited to a note that doesn't say it
  text = markInference(text)
  // a sentence whose facts come only from a note referred to: labelled with it, so it isn't taken for the main note's rule
  if (refs.length) text = labelRefs(text, (n) => sources.find((x) => x.n === n)?.noteId, (id) => (isRef.has(id) ? shortTitle(meta.get(id)?.title ?? '') : null))
  // "no rules are stated in the notes [1][2]": what the notes don't say isn't cited to them
  text = unciteAbsence(text)
  // "in [8] and [8]": in [8]
  text = text.replace(/\[(\d+)\](\s*(?:,\s*and|,|and|&)\s*\[\1\])+/g, '[$1]')
  // what the answer left out of the lines most about the question (a small model
  // often answers from one passage): added, each linked to where it is
  if (!range) {
    const key = keyed
    // the best line gives figures (40”, 60”): only lines that give figures too
    const figures = /\d/.test(key[0]?.line ?? '')
    // a referenced rule's details the answer already gives (it cites them): not quoted again
    const given = (l: { n: number; line: string }) => l.line.startsWith('(') && isRef.has(sources.find((x) => x.n === l.n)?.noteId ?? '') && new RegExp(`\\[${l.n}\\]`).test(text)
    const quote = key.filter((l) => (!figures || /\d/.test(l.line)) && !quoted(text, l.line) && !given(l)).slice(0, 4)
    // a "no" when the most relevant rule says something is permitted: the answer may be wrong – say so
    if (yesNo && key[0] && saysNo(text) && PERMITS.test(key[0].line))
      text += `\n\n**Check this:** the answer says no, but the note’s most relevant line allows some of it (“${clip(sentencesOf(key[0].line).find((x) => PERMITS.test(x)) ?? key[0].line, 200)}”) [${key[0].n}].`
    if (quote.length)
      text += `\n\n${pinned.length === 1 && quote.every((l) => sources.find((x) => x.n === l.n)?.noteId === pinned[0]) ? 'From the note' : 'From your notes'}:\n${quote.map((l) => `- ${clip(l.line, /^\(?[A-Z]{1,3}\d{1,4}\b/.test(l.line) ? 1200 : 320)} [${l.n}]`).join('\n')}`
  }
  // each citation: the line of its source the sentence before it came from
  const cites = citeFinds(text, texts)
  for (const c of cites) {
    const src = sources.find((x) => x.n === c.n)
    // the source's link: where its first citation came from (a rule asked about: its definition, as found)
    if (src && c.find && !src.found && !rules.length) (src.find = c.find), (src.found = true)
  }
  for (const src of sources) delete src.found
  // keep only sources the answer actually cites – or, if it cites none, the notes it plainly drew on
  const cited = new Set(cites.map((c) => c.n))
  // what was read, for "Read N parts of the note" under the answer
  const readParts = sources.map((s) => (s.section ? s.section : s.title))
  return { answer: text, sources: cited.size ? sources.filter((s) => cited.has(s.n)) : usedSources(text, sources, texts), cites, read: readParts, agent }
}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * A question that needs reasoning – a judgement from rules, a consequence, a comparison, a why – not
 * a lookup ("what is the max height?"). Those get thinking time; lookups don't need it.
 */
export function needsReasoning(question: string): boolean {
  const q = question.trim().toLowerCase()
  // yes/no about what's allowed, or what follows: "can we…", "is it legal…", "would this…", "do I have to…"
  if (/^(?:can|could|may|might|should|would|will|must|is it|are we|am i|are they|is (?:a|an|the|this|that|my|our)|do (?:we|i|they|you)|does (?:a|an|the|this|that|it|my|our)|did|have to|has to)\b/.test(q)) return true
  // why, what if, consequences, comparisons, exceptions
  if (/\b(?:why|how come|what (?:happens|if|would)|what's the difference|difference between|compare|compared|versus|vs\.?|better|worse|instead of|exception|loophole|allowed|legal|illegal|permitted|violat\w*|count(?:s)? as|still (?:count|legal|allowed)|if (?:we|i|they|our|my|a|an|the)\b|strategy|best way|should we)\b/.test(q)) return true
  return false
}

/** "see section 6.1.7", "per Section 4.6", "(section 7.2 GENERAL ROBOT DESIGN)" – one section, not "Sections 5 and 6" */
const SECTION_REF = /\b(?:see|per|in|under|refer to|described in|listed in)?\s*(?:section|§)\s*(\d+(?:\.\d+){0,3}\.?)(?!\s*(?:and|or|-|–|to)\s*\d)/gi

/** A term a manual writes in capitals ("ROBOT VOLUME", "MATCH"): one to three words. */
const TERM = /\b[A-Z][A-Z'’-]{2,}(?:\s+[A-Z][A-Z'’-]{1,}){0,2}\b/g
const STOP_TERMS = new Set(['PENALTY', 'NOTE', 'NOTES', 'FAQ', 'TBD', 'AND', 'THE', 'FOR', 'NOT', 'YES', 'PTS', 'FRC', 'FIRST', 'USA', 'LED', 'CAN', 'PWM', 'USB', 'PDF'])

/** Where a term is defined: a line that starts with it and then says what it is ("ROBOT VOLUME: …", "| MATCH | a 2:30 period … |"). */
export function defineIn(sections: Section[], term: string): { noteId: string; line: string } | null {
  const t = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const starts = new RegExp(`^\\s*(?:[-*]\\s+|#{1,6}\\s+|\\|\\s*)?(?:\\*\\*)?${t}s?(?:\\*\\*)?\\s*(?:[:–—|]|-\\s|\\(|\\s(?:is|are|means|refers to)\\s)`)
  for (const sec of sections)
    for (const raw of sec.text.split('\n')) {
      if (!starts.test(raw)) continue
      const line = raw.replace(/^\s*[-*|#\s]+/, '').replace(/\*\*/g, '').replace(/\s*\|\s*/g, ' – ').replace(/[\s–]+$/, '').trim()
      // a definition says something: not a heading of the term alone
      if (line.length >= term.length + 15 && line.length <= 600) return { noteId: sec.noteId, line }
    }
  return null
}


/**
 * The rules a main document takes from the documents it refers to – those it
 * names without defining them, that one of them defines – each with the part
 * of it it names, if it names one ("the “A. Padding” section of R402").
 */
export function pointedRules(mainText: string, refTexts: string[]): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (const r of new Set([...mainText.matchAll(RULE_ID)].map((m) => m[0]))) {
    if (definesRule(mainText, r) || !refTexts.some((t) => definesRule(t, r))) continue
    const part = new RegExp(`["“]([^"”\\n]{2,60})["”]\\s+(?:section|part|portion|paragraph|subsection)s?\\s+(?:of|in|from)\\s+(?:the\\s+)?${r}\\b`, 'i').exec(mainText)?.[1]?.trim() ?? null
    out.set(r, part)
  }
  return out
}

/** A referenced section cut to the rules taken from it (and their parts); '' when it has none of them. */
export function onlyRules(text: string, pointed: Map<string, string | null>): string {
  const lines = text.split('\n')
  const ruleAt = (l: string) => /^\s*(?:#{1,6}\s*|[-*]\s+|\*\*|\*|>\s*)*([A-Z]{1,3}\d{1,4})\b/.exec(l)?.[1] ?? null
  const out: string[] = []
  for (const [r, part] of pointed) {
    const start = lines.findIndex((l) => ruleAt(l) === r)
    if (start < 0) continue
    let end = start + 1
    while (end < lines.length && !/^#{1,6}\s/.test(lines[end]) && !(ruleAt(lines[end]) && ruleAt(lines[end]) !== r)) end++
    let block = lines.slice(start, end)
    if (part) {
      // the rule's opening, then only that part: "A. Padding: …" up to "B. …" – or, its letters lost
      // (a PDF's list), "• Padding – …" up to "• Backing – …"
      const label = part.replace(/[.:\s]+$/, '').toLowerCase()
      const name = label.replace(/^\(?[a-z][.)]\s*/, '')
      const lettered = (l: string) => /^\s*(?:[-*]\s+|\*\*)?\(?[A-Z][.)]\s/.test(l)
      const named = (l: string) => /^\s*[-*]\s+\**\p{Lu}[\p{L}]+(?:[ /&][\p{L}]+){0,3}\**\s*[–—:-]\s/u.exec(l)
      // …or without the bullets too (a PDF's plain lines: "Padding – A minimum of…")
      const plain = (l: string) => /^\s*\**\p{Lu}[\p{L}]+(?:[ /&][\p{L}]+){0,3}\**\s*[–—]\s/u.exec(l)
      let partAt = lettered
      let from = block.findIndex((l) => lettered(l) && l.toLowerCase().replace(/\*/g, '').includes(label))
      if (from < 0) {
        partAt = (l) => Boolean(named(l))
        from = block.findIndex((l) => named(l)?.[0].replace(/[-*\s–—:]+/g, ' ').trim().toLowerCase() === name)
      }
      if (from < 0) {
        partAt = (l) => Boolean(plain(l))
        from = block.findIndex((l) => plain(l)?.[0].replace(/[-*\s–—:]+/g, ' ').trim().toLowerCase() === name)
      }
      if (from > 0) {
        let to = from + 1
        while (to < block.length && !partAt(block[to])) to++
        const opening = block.slice(0, block.findIndex((l) => partAt(l)))
        // (cut down already – read again for the lines most about the question: the note once)
        block = [...opening, ...block.slice(from, to).filter((l) => !l.startsWith('(Only “')), `(Only “${part}” of ${r} applies here – the main document points to that part alone.)`]
      }
    }
    out.push(block.join('\n').trim())
  }
  return out.join('\n\n')
}

/** Citations written as a note's title or section instead of its number: the number. */
export function citeByNumber(answer: string, sources: AskSource[]): string {
  let dropped = false
  const out = answer.replace(/\[([^\]\n]*\p{L}[^\]\n]*)\](?!\()/gu, (m, inner: string) => {
    // a checkbox, or a word in brackets
    if (/^\s*[xX ]?\s*$/.test(inner) || inner.length < 4) return m
    const said = norm(inner)
    const last = norm(inner.split('›').pop() ?? inner)
    const hit =
      sources.find((s) => s.section && norm(s.section) === said) ??
      sources.find((s) => s.section && last.length >= 4 && norm(s.section.split('›').pop()!) === last) ??
      sources.find((s) => s.section && (norm(s.section).endsWith(said) || said.endsWith(norm(s.section)))) ??
      sources.find((s) => !s.section && norm(s.title) === said)
    if (hit) return `[${hit.n}]`
    // a section not among what was read: no citation (a wrong link is worse than none)
    if (/›|^\s*\d/.test(inner) || sources.some((s) => norm(s.title) && said.startsWith(norm(s.title)))) return (dropped = true), '\u0000'
    return m
  })
  if (!dropped) return out
  // what pointed at it goes too: "… 60 inches as per the rules outlined in ⟨⟩ and ⟨⟩." → "… 60 inches."
  return out
    .replace(/\u0000(?:\s*(?:,|and|or)\s*\u0000)*/g, '\u0000')
    .replace(/(?:,?\s+(?:as|per|according|to|outlined|stated|described|specified|in|from|under|by|see|the|rules?|sections?|of))*\s*\u0000/gi, '')
}

/**
 * Where sentences end: at ". " (or "!", "?") before a capital, a quote or a
 * list – not at "4 in. (~101 mm)", "e.g. this", "10.5" – and at new lines.
 */
function sentenceEnds(t: string): number[] {
  const out: number[] = []
  for (const m of t.matchAll(/[.!?](?=\s)|\n/g)) {
    const i = m.index!
    if (m[0] !== '\n') {
      if (m[0] === '.' && /(?:^|[^\p{L}])(?:in|ft|lbs?|oz|mm|cm|kg|sec|min|max|approx|no|vs|etc|fig|e\.g|i\.e)$/iu.test(t.slice(Math.max(0, i - 8), i))) continue
      // a lettered part or an initial ("“A. Padding”", "R. Smith"): not the end of a sentence
      if (m[0] === '.' && /(?:^|[^\p{L}])\p{Lu}$/u.test(t.slice(Math.max(0, i - 3), i))) continue
      const next = /\S/.exec(t.slice(i + 1))?.[0]
      if (next && !/[\p{Lu}"“*\-#>]/u.test(next)) continue
    }
    out.push(i + 1)
  }
  return out
}

/** A rule line that allows something. */
const PERMITS = /\b(?:are|is) (?:permitted|allowed)\b|\bmay\b(?! not)|\bpermitted\b/i
/** An answer whose first sentence says no. */
const saysNo = (answer: string) => {
  const first = answer.split(/(?<=[.!?])\s/)[0] ?? ''
  // "No, unless…" / "No, if it would…": a condition is given – not a flat no
  return /\b(?:no\b|cannot|can't|can not|not (?:allowed|permitted)|prohibited|forbidden|must not|isn't allowed)\b/i.test(first) && !/\b(?:unless|except|only if|as long as|provided that|other than|if (?:it|the|they|you|this|that|a|an)|when (?:it|the|they))\b/i.test(first)
}

/** Sentences cited only to notes referred to: "*(2025 FRC Game Manual)*" in front. */
export function labelRefs(answer: string, noteOf: (n: number) => string | undefined, refTitle: (noteId: string) => string | null): string {
  const cuts = [0, ...sentenceEnds(answer), answer.length].filter((x, i, a) => i === 0 || x > a[i - 1])
  let out = ''
  for (let k = 0; k + 1 < cuts.length; k++) {
    const sentence = answer.slice(cuts[k], cuts[k + 1])
    const titles = [...sentence.matchAll(/\[(\d+)\]/g)].map((m) => {
      const id = noteOf(Number(m[1]))
      return id ? refTitle(id) : null
    })
    if (!titles.length || titles.some((t) => !t) || /^\s*\*\(/.test(sentence.replace(/^\s*(?:[-*]\s+|\d+[.)]\s+)/, ''))) {
      out += sentence
      continue
    }
    const lead = /^\s*(?:[-*]\s+|\d+[.)]\s+)?/.exec(sentence)![0]
    out += `${lead}*(${[...new Set(titles)].join(', ')})* ${sentence.slice(lead.length).replace(/^\s+/, '')}`
  }
  return out
}

/** Words an answer uses when it reasons beyond what the notes say. */
const INFERENCE = /\b(?:it can be (?:inferred|assumed|concluded)|can be inferred|(?:this|which|these|that) (?:suggests?|implies|indicates?)|(?:suggests?|implies) that|it (?:is|seems) (?:clear|likely|reasonable|safe to (?:say|assume))|presumably|theoretically|it would seem|one could (?:argue|assume)|by extension|we can (?:infer|assume|conclude)|(?:further )?(?:support|reinforc|strengthen)\w* (?:the idea|the notion|this|that)|could (?:be (?:seen|interpreted|considered|viewed)|imply)|would (?:likely|probably|presumably)|likely (?:violates?|be|not|means?)|there (?:is|are) no (?:provisions?|allowances?|exceptions?) (?:for|allowing)|in other words|this means that|indirectly|would (?:violate|break|breach|create|cause|result in|be (?:a )?(?:violation|against|illegal|prohibited|not allowed))|(?:therefore|thus|hence),? (?:any|it|this|a|the robot))\b/i

/**
 * Sentences where the AI reasons past the notes ("Given these points, it can be inferred
 * that…"): marked as its inference, and without citations – the note doesn't say it.
 */
export function markInference(answer: string): string {
  const cuts = [0, ...sentenceEnds(answer), answer.length].filter((x, i, a) => i === 0 || x > a[i - 1])
  let out = ''
  for (let k = 0; k + 1 < cuts.length; k++) {
    const sentence = answer.slice(cuts[k], cuts[k + 1])
    if (!INFERENCE.test(sentence)) {
      out += sentence
      continue
    }
    const lead = /^\s*(?:[-*]\s+|\d+[.)]\s+)?/.exec(sentence)![0]
    const body = sentence.slice(lead.length).replace(/\s*\[\d+\]/g, '')
    out += `${lead}*(Not stated in the note – the AI's inference:)* ${body.replace(/^\s+/, '')}`
  }
  return out
}

/** A text's sentences. */
const sentencesOf = (t: string) => {
  const cuts = [0, ...sentenceEnds(t), t.length]
  return cuts.slice(1).map((e, i) => t.slice(cuts[i], e).trim()).filter(Boolean)
}

/** Each sentence (or list item) of the answer without a citation: cited to the source line it matches best. */
export function autoCite(answer: string, texts: Map<number, string>): string {
  const cuts = [0, ...sentenceEnds(answer), answer.length].filter((x, i, a) => i === 0 || x > a[i - 1])
  let out = ''
  for (let k = 0; k + 1 < cuts.length; k++) {
    const sentence = answer.slice(cuts[k], cuts[k + 1])
    const body = sentence.replace(/\s+$/, '')
    const tail = sentence.slice(body.length)
    if (body.trim().length < 12 || /\[\d+\]/.test(body)) {
      out += sentence
      continue
    }
    let best: { n: number; score: number } | null = null
    for (const [n, text] of texts) {
      const m = claimMatch(text, body)
      if (m && m.score > (best?.score ?? 0)) best = { n, score: m.score }
    }
    out += !best ? sentence : /[.!?]$/.test(body) ? `${body.slice(0, -1)} [${best.n}]${body.slice(-1)}${tail}` : `${body} [${best.n}]${tail}`
  }
  return out
}

/** A line the answer already quotes (near enough word for word). */
function quoted(answer: string, line: string): boolean {
  const a = norm(answer)
  const l = norm(line)
  return a.includes(l.slice(0, Math.min(l.length, 80)))
}

/** A long line cut at a word, for a list under the answer. */
const clip = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n).replace(/\s+\S*$/, '')}…`)

/** Where a citation's sentence is: (a sentence ends at ". " or a new line – not at the point in "10.5"). */
function sentenceAround(answer: string, at: number, len: number): string {
  const ends = [0, ...sentenceEnds(answer), answer.length]
  // small models cite mid-sentence: "…based on rule R01 [7], which states that the ROBOT must not…"
  let start = 0
  for (const e of ends) if (e <= at && answer.slice(e, at).trim()) start = e
  const end = ends.find((e) => e > at + len && answer.slice(at + len, e).trim()) ?? answer.length
  return answer.slice(start, end).replace(/\[\d+\]/g, ' ')
}

/** Every fraction character, as a number (½, ⅝, …). */
const FRACTION: Record<string, number> = {
  '½': 1 / 2, '⅓': 1 / 3, '⅔': 2 / 3, '¼': 1 / 4, '¾': 3 / 4, '⅕': 1 / 5, '⅖': 2 / 5, '⅗': 3 / 5, '⅘': 4 / 5, '⅙': 1 / 6, '⅚': 5 / 6,
  '⅐': 1 / 7, '⅛': 1 / 8, '⅜': 3 / 8, '⅝': 5 / 8, '⅞': 7 / 8, '⅑': 1 / 9, '⅒': 1 / 10,
}
const FRACTION_CHARS = `[${Object.keys(FRACTION).join('')}]`
/**
 * The figures a text gives, as numbers – "2 ¼", "2¼", "2 1/4", "2-1/4", "2.25" and "2,25" alike, "3/4"
 * and "⅝" on their own too. Not rule numbers (R12), citations ([1]), nor small whole numbers (1, 2) –
 * they're everywhere. (Numbers, not units: "57 mm" isn't "2.25 in.")
 */
export function figuresIn(t: string): number[] {
  const s = t
    .replace(/\[\d+\]/g, ' ')
    .replace(/\u2044/g, '/') // the fraction slash
    // a whole number and a fraction character: "2 ¼", "2¼", "2-¼"
    .replace(new RegExp(`(\\d+)[\\s-]*(${FRACTION_CHARS})`, 'g'), (_, a: string, f: string) => ` ${Number(a) + FRACTION[f]} `)
    // a whole number and a typed fraction: "2 1/4", "2-1/4"
    .replace(/(?<![\d/.])(\d+)[\s-]+(\d+)\/(\d+)(?![\d/])/g, (m, a: string, b: string, c: string) => (Number(c) > Number(b) ? ` ${Number(a) + Number(b) / Number(c)} ` : m))
    // a typed fraction on its own: "3/4", "5/16" – a measurement's halves, quarters, … (not a date: 10/22)
    .replace(/(?<![\d/.])(\d{1,2})\/(2|3|4|5|8|10|16|32|64)(?![\d/])/g, (m, b: string, c: string) => (Number(c) > Number(b) && Number(b) > 0 ? ` ${Number(b) / Number(c)} ` : m))
    .replace(new RegExp(FRACTION_CHARS, 'g'), (f) => ` ${FRACTION[f]} `)
  const out: number[] = []
  // (a comma before one or two digits is a decimal one – "2,25"; "1,500" is fifteen hundred)
  for (const m of s.matchAll(/(?<![\p{L}\d.\-/])(?:\d{1,3}(?:,\d{3})+(?![\d,])|\d+(?:\.\d+|,\d{1,2}(?!\d))?)(?![\d/])/gu)) {
    const v = Number(/,\d{3}/.test(m[0]) ? m[0].replace(/,/g, '') : m[0].replace(',', '.'))
    if (Number.isFinite(v) && (v % 1 !== 0 || v >= 3)) out.push(v)
  }
  return out
}
const hasFigure = (figs: number[], v: number) => figs.some((x) => Math.abs(x - v) < 0.01)

/**
 * A citation after figures its source doesn't give, when another source gives them all ("padding of
 * 2.25 in. [1]" – the main note's [1] has no 2.25, the FRC manual's [12] has "2 ¼ in."): that source.
 * The figures are those since the last citation, or the sentence's start.
 */
export function reciteByFigures(answer: string, texts: Map<number, string>): string {
  const figs = new Map([...texts].map(([n, t]) => [n, figuresIn(t)]))
  const ends = sentenceEnds(answer)
  let last = 0
  return answer.replace(/(?:\[\d+\])+/g, (group, at: number) => {
    const start = Math.max(last, ...ends.filter((e) => e <= at))
    last = at + group.length
    const want = [...new Set(figuresIn(answer.slice(start, at)))]
    if (!want.length) return group
    const ns = [...group.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]))
    if (ns.some((n) => want.some((v) => hasFigure(figs.get(n) ?? [], v)))) return group
    const by = [...figs].find(([, f]) => want.every((v) => hasFigure(f, v)))
    return by ? `[${by[0]}]` : group
  })
}

/** Citations to a source that doesn't say what the sentence says, when another source plainly does: that one. */
export function recite(answer: string, texts: Map<number, string>, sources: AskSource[] = []): string {
  return answer.replace(/(?:\[\d+\])+/g, (group, at: number) => {
    const claim = sentenceAround(answer, at, group.length)
    // the sentence names a section that was read ("under 4.6 RULE VIOLATIONS"): that section
    const low = norm(claim)
    const named = sources.find((s) => {
      const last = s.section ? norm(s.section.split('›').pop()!) : ''
      return last.length >= 8 && low.includes(last)
    })
    if (named) return `[${named.n}]`
    const scores = [...texts].map(([n, t]) => ({ n, score: claimMatch(t, claim)?.score ?? 0 }))
    const best = scores.reduce((a, b) => (b.score > a.score ? b : a), { n: 0, score: 0 })
    const ns = [...group.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]))
    const fixed = ns.map((n) => {
      const own = scores.find((x) => x.n === n)?.score ?? 0
      return best.n && best.score >= own + 2 ? best.n : n
    })
    return [...new Set(fixed)].map((n) => `[${n}]`).join('')
  })
}

/**
 * A request that isn't about your notes ("make me a chili recipe", "word this email"): your AI's
 * own answer – no notes read, nothing cited – with the conversation so far, so follow-ups work.
 */
export async function askGeneral(
  ai: Ai,
  question: string,
  when: { tzOffset?: number; now?: number } = {},
  history: AskTurn[] = [],
  /** asked in a note's chat: that note (the parts about the question) and what it points to in its references */
  about = '',
): Promise<{ answer: string; sources: AskSource[]; general: true; agent: string }> {
  const prompt = `You're a helpful assistant. Answer the request below from what you know${
    about
      ? `. It's asked while reading the note below (with the rules it points to in the documents it refers to): use them where they answer it, and say when you go beyond them.\n\n${about}\n`
      : ' – it isn\'t about any notes.'
  }

- Be practical and complete, without filler or chit-chat. Start with the answer.
- Write in Markdown: short headings where they help, lists for things to get or do (a recipe: its ingredients as a list with amounts, then numbered steps), and "- [ ] " checklists for tasks.
- Answer in the language of the request.

Today is ${todayLabel(when.now ?? Date.now(), when.tzOffset ?? 0)}.

${history.length ? `The conversation so far (the request may refer to it):\n${history.map((h) => `Q: ${h.question}\nA: ${h.answer.slice(0, 3000)}`).join('\n\n')}\n\n` : ''}Request: ${question}`
  const { text, agent } = await ai.chat(prompt, (soFar) => reportPartial({ answer: soFar, sources: [], general: true }))
  return { answer: text, sources: [], general: true, agent }
}

/**
 * What "Anything" is given when asked in a note's chat: the note's parts about the question, and
 * the rules it (or the question) names, from the notes it refers to – the same ones "This note" reads.
 */
export function noteContext(store: Store, sync: SyncEngine, noteId: string, question: string, scope: Scope = {}, history: AskTurn[] = []): string {
  const meta = sync.noteMeta()
  const canRead = unlockedFilter(sync, scope.unlocked)
  const ok = (id: string) => Boolean(meta.get(id)) && !meta.get(id)!.trashedAt && canRead(id)
  if (!ok(noteId)) return ''
  const textOf = (id: string) => {
    const doc = sync.getDoc(noteDocName(id))
    return doc ? noteToMarkdown(doc, { attachmentText: true, attachmentTextLimit: 2_000_000 }) : ''
  }
  const asked = [question, ...history.map((h) => h.question)].join(' ')
  const words = asked
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((w) => w.length >= 3 && !STOP.has(w))
  const rules = ruleIds(asked)
  const main = textOf(noteId)
  let out = `=== "${meta.get(noteId)!.title || 'Untitled'}" (the note) ===\n${excerpt(main, [...words, ...rules.map((r) => r.toLowerCase())], PER_NOTE * 2)}`
  const chosen = askRefs(store, noteId).filter((id) => id !== noteId && ok(id))
  const refs = [...new Set([...chosen, ...chosen.flatMap((id) => documentOf(store, id))])].filter((id) => id !== noteId && ok(id))
  if (refs.length) {
    const texts = new Map(refs.map((id) => [id, textOf(id)]))
    const pointed = pointedRules(main, [...texts.values()])
    // a rule the question asks about that only a reference defines
    for (const r of rules) if (!pointed.has(r) && [...texts.values()].some((t) => definesRule(t, r))) pointed.set(r, null)
    for (const [r, part] of pointed) {
      const id = refs.find((x) => definesRule(texts.get(x)!, r))
      const text = id ? onlyRules(texts.get(id)!, new Map([[r, part]])) : ''
      if (text && out.length < TOTAL) out += `\n\n=== ${r} in "${meta.get(id!)!.title || 'Untitled'}" (a document the note refers to) ===\n${text.slice(0, PER_NOTE)}`
    }
  }
  return out.slice(0, TOTAL)
}

/** a sentence saying the notes don't say something ("no explicit rules are stated in the notes") */
const ABSENCE = new RegExp(`${NOT_FOUND.source}|\\bno\\b[^.\\n]{0,60}\\b(?:is|are|was|were)\\s+(?:explicitly\\s+)?(?:stated|mentioned|given|listed|specified|provided|included)\\b|\\bnone\\s+(?:of\\s+)?(?:the\\s+)?notes?\\b`, 'i')

/** Citations on a sentence saying what the notes don't say: taken off – there's nothing there to point to. */
export function unciteAbsence(answer: string): string {
  const cuts = [0, ...sentenceEnds(answer), answer.length].filter((x, i, a) => i === 0 || x > a[i - 1])
  let out = ''
  for (let k = 0; k + 1 < cuts.length; k++) {
    const sentence = answer.slice(cuts[k], cuts[k + 1])
    out += ABSENCE.test(sentence.replace(/\[\d+\]/g, '').replace(/’/g, "'")) ? sentence.replace(/\s*(?:\[\d+\])+/g, '') : sentence
  }
  return out
}

/** a word as compared: lower case, without a plural or -ed / -ing ending */
const stem = (w: string) => w.replace(/(?:ing|ed|es|s)$/, '').slice(0, 7)
/** how much of a claim one line of a source says: the share of the claim's words in its best line (0–1) */
export function coverage(text: string, claim: string): number {
  const words = [...new Set((claim.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w) && !CLAIM_WORDS.has(w)).map(stem))]
  if (!words.length) return 0
  let best = 0
  for (const line of text.split('\n')) {
    const have = new Set((line.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).map(stem))
    if (!have.size) continue
    best = Math.max(best, words.filter((w) => have.has(w)).length / words.length)
  }
  return best
}
/** words of the answer's own ("listed", "note"), not of what it reports */
const CLAIM_WORDS = new Set('note notes listed list mentioned mentions says said stated based explicitly per item items task tasks'.split(' '))

/**
 * Citations checked by the words themselves – what recite() can't do for a short list item
 * ("Walk dogs [1]": two words, too few to score): an item cited to a source that hardly says it,
 * when another plainly does, is cited to that one. A sentence too, when its source shares almost
 * none of its words and another shares clearly more.
 */
export function reciteByWords(answer: string, texts: Map<number, string>): string {
  return answer
    .split('\n')
    .map((line) => {
      const item = LIST_ITEM.exec(line)
      return line.replace(/(?:\[\d+\])+/g, (group, at: number) => {
        const claim = (item ? item[1] : sentenceAround(line, at, group.length)).replace(/\[\d+\]/g, ' ')
        const scores = [...texts].map(([n, t]) => ({ n, c: coverage(t, claim) }))
        const best = scores.reduce((a, b) => (b.c > a.c ? b : a), { n: 0, c: 0 })
        if (!best.n) return group
        const ns = [...group.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]))
        const fixed = ns.map((n) => {
          const own = scores.find((x) => x.n === n)?.c ?? 0
          const wrong = item ? best.c >= 0.75 && own <= best.c - 0.4 : own < 0.2 && best.c >= own + 0.2
          return wrong ? best.n : n
        })
        return [...new Set(fixed)].map((n) => `[${n}]`).join('')
      })
    })
    .join('\n')
}

/**
 * The names in a question: its capitalised words, not the first ("What…") and not "I" – lower case.
 * ("what was it Sydney wanted me to do?" → sydney)
 */
export function namesIn(question: string): string[] {
  const words = [...question.matchAll(/[\p{L}][\p{L}\p{N}'’-]*/gu)]
  return [
    ...new Set(
      words
        .filter((m, i) => i > 0 && /^\p{Lu}/u.test(m[0]) && m[0].length >= 3 && m[0] !== m[0].toUpperCase())
        .map((m) => m[0].replace(/['’]s$/, '').toLowerCase()),
    ),
  ]
}

/** Each citation in the answer, in order, with the line its sentence came from. */
export function citeFinds(answer: string, texts: Map<number, string>): AskCite[] {
  const out: AskCite[] = []
  for (const m of answer.matchAll(/(?:\[\d+\])+/g)) {
    const claim = sentenceAround(answer, m.index!, m[0].length)
    for (const n of [...m[0].matchAll(/\[(\d+)\]/g)].map((x) => Number(x[1]))) {
      const text = texts.get(n)
      const find = text ? findForClaim(text, claim) : null
      out.push({ n, ...(find ? { find } : {}) })
    }
  }
  return out
}

/** A note's title for the source list: handwritten notes can have a whole paragraph as their title. */
function shortTitle(title: string): string {
  const t = (title || 'Untitled').replace(/\s+/g, ' ').trim()
  return t.length > 60 ? `${t.slice(0, 57).replace(/\s+\S*$/, '')}…` : t
}

const isListLine = (l: string) => /^\s*([-*+•]|\d+[.)])\s/.test(l)

/**
 * Small models often list things as plain lines ("After the meeting you need to:"
 * then one line per task). Make those a proper Markdown list; "•" and "*" bullets too.
 */
export function listify(text: string): string {
  const lines = text.replace(/^(\s*)[•*]\s+/gm, '$1- ').split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i])
    if (!/:\s*$/.test(lines[i])) continue
    // the plain lines after "…:" (until a blank line), if there are at least two
    let j = i + 1
    while (j < lines.length && !lines[j].trim()) j++
    const run: string[] = []
    while (j < lines.length && lines[j].trim() && !isListLine(lines[j]) && !/^#/.test(lines[j])) run.push(lines[j++])
    if (run.length < 2 || (j < lines.length && lines[j].trim())) continue
    out.push('', ...run.map((l) => `- ${l.trim()}`))
    i = j - 1
  }
  return out.join('\n')
}

/** Sources for an answer that cites none: the notes sharing the most words with it. */
function usedSources(answer: string, sources: AskSource[], texts: Map<number, string>): AskSource[] {
  const words = new Set(answer.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu)?.filter((w) => !STOP.has(w)) ?? [])
  if (!words.size) return sources
  const scored = sources.map((s) => {
    const have = new Set(texts.get(s.n)?.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])
    let n = 0
    for (const w of words) if (have.has(w)) n++
    return { s, n }
  })
  const best = Math.max(...scored.map((x) => x.n))
  if (!best) return sources.slice(0, 3)
  return scored
    .filter((x) => x.n >= Math.ceil(best * 0.5))
    .slice(0, 4)
    .map((x) => x.s)
}

/** Notes created or edited between `from` and `to` (from their dates and the version history). */
function notesActiveIn(store: Store, meta: Map<string, { id: string; createdAt: number; updatedAt: number }>, from: number, to: number): string[] {
  const ids = new Set<string>()
  for (const m of meta.values()) if ((m.updatedAt >= from && m.updatedAt < to) || (m.createdAt >= from && m.createdAt < to)) ids.add(m.id)
  // snapshots are taken while a note is being edited: a note worked on then, edited again since
  const rows = store.db.prepare("SELECT DISTINCT doc_name FROM versions WHERE created_at >= ? AND created_at < ? AND doc_name LIKE 'note:%'").all(from, to) as { doc_name: string }[]
  for (const r of rows) ids.add(r.doc_name.slice('note:'.length))
  return [...ids].filter((id) => meta.has(id))
}

const significant = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w))

/**
 * List items under the lines that are plainly what the question is about
 * (a line with two of its words, e.g. a "Leadership Meeting" heading).
 */
export function sectionItems(texts: Map<number, string>, words: string[]): { n: number; text: string }[] {
  const need = Math.min(2, new Set(words).size)
  if (!need) return []
  const out: { n: number; text: string }[] = []
  const seen = new Set<string>()
  for (const [n, md] of texts) {
    const lines = md.split('\n')
    lines.forEach((l, i) => {
      const low = l.toLowerCase()
      if (new Set(words.filter((w) => low.includes(w))).size < need || LIST_ITEM.test(l)) return
      // the list this line leads into ("… in either of the following ways:") – else only items about the question themselves
      // a heading, or a line leading into the list ("… in either of the following ways:"): its items are what it's about
      const leadsIn = heading(l) || /:\s*$/.test(l.trim())
      for (const j of sectionAfter(lines, i)) {
        const item = lines[j].match(LIST_ITEM)?.[1]?.trim()
        if (!item) continue
        // part of a sentence ("deliberately.", "regardless of intent, …"): only with the line that starts it
        if (/^\p{Ll}/u.test(item) && !leadsIn) continue
        // after some other line (a rule that mentions the thing): only items that are about the question themselves
        if (!leadsIn && !words.some((w) => item.toLowerCase().includes(w))) continue
        const key = item.toLowerCase().replace(/\W+/g, ' ').trim()
        if (key && !seen.has(key)) {
          seen.add(key)
          out.push({ n, text: item.replace(/\s*\[\d+\]$/, '') })
        }
      }
    })
  }
  return out.slice(0, 30)
}

/** Items whose words mostly don't appear in the answer (stems: "returning" ≈ "return"). */
export function missingItems(answer: string, items: { n: number; text: string }[]): { n: number; text: string }[] {
  const said = significant(answer).map((w) => w.slice(0, 5))
  const has = (w: string) => said.includes(w.slice(0, 5))
  return items.filter((it) => {
    const ws = significant(it.text)
    if (!ws.length) return false
    return ws.filter(has).length / ws.length < 0.5
  })
}

// --- what's due -------------------------------------------------------------------

const OVERDUE = /\bover ?due\b|\bpast[- ]due\b|\blate\b|\bmissed\b|\bbehind\b/i
const UPCOMING = /\bupcoming\b|\bcoming up\b|\bsoon\b|\bnext\b/i
export const isDueQuestion = (q: string) => /\bdue\b|\bover ?due\b|\bdeadlines?\b|\bpast[- ]due\b|\bupcoming\b/i.test(q)

/**
 * The to-dos with dates – due dates set in the app, and unticked checklist
 * items or "due / by …" lines with a date written in them – sorted into
 * overdue, today and coming up, from today's date where you are.
 */
export function dueAnswer(
  sync: SyncEngine,
  meta: Map<string, { id: string; title: string; trashedAt: number | null; template: boolean; due: { date: string; text: string; done: boolean }[] }>,
  allowed: (id: string) => boolean,
  question: string,
  now: number,
  tz: number,
): { answer: string; sources: AskSource[]; agent: string } {
  const today = startOfToday(now, tz)
  const items: { noteId: string; title: string; text: string; at: number }[] = []
  for (const m of meta.values()) {
    if (m.trashedAt || m.template || !allowed(m.id)) continue
    const seen = new Set<string>()
    for (const d of m.due) {
      const at = findDates(d.date, now, tz)[0]?.at
      if (d.done || at === undefined) continue
      seen.add(d.text.trim().toLowerCase())
      items.push({ noteId: m.id, title: m.title, text: d.text.trim() || 'Untitled to-do', at })
    }
    const doc = sync.getDoc(noteDocName(m.id))
    if (!doc) continue
    for (const line of noteToMarkdown(doc).split('\n')) {
      const open = line.match(/^\s*[-*+]\s+\[ \]\s+(.+)$/)
      const plain = !open && line.match(/^\s*(?:[-*+•]\s+)?(.*\b(?:due|by|deadline|until)\b.*)$/i)
      const text = (open?.[1] ?? (plain ? plain[1] : '')).replace(/\s*!\d{4}-\d{2}-\d{2}/g, '').trim()
      if (!text || seen.has(text.toLowerCase())) continue
      const at = findDates(open?.[1] ?? text, now, tz)[0]?.at
      if (at === undefined || /!\d{4}-\d{2}-\d{2}/.test(line)) continue
      seen.add(text.toLowerCase())
      items.push({ noteId: m.id, title: m.title, text, at })
    }
  }
  const window = dueWindow(question, now, tz)
  const onlyOverdue = OVERDUE.test(question)
  const onlyUpcoming = !onlyOverdue && UPCOMING.test(question)
  const pick = items.filter((i) => (window ? i.at >= window.from && i.at < window.to : onlyOverdue ? i.at < today : onlyUpcoming ? i.at >= today : true))
  const sources: AskSource[] = []
  const cite = (noteId: string, title: string) => {
    let s = sources.find((x) => x.noteId === noteId)
    if (!s) sources.push((s = { n: sources.length + 1, noteId, title: shortTitle(title) }))
    return s.n
  }
  const line = (i: (typeof items)[number]) => `- [ ] ${i.text} — ${describeDate(i.at, now, tz)} [${cite(i.noteId, i.title)}]`
  const overdue = pick.filter((i) => i.at < today).sort((a, b) => a.at - b.at)
  const dueToday = pick.filter((i) => i.at >= today && i.at < today + 86_400_000)
  const later = pick.filter((i) => i.at >= today + 86_400_000).sort((a, b) => a.at - b.at)
  const parts: string[] = []
  if (overdue.length) parts.push(`**Overdue**\n${overdue.map(line).join('\n')}`)
  if (dueToday.length) parts.push(`**Due today**\n${dueToday.map(line).join('\n')}`)
  if (later.length) parts.push(`**Coming up**\n${later.slice(0, 20).map(line).join('\n')}`)
  let answer = parts.join('\n\n')
  if (!answer) {
    const next = items.filter((i) => i.at >= today).sort((a, b) => a.at - b.at)[0]
    answer = `${window ? `Nothing is due ${window.label}.` : onlyOverdue ? 'Nothing is overdue.' : onlyUpcoming ? 'Nothing is coming up.' : 'None of your to-dos have a date.'}${
      next && !onlyUpcoming ? `\n\nNext up: ${next.text} — ${describeDate(next.at, now, tz)} [${cite(next.noteId, next.title)}]` : ''
    }`
  }
  return { answer: `Today is ${todayLabel(now, tz)}.\n\n${answer}`, sources, agent: 'Worked out from your notes' }
}
