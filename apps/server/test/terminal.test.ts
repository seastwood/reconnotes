import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Server, utils } from 'ssh2'
import WebSocket from 'ws'
import { loadConfig } from '../src/config'
import { createApp, type App } from '../src/app'
import { checkPassword, hashPassword, terminalPaths } from '../src/terminal'
import { authorizedKeys, setEnvLines } from '../src/terminalSetup'

const TOKEN = 'test-token-0123456789abcdef'

describe('terminal pieces', () => {
  it('keeps the password as a salted hash', () => {
    const h = hashPassword('correct horse battery')
    expect(h).toMatch(/^scrypt\$/)
    expect(h).not.toContain('horse')
    expect(checkPassword('correct horse battery', h)).toBe(true)
    expect(checkPassword('correct horse batterz', h)).toBe(false)
    expect(checkPassword('x', 'nonsense')).toBe(false)
  })

  it('switches it on in the env file, keeping the rest', () => {
    expect(setEnvLines('RECON_TOKEN=abc\nRECON_TERMINAL=false\n', { RECON_TERMINAL: 'true', RECON_TERMINAL_USER: 'sam' })).toBe('RECON_TOKEN=abc\nRECON_TERMINAL=true\nRECON_TERMINAL_USER=sam\n')
  })

  it('lets its key in from this machine only, replacing an older one of its own', () => {
    const once = authorizedKeys('ssh-ed25519 AAAAmine me@laptop\n', 'ssh-ed25519 AAAAold reconnotes-terminal')
    const twice = authorizedKeys(once, 'ssh-ed25519 AAAAnew reconnotes-terminal')
    expect(twice).toContain('ssh-ed25519 AAAAmine me@laptop')
    expect(twice).not.toContain('AAAAold')
    expect(twice).toContain('from="127.0.0.1,::1",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAnew reconnotes-terminal')
  })
})

