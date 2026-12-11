import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contextCopyOf, makeBackend } from '../src/agents'

const reqs: { url: string; body: Record<string, any> }[] = []
let server: http.Server
let url: string

beforeAll(async () => {
  // Ollama with an Automation's 32k copy of qwen3:8b loaded
  server = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    reqs.push({ url: req.url!, body: body ? JSON.parse(body) : {} })
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [{ name: 'qwen3:8b-ctx32k', size: 10e9, size_vram: 10e9 }] }))
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion'], model_info: { 'qwen3.context_length': 40960 } }))
    res.end(JSON.stringify({ message: { content: 'a chair' }, done_reason: 'stop', eval_count: 3 }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => server.close())

describe('a bigger-context copy already in memory', () => {
  it('recognises the copies Automations make', () => {
    expect(contextCopyOf('qwen3:8b-ctx32k', 'qwen3:8b')).toBe(32768)
    expect(contextCopyOf('qwen3:latest-ctx16k', 'qwen3')).toBe(16384)
    expect(contextCopyOf('qwen3:8b', 'qwen3:8b')).toBeNull()
    expect(contextCopyOf('qwen3:14b-ctx32k', 'qwen3:8b')).toBeNull()
  })

  it('is used as it is, instead of unloading it to load the same model again', async () => {
    const be = makeBackend({ id: 'o', name: 'Ollama', kind: 'ollama', baseUrl: url, model: 'qwen3:8b', timeoutSec: 30 } as any)
    expect(await be.generate([{ text: 'make a chair' }], 1000)).toBe('a chair')
    const chat = reqs.find((r) => r.url === '/api/chat')!
    expect(chat.body.model).toBe('qwen3:8b-ctx32k')
    expect(chat.body.options.num_ctx).toBe(32768)
    expect(reqs.some((r) => r.body.keep_alive === 0)).toBe(false)
  })
})
