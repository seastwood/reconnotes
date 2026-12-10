import { apiUrl, authHeaders } from './settings'

/** Client for the server's AI agent management API (see apps/server/src/agents.ts). */

export type AgentKind = 'anthropic' | 'ollama' | 'openai' | 'wyoming'
export type AiTask = 'handwriting' | 'format' | 'images' | 'pdf' | 'compile' | 'ask' | 'model3d' | 'audio' | 'embed'
export type ReadingMode = 'auto' | 'page' | 'lines'

export interface Agent {
  id: string
  name: string
  kind: AgentKind
  baseUrl: string
  model: string
  enabled: boolean
  vision: boolean
  timeoutSec: number
  prompt: string
  effort: 'low' | 'medium' | 'high'
  /** Ollama thinking models: let it reason before answering */
  think?: boolean
  reading: ReadingMode
  /** Claude: stop using it once it has cost this much this month (US$); 0 = no limit */
  monthlyLimitUsd?: number
  spentThisMonthUsd?: number
  hasApiKey: boolean
  apiKeyHint: string
  status: { lastOkAt: number | null; lastError: string | null; lastErrorAt: number | null }
}

export interface AiSettings {
  routing: Record<AiTask, string[]>
  autoHandwriting: boolean
  autoImageText: boolean
  autoAudio: boolean
  /** the language recordings are in ("en"); '' – speech-to-text guesses */
  speechLanguage: string
  /** meeting notes: minutes of talk per part of a long meeting (4–20) */
  meetingPartMinutes: number
  /** meeting notes: reason before writing (better, slower) */
  meetingThink: boolean
  /** speaker labels: how alike two voices must be to count as one person (0.5–1) */
  speakerThreshold: number
}

export interface AgentsState {
  agents: Agent[]
  settings: AiSettings
  tasks: { id: AiTask; label: string }[]
}

export interface ModelInfo {
  id: string
  detail: string
  vision: boolean | null
}

export interface ProbeResult {
  ok: boolean
  message: string
  models: string[]
  warnings: string[]
}

/** Fields the user edits; apiKey is only sent when typed (blank keeps the saved one). */
export type AgentInput = Partial<Omit<Agent, 'hasApiKey' | 'apiKeyHint' | 'status'>> & { apiKey?: string }

export class ApiError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when the server couldn't be reached */
    readonly status: number,
  ) {
    super(message)
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(apiUrl(path), {
      method,
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Testing can wait for a large local model to load into memory.
      signal: AbortSignal.timeout(path.endsWith('/try-handwriting') ? 10 * 60_000 : path.endsWith('/probe') ? 60_000 : 15_000),
    })
  } catch (e) {
    throw new ApiError((e as Error).name === 'TimeoutError' ? 'The server took too long to answer.' : "Couldn't reach the server.", 0)
  }
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError((json as { error?: string }).error ?? `Server error ${res.status}`, res.status)
  return json as T
}

export const DEFAULT_URLS: Record<AgentKind, string> = {
  anthropic: 'https://api.anthropic.com',
  ollama: '',
  openai: 'http://localhost:1234/v1',
  wyoming: '',
}

export const KIND_LABELS: Record<AgentKind, string> = {
  anthropic: 'Claude (Anthropic API)',
  ollama: 'Ollama (local model)',
  openai: 'OpenAI-compatible (LM Studio, vLLM, OpenRouter, Whisper servers…)',
  wyoming: 'Wyoming speech-to-text (Home Assistant Whisper)',
}

export const TASK_HELP: Record<AiTask, string> = {
  handwriting: '“Convert to text” and automatic recognition that makes handwriting searchable. Needs a model that reads images.',
  format:
    'After handwriting is recognised, a general model tidies it up: fixes misread words, joins split lines and keeps lists and headings. Use Claude or a general model (e.g. qwen2.5vl, llama3.1) – not an OCR-only model. Leave empty to skip.',
  images: 'Reads text in photos, screenshots and charts so search can find them. Needs a model that reads images.',
  pdf: 'Extracts text from attached PDFs for search. Only Claude agents can read PDFs.',
  compile: 'Turns a whole note into a clean document. A general model works best; OCR-only models do poorly here.',
  ask: 'Answers questions about your notes (“Ask about this note”, “Ask your notes”). The bigger the model, the better it sticks to what the notes say – Claude is best for rules and manuals. Leave empty to use the “Compile notes” agents.',
  model3d:
    'Writes the scripts for 3D models (“Add 3D model”, “Make it taller”): Sculta builds what it writes, and tells it what to fix. Coding models do best (e.g. qwen2.5-coder, or Claude). Leave empty to use the “Ask your notes” agents.',
  audio:
    '“Transcribe” on recordings and audio files, and background transcripts for search. Needs a speech-to-text server: a Home Assistant Wyoming Whisper server (e.g. wyoming-faster-whisper, port 10300), an OpenAI-compatible one (Speaches, whisper.cpp) or OpenAI (model whisper-1). Ollama and Claude can’t transcribe audio. The iPad app uses Apple’s recognition first.',
  embed:
    'Finds notes by meaning, not just matching words (“safety equipment” finds “safety glasses”), and helps “Ask your notes” find the right notes. Needs an embedding model, e.g. nomic-embed-text in Ollama (ollama pull nomic-embed-text – about 300 MB, fits beside your other models). Leave empty for word search only.',
}

