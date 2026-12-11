/**
 * Runs the 3D model job's loop against a real Ollama model, outside the server:
 * the same prompt, the same clean-up of the script, real Sculta, 3 tries.
 * Every script tried is written to the log, so a local model's mistakes can be seen.
 *
 *   npx tsx scripts/try3d.ts --ollama http://192.168.1.202:11434 --model qwen3:8b-ctx32k \
 *     [--runs 3] [--log /tmp/try3d.txt] "a stylish curvy chair" "a phone stand"
 *
 * Sculta: RECON_SCULTA if set, else the one Reconnotes installs (in --data, default /tmp/try3d).
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Sculta } from '../src/sculta'
import { designModel } from '../src/models3d'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ollama: { type: 'string', default: 'http://localhost:11434' },
    model: { type: 'string', default: 'qwen3:8b' },
    runs: { type: 'string', default: '1' },
    log: { type: 'string', default: '/tmp/try3d.txt' },
    data: { type: 'string', default: '/tmp/try3d' },
    // a change asked for once the model is made (as "adjust" in the app): built from the model's script
    then: { type: 'string' },
    // the pictures Sculta renders, as <png>-<run>-made.png / -changed.png
    png: { type: 'string' },
    // a reference picture, described by --seer (a vision model) as the app's "Pictures" AI does
    picture: { type: 'string' },
    seer: { type: 'string', default: 'qwen2.5vl:7b' },
  },
})
const requests = positionals.length ? positionals : ['a stylish curvy chair']
const sc = new Sculta(values.data!)
const spec = await sc.spec()

// as the server asks Ollama for code (agents.ts SAMPLING, think off)
async function ask(prompt: string): Promise<string> {
  const r = await fetch(`${values.ollama!.replace(/\/$/, '')}/api/generate`, {
    method: 'POST',
    body: JSON.stringify({
      model: values.model,
      prompt: `${prompt}\n\n/no_think`,
      stream: false,
      think: false,
      options: { temperature: 0, repeat_penalty: 1.15, repeat_last_n: 64, num_predict: 3000, num_ctx: 32768 },
    }),
  })
  if (!r.ok) throw new Error(`Ollama: ${r.status} ${await r.text()}`)
  const j = (await r.json()) as { response?: string }
  return String(j.response ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim()
}

// the app's prompt (ai.ts describeForModel), with the picture, to the vision model
async function describe(file: string, request: string): Promise<string> {
  let prompt = ''
  const fake = {
    agents: {
      available: () => true,
      run: async (_t: string, f: (b: { generate: (parts: { text?: string }[]) => Promise<string> }) => Promise<string>) => ({
        result: await f({ generate: async (parts) => ((prompt = parts.find((p) => p.text)?.text ?? ''), '') }),
        agent: { name: 'x' },
      }),
    },
  }
  const { Ai } = await import('../src/ai')
  await Ai.prototype.describeForModel.call(fake as never, [{ data: readFileSync(file), mime: 'image/png' }], request)
  const r = await fetch(`${values.ollama!.replace(/\/$/, '')}/api/generate`, {
    method: 'POST',
    body: JSON.stringify({ model: values.seer, prompt, images: [readFileSync(file).toString('base64')], stream: false, options: { temperature: 0, num_predict: 1200 } }),
  })
  return String(((await r.json()) as { response?: string }).response ?? '').trim()
}

let ok = 0
let total = 0
for (const request of requests) {
  for (let run = 1; run <= Number(values.runs); run++) {
    total++
    // the request, then the change asked for (built from what the request made), as the app does
    let current: { script: string; what: string } | undefined
    for (const asked of [request, ...(values.then ? [values.then] : [])]) {
      let full = asked
      if (values.picture && asked === request) {
        const seen = await describe(values.picture, asked)
        console.log(`the picture, as ${values.seer} saw it:\n${seen}`)
        full = `${asked}\n\nWhat it should look like, from a reference picture (follow it):\n${seen}`
      }
      const r = await designModel({
        sculta: sc,
        spec,
        request: full,
        current,
        write: ask,
        onTry: ({ tries, script, said }) => {
          appendFileSync(values.log!, `\n===== ${asked} · run ${run} try ${tries}: ${said}\n${script}\n`)
          console.log(`${asked} · run ${run} try ${tries}: ${said.slice(0, 300)}`)
        },
      }).catch((e: Error) => (console.log(`${asked} · run ${run}: ${e.message}`), null))
      if (!r?.built?.ok) {
        current = undefined
        break
      }
      console.log(`${asked} · run ${run}: kept (${r.tries} tr${r.tries > 1 ? 'ies' : 'y'})`)
      if (values.png) {
        const png = (await sc.build(r.script, ['png'])).files.png
        if (png) writeFileSync(`${values.png}-${run}-${asked === request ? 'made' : 'changed'}.png`, png)
      }
      current = { script: r.script, what: current?.what ?? request }
    }
    if (current) ok++
  }
}
console.log(`${ok}/${total} built · scripts in ${values.log}`)
sc.stop()