describe('the terminal, end to end', () => {
  let app: App
  let off: App
  let base: string
  let offBase: string
  let sshd: Server
  const dirs: string[] = []
  const shells: string[] = []

  beforeAll(async () => {
    // an SSH server standing in for this machine's: it lets in the terminal's key as "sam", and echoes
    const host = utils.generateKeyPairSync('ed25519')
    const client = utils.generateKeyPairSync('ed25519')
    const allowed = utils.parseKey(client.public)
    sshd = new Server({ hostKeys: [host.private] }, (conn) => {
      conn
        // a client that hangs up on it (a host key it doesn't trust) is no error here
        .on('error', () => {})
        .on('authentication', (ctx) => {
          const k = !(allowed instanceof Error) && !Array.isArray(allowed) ? allowed : null
          if (ctx.method === 'publickey' && ctx.username === 'sam' && k && ctx.key.data.equals(k.getPublicSSH())) return ctx.accept()
          ctx.reject()
        })
        .on('ready', () =>
          conn.on('session', (accept) =>
            accept()
              .once('pty', (ok, _r, info) => (shells.push(`${info.cols}x${info.rows}`), ok?.()))
              .on('window-change', (ok, _r, info) => (shells.push(`${info.cols}x${info.rows}`), ok?.()))
              .once('shell', (ok) => {
                const s = ok()
                s.write('welcome sam\r\n')
                s.on('data', (d: Buffer) => s.write(`echo:${d}`))
              }),
          ),
        )
    })
    await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()))
    const port = (sshd.address() as AddressInfo).port

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-term-'))
    dirs.push(dir)
    const p = terminalPaths(dir)
    fs.mkdirSync(p.dir, { recursive: true })
    fs.writeFileSync(p.key, client.private)
    fs.writeFileSync(p.hostKey, host.public)
    fs.writeFileSync(p.password, hashPassword('the terminal password'))
    app = createApp(
      loadConfig({ RECON_TOKEN: TOKEN, RECON_DATA_DIR: dir, RECON_AUTO_HANDWRITING: 'false', RECON_TERMINAL: 'true', RECON_TERMINAL_USER: 'sam', RECON_TERMINAL_PORT: String(port) }),
      { backups: false },
    )
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`

    const offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-termoff-'))
    dirs.push(offDir)
    off = createApp(loadConfig({ RECON_TOKEN: TOKEN, RECON_DATA_DIR: offDir, RECON_AUTO_HANDWRITING: 'false' }), { backups: false })
    await new Promise<void>((r) => off.server.listen(0, '127.0.0.1', () => r()))
    offBase = `127.0.0.1:${(off.server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await app.close()
    await off.close()
    sshd.close()
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
  })

  // (behind a proxy that serves HTTPS, which says so)
  const call = (where: string, method: string, p: string, body?: unknown, https = true) =>
    fetch(`http://${where}${p}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(https ? { 'X-Forwarded-Proto': 'https' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, body: await r.json() }))

  it('is off unless the server’s configuration switches it on', async () => {
    expect((await call(offBase, 'GET', '/api/terminal')).body).toMatchObject({ enabled: false, ready: false })
    expect((await call(offBase, 'POST', '/api/terminal/open', { password: 'the terminal password' })).status).toBe(403)
  })

  it('needs the device’s key, HTTPS, and its own password', async () => {
    expect((await fetch(`http://${base}/api/terminal`)).status).toBe(401)
    expect((await call(base, 'GET', '/api/terminal')).body).toMatchObject({ enabled: true, ready: true, user: 'sam', secure: true })
    const http = await call(base, 'POST', '/api/terminal/open', { password: 'the terminal password' }, false)
    expect(http.status).toBe(403)
    expect(http.body.error).toContain('HTTPS')
    expect((await call(base, 'POST', '/api/terminal/open', { password: 'wrong' })).status).toBe(401)
    expect((await call(base, 'POST', '/api/terminal/open', { password: 'the terminal password' })).body.ticket).toBeTruthy()
  })

  it('a ticket opens one session: a shell as the user, keys in, output out, the window’s size', async () => {
    const { ticket } = (await call(base, 'POST', '/api/terminal/open', { password: 'the terminal password' })).body
    const ws = new WebSocket(`ws://${base}/terminal?ticket=${ticket}&cols=100&rows=30`, { headers: { 'X-Forwarded-Proto': 'https' } })
    let out = ''
    const got = (want: string) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no “${want}” in: ${out}`)), 5000)
        const check = () => out.includes(want) && (clearTimeout(t), resolve())
        ws.on('message', (d, binary) => {
          if (binary) out += d.toString()
          check()
        })
        check()
      })
    await got('welcome sam')
    ws.send(JSON.stringify({ t: 'd', d: 'claude\r' }))
    await got('echo:claude')
    ws.send(JSON.stringify({ t: 'r', cols: 120, rows: 40 }))
    await new Promise((r) => setTimeout(r, 200))
    expect(shells).toEqual(['100x30', '120x40'])
    // looked at on this device (the tab is open on another too): one row less and back, so tmux sizes it for this screen
    ws.send(JSON.stringify({ t: 'look' }))
    ws.send(JSON.stringify({ t: 'look' }))
    await new Promise((r) => setTimeout(r, 300))
    expect(shells).toEqual(['100x30', '120x40', '120x39', '120x40'])
    ws.close()
    await new Promise((r) => setTimeout(r, 200))
    // logged: which device, and when it ended
    const log = (await call(base, 'GET', '/api/terminal')).body.log
    expect(log[0]).toMatchObject({ device: 'the main key', error: null })
    expect(log[0].ended).toBeTruthy()
    // the ticket was for one session only
    const again = new WebSocket(`ws://${base}/terminal?ticket=${ticket}`, { headers: { 'X-Forwarded-Proto': 'https' } })
    await expect(new Promise((resolve, reject) => (again.on('open', resolve), again.on('error', reject)))).rejects.toThrow(/401/)
  })

  it('talks only to the machine whose host key setup pinned', async () => {
    const p = terminalPaths(dirs[0])
    const real = fs.readFileSync(p.hostKey, 'utf8')
    fs.writeFileSync(p.hostKey, utils.generateKeyPairSync('ed25519').public)
    try {
      const { ticket } = (await call(base, 'POST', '/api/terminal/open', { password: 'the terminal password' })).body
      const ws = new WebSocket(`ws://${base}/terminal?ticket=${ticket}`, { headers: { 'X-Forwarded-Proto': 'https' } })
      const msg = await new Promise<string>((resolve) => ws.on('message', (d, binary) => !binary && resolve(d.toString())))
      expect(JSON.parse(msg)).toMatchObject({ t: 'error' })
    } finally {
      fs.writeFileSync(p.hostKey, real)
    }
  })

  it('locks for 15 minutes after five wrong passwords', async () => {
    for (let i = 0; i < 5; i++) await call(base, 'POST', '/api/terminal/open', { password: 'nope' })
    const r = await call(base, 'POST', '/api/terminal/open', { password: 'the terminal password' })
    expect(r.status).toBe(429)
    expect((await call(base, 'GET', '/api/terminal')).body.lockedUntil).toBeGreaterThan(Date.now())
  })
})
