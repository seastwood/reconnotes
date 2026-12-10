import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { Client } from 'ssh2'
import { hashPassword, keyBlob, terminalPaths } from './terminal'

/**
 * `sudo reconnotes-server terminal-setup <user>`: switch on the terminal in the app (terminal.ts).
 *
 * As root, on the server: a key for the server to log in as <user> – usable
 * only from this machine – in <user>'s authorized_keys; this machine's host
 * key, pinned; the terminal's password; and RECON_TERMINAL=true with the user
 * in /etc/reconnotes.env. Then it tries logging in, so a problem shows now.
 */

const ENV_FILE = '/etc/reconnotes.env'
const HOST_KEY = '/etc/ssh/ssh_host_ed25519_key.pub'
const COMMENT = 'reconnotes-terminal'

interface Passwd {
  uid: number
  gid: number
  home: string
}

function account(user: string): Passwd {
  const line = fs
    .readFileSync('/etc/passwd', 'utf8')
    .split('\n')
    .find((l) => l.split(':')[0] === user)
  if (!line) throw new Error(`There's no user “${user}” on this machine.`)
  const [, , uid, gid, , home] = line.split(':')
  return { uid: Number(uid), gid: Number(gid), home }
}

/** Ask without showing what's typed. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    const out = rl as unknown as { _writeToOutput: (s: string) => void }
    const write = out._writeToOutput.bind(rl)
    out._writeToOutput = (s: string) => {
      if (s.startsWith(question) || s === '\r\n' || s === '\n') write(s)
    }
    rl.question(question, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer)
    })
  })
}

/** Set (or add) NAME=value lines in an env file, keeping everything else. */
export function setEnvLines(text: string, values: Record<string, string>): string {
  const lines = text.split('\n')
  for (const [k, v] of Object.entries(values)) {
    const i = lines.findIndex((l) => new RegExp(`^\\s*${k}=`).test(l))
    if (i >= 0) lines[i] = `${k}=${v}`
    else {
      if (lines.length && lines[lines.length - 1] === '') lines.pop()
      lines.push(`${k}=${v}`, '')
    }
  }
  return lines.join('\n')
}

/** authorized_keys with this key (and no older one of ours): usable only from this machine, for a shell and nothing else. */
export function authorizedKeys(text: string, publicKey: string): string {
  const kept = text.split('\n').filter((l) => l.trim() && !l.includes(COMMENT))
  return [...kept, `from="127.0.0.1,::1",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ${publicKey.trim()}`, ''].join('\n')
}

function tryLogin(user: string, key: Buffer, pinned: Buffer, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = new Client()
    c.on('ready', () => (c.end(), resolve()))
      .on('error', reject)
      .connect({ host, port, username: user, privateKey: key, readyTimeout: 10_000, algorithms: { serverHostKey: ['ssh-ed25519'] }, hostVerifier: (k: Buffer) => k.equals(pinned) })
  })
}

export async function setupTerminal(opts: { dataDir: string; user: string; password?: string; host?: string; port?: number }): Promise<void> {
  const { user } = opts
  if (process.getuid?.() !== 0) throw new Error('Run it as root: sudo reconnotes-server terminal-setup <user>')
  if (user === 'root') throw new Error('Choose your own user, not root: you can still use sudo in the terminal.')
  const who = account(user)
  if (!fs.existsSync(HOST_KEY)) throw new Error(`This machine has no SSH server (no ${HOST_KEY}). Install it first: sudo apt install openssh-server`)

  const p = terminalPaths(opts.dataDir)
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 })

  // the password, first: nothing changes if it's left out
  let password = opts.password ?? ''
  if (!password) {
    if (!process.stdin.isTTY) throw new Error('Give the password in RECON_TERMINAL_PASSWORD, or run this in a terminal.')
    password = await askHidden('A password for the terminal (asked each time it opens): ')
    if (password !== (await askHidden('The same again: '))) throw new Error('The two passwords differ; nothing was changed.')
  }
  if (password.length < 10) throw new Error('Use at least 10 characters for the terminal’s password; nothing was changed.')

  // the key the server logs in with
  for (const f of [p.key, `${p.key}.pub`]) fs.rmSync(f, { force: true })
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', COMMENT, '-f', p.key])
  const pub = fs.readFileSync(`${p.key}.pub`, 'utf8')

  // …which the user lets in, from this machine only
  const ssh = path.join(who.home, '.ssh')
  const auth = path.join(ssh, 'authorized_keys')
  fs.mkdirSync(ssh, { recursive: true, mode: 0o700 })
  fs.writeFileSync(auth, authorizedKeys(fs.existsSync(auth) ? fs.readFileSync(auth, 'utf8') : '', pub), { mode: 0o600 })
  fs.chownSync(ssh, who.uid, who.gid)
  fs.chownSync(auth, who.uid, who.gid)

  // this machine's host key: the server talks to it and nothing else
  fs.copyFileSync(HOST_KEY, p.hostKey)
  fs.writeFileSync(p.password, hashPassword(password) + '\n', { mode: 0o600 })

  // all of it the server's own (the data folder's owner), and no one else's
  const owner = fs.statSync(opts.dataDir)
  for (const f of ['', ...fs.readdirSync(p.dir)]) {
    const file = path.join(p.dir, f)
    fs.chownSync(file, owner.uid, owner.gid)
    fs.chmodSync(file, f ? 0o600 : 0o700)
  }

  let envNote: string
  if (fs.existsSync(ENV_FILE)) {
    fs.writeFileSync(ENV_FILE, setEnvLines(fs.readFileSync(ENV_FILE, 'utf8'), { RECON_TERMINAL: 'true', RECON_TERMINAL_USER: user }))
    envNote = `Switched on in ${ENV_FILE} (RECON_TERMINAL=true, RECON_TERMINAL_USER=${user}).`
  } else envNote = `Add these to the server's configuration:\n  RECON_TERMINAL=true\n  RECON_TERMINAL_USER=${user}`

  let test: string
  try {
    await tryLogin(user, fs.readFileSync(p.key), keyBlob(fs.readFileSync(p.hostKey, 'utf8'))!, opts.host ?? '127.0.0.1', opts.port ?? 22)
    test = `✓ Logged in as ${user} over SSH: it works.`
  } catch (e) {
    test = `✗ Couldn't log in as ${user} over SSH yet: ${(e as Error).message}\n  Is the SSH server running (sudo systemctl status ssh), and does it allow keys (PubkeyAuthentication yes)?`
  }

  console.log(`Terminal set up for ${user}.
${test}
${envNote}

Next:
1. Restart the server: sudo systemctl restart reconnotes
2. In Reconnotes, connect over https:// (Settings › Sync) – the terminal opens only over HTTPS.
3. Settings › Sync › Terminal › Open, with the password you just chose.

To switch it off: RECON_TERMINAL=false in ${ENV_FILE}, then restart. Run this again to change the password or the user.`)
}
