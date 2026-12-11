import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { consumedParts, Sculta } from '../src/sculta'

// a stand-in for npm: "view" says the newest version; "install" lays out a package whose
// sculta command works, unless the version is 9.9.9 (it installs, but doesn't run)
describe('keeping Sculta up to date', () => {
  let dir: string
  let oldPath: string | undefined
  let latest = '1.0.0'
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-sculta-'))
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(
      path.join(bin, 'npm'),
      `#!/bin/bash
if [ "$1" = view ]; then cat "${dir}/latest"; exit 0; fi
prefix=""; spec=""
while [ $# -gt 0 ]; do case "$1" in --prefix) prefix="$2"; shift 2;; sculta-3d@*) spec="$1"; shift;; *) shift;; esac; done
v="\${spec#sculta-3d@}"; [ "$v" = latest ] && v=$(cat "${dir}/latest")
mkdir -p "$prefix/node_modules/sculta-3d" "$prefix/node_modules/.bin"
echo "{\\"version\\":\\"$v\\"}" > "$prefix/node_modules/sculta-3d/package.json"
if [ "$v" = 9.9.9 ]; then printf '#!/bin/bash\\nexit 1\\n' > "$prefix/node_modules/.bin/sculta-3d"
else printf '#!/bin/bash\\necho "spec of %s"\\n' "$v" > "$prefix/node_modules/.bin/sculta-3d"; fi
chmod +x "$prefix/node_modules/.bin/sculta-3d"
`,
      { mode: 0o755 },
    )
    oldPath = process.env.PATH
    process.env.PATH = `${bin}:${oldPath}`
  })
  afterAll(() => {
    process.env.PATH = oldPath
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const setLatest = (v: string) => ((latest = v), fs.writeFileSync(path.join(dir, 'latest'), latest))

  it('installs on first use, updates beside it, keeps the one before, and rolls back', async () => {
    let auto = false
    const s = new Sculta(path.join(dir, 'data'), { get: () => ({ auto }), set: (v) => (auto = v.auto) })
    setLatest('1.0.0')
    expect(await s.command()).toContain(path.join('tools', 'sculta', '1.0.0'))
    expect(await s.spec()).toBe('spec of 1.0.0')
    setLatest('1.1.0')
    expect(await s.status(true)).toMatchObject({ installed: '1.0.0', latest: '1.1.0' })
    await s.install('latest')
    expect(await s.status()).toMatchObject({ installed: '1.1.0', previous: '1.0.0' })
    expect(await s.spec()).toBe('spec of 1.1.0')
    // a release that doesn't work: refused, and what works stays
    setLatest('9.9.9')
    await expect(s.install('latest')).rejects.toThrow(/didn’t work/)
    expect(await s.status()).toMatchObject({ installed: '1.1.0', previous: '1.0.0' })
    expect(fs.readdirSync(path.join(dir, 'data', 'tools', 'sculta')).filter((f) => f.startsWith('staging'))).toEqual([])
    s.rollBack()
    expect(await s.status()).toMatchObject({ installed: '1.0.0', previous: '1.1.0' })
    s.setAuto(true)
    expect((await s.status()).auto).toBe(true)
  })
})

describe('building every part', () => {
  it('finds the parts that went into another part', () => {
    expect(consumedParts("NOTE: --scene includes 2 consumed helper part(s) [back, seat]; prefix helpers with '_' or call del()")).toEqual(['back', 'seat'])
    expect(consumedParts('OK [26ms] parts=1')).toEqual([])
  })
})
