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
import { appendFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Sculta } from '../src/sculta'
import { dropEmptyBevel, fixAssembly, dropProse, fixParts, fixSweeps, fixTubes, scriptFrom, scriptPrompt, tidyScript, withLine } from '../src/models3d'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ollama: { type: 'string', default: 'http://localhost:11434' },
    model: { type: 'string', default: 'qwen3:8b' },
    runs: { type: 'string', default: '1' },
    log: { type: 'string', default: '/tmp/try3d.txt' },
    data: { type: 'string', default: '/tmp/try3d' },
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

let ok = 0
let total = 0
for (const request of requests) {
  for (let run = 1; run <= Number(values.runs); run++) {
    total++
    let failed: { script: string; messages: string } | undefined
    let built = { ok: false, messages: '' } as Awaited<ReturnType<typeof sc.build>>
    for (let t = 1; t <= 3 && !built.ok; t++) {
      let script = fixAssembly(fixTubes(fixSweeps(fixParts(tidyScript(scriptFrom(await ask(scriptPrompt(spec, request, '', failed))))))))
      script = await dropProse(script, (s) => sc.lint(s)).catch(() => script)
      built = await sc.build(script)
      for (let n = 0; n < 8 && !built.ok; n++) {
        const less = dropEmptyBevel(script, built.messages)
        if (!less) break
        script = less
        built = await sc.build(script)
      }
      const said = built.ok ? 'OK' : built.messages.split('\n')[0]
      appendFileSync(values.log!, `\n===== ${request} · run ${run} try ${t}: ${said}\n${script}\n`)
      console.log(`${request} · run ${run} try ${t}: ${said}`)
      if (!built.ok) failed = { script, messages: withLine(built.messages, script) }
    }
    if (built.ok) ok++
  }
}
console.log(`${ok}/${total} built · scripts in ${values.log}`)
sc.stop()
