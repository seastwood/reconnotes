// Bundle the server (and @reconnotes/core) into a single ESM file.
// Native / heavy modules stay external and are installed from package.json.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { build } from 'esbuild'

// which code this is (shown in Settings, told to AI apps, compared with GitHub for updates)
const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}
const remote = git('remote', 'get-url', 'origin')
const BUILD = {
  commit: git('rev-parse', 'HEAD'),
  date: git('log', '-1', '--format=%cI'),
  branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
  // "owner/name" when it came from GitHub
  repo: remote?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1] ?? null,
}

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: true,
  external: ['better-sqlite3', 'ssh2', '@resvg/resvg-js', '@anthropic-ai/sdk', '@hocuspocus/server', 'ws', 'yjs', 'pdfjs-dist', '@napi-rs/canvas'],
  banner: { js: '#!/usr/bin/env node' },
  define: { __BUILD__: JSON.stringify(BUILD) },
})
// which commit is built, for scripts/update.sh (is a build needed?)
writeFileSync('dist/build.json', JSON.stringify(BUILD) + '\n')
console.log(`built dist/index.js${BUILD.commit ? ` (${BUILD.commit.slice(0, 7)}${BUILD.branch ? ` on ${BUILD.branch}` : ''})` : ''}`)