export interface Vocab {
  words: string[]
  learned: { from: string; to: string; count: number; at: number }[]
}
export const vocabApi = {
  get: () => call<Vocab>('GET', '/api/ai/vocabulary'),
  setWords: (words: string[]) => call<Vocab>('PUT', '/api/ai/vocabulary', { words }),
  forget: (from: string, to: string) => call<Vocab>('POST', '/api/ai/vocabulary/forget', { from, to }),
}

/** A word speech-to-text misheard, fixed in a recording's transcript (and every other's, `everywhere`) – and learned. */
export const transcriptApi = {
  fix: (attachmentId: string, from: string, to: string, everywhere: boolean) =>
    call<{ recordings: number; places: number }>('POST', '/api/ai/transcript-fix', { attachmentId, from, to, everywhere }),
}

/** A prompt you can change (Settings › Prompts): its default, what it is now, and whether you changed it. */
export interface EditablePrompt {
  key: string
  group: string
  label: string
  help: string
  default: string
  value: string
  changed: boolean
}
export const promptsApi = {
  list: () => call<{ prompts: EditablePrompt[] }>('GET', '/api/ai/prompts'),
  /** null: back to the default */
  set: (key: string, value: string | null) => call<{ prompts: EditablePrompt[] }>('PUT', '/api/ai/prompts', { key, value }),
}

/** The people whose voices are recognised in new recordings (learned when you name a voice). */
/** (each in a group – a top-level folder, `groupName` – and recognised only within it) */
export interface KnownVoice {
  name: string
  group: string
  groupName: string
  recordings: number
}
export const voicesApi = {
  /** `noteId`: only the people known in that note's group */
  list: (noteId?: string) => call<{ voices: KnownVoice[] }>('GET', `/api/voices${noteId ? `?note=${encodeURIComponent(noteId)}` : ''}`),
  forget: (name: string, group: string) => call<{ voices: KnownVoice[] }>('POST', '/api/voices/forget', { name, group }),
}

export interface AiHealth {
  checkedAt: number
  status: 'ok' | 'degraded' | 'down' | 'none'
  summary: string
  agents: { id: string; name: string; kind: AgentKind; model: string; enabled: boolean; ok: boolean | null; error: string | null; ms: number | null; loaded?: boolean; spentUsd?: number }[]
  ollama: { url: string; host?: string; ok: boolean; version: string | null; loaded: { name: string; vramMb: number; sizeMb: number; until: string | null }[] }[]
  /** speech-to-text models in memory (Speaches), taking GPU memory too: measured, or estimated from the name */
  speech?: { agent: string; model: string; host?: string; mb?: number; measured?: boolean }[]
  /** each GPU's size and use, where its machine can say (the GPU monitor, deploy/gpu-stats.py) */
  gpus?: { host: string; name: string; totalMb: number; usedMb: number; otherMb: number }[]
  queue: { running: number; queued: number; paused: number; waitingToRetry: number }
}
/** Can the AI agents be reached right now, and what's loaded? */
export const aiHealth = (fresh = false) => call<AiHealth>('GET', `/api/ai/health${fresh ? '?fresh=1' : ''}`)

export interface Sample {
  id: string
  title: string
  truth: string
  createdAt: number
}
export interface BenchResult {
  agentId: string
  name: string
  model: string
  accuracy: number
  avgSeconds: number
  errors: number
  samples: { title: string; accuracy: number; text: string; error?: string }[]
}
/** Your handwriting with the right text, for comparing models. */
export const samplesApi = {
  list: () => call<{ samples: Sample[] }>('GET', '/api/ai/samples'),
  fromJob: (jobId: string) => call<{ sample: Sample }>('POST', '/api/ai/samples', { jobId }),
  setTruth: (id: string, truth: string) => call<{ samples: Sample[] }>('PUT', `/api/ai/samples/${id}`, { truth }),
  remove: (id: string) => call<{ samples: Sample[] }>('DELETE', `/api/ai/samples/${id}`),
}

/** Read all handwriting and pictures again for search (after changing models). */
export const rereadAll = () => call<{ drawings: number; pictures: number }>('POST', '/api/ai/reread')

export const agentsApi = {
  list: () => call<AgentsState>('GET', '/api/ai/agents'),
  create: (a: AgentInput) => call<AgentsState & { agent: Agent }>('POST', '/api/ai/agents', a),
  update: (id: string, a: AgentInput) => call<AgentsState & { agent: Agent }>('PUT', `/api/ai/agents/${id}`, a),
  remove: (id: string) => call<AgentsState>('DELETE', `/api/ai/agents/${id}`),
  updateSettings: (s: Partial<AiSettings>) => call<AgentsState>('PUT', '/api/ai/settings', s),
  probe: (a: AgentInput) => call<ProbeResult>('POST', '/api/ai/probe', a),
  models: (a: AgentInput) => call<{ models: ModelInfo[]; error: string | null }>('POST', '/api/ai/models', a),
  tryHandwriting: (a: AgentInput) =>
    call<{ ok: boolean; text: string; message: string; seconds: number }>('POST', '/api/ai/try-handwriting', a),
}
