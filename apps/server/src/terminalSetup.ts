import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { Client } from 'ssh2'
import { hashPassword, keyBlob, terminalPaths } from './terminal'
import { defaultNames, suggestedAddress } from './tls'
import { inDocker } from './workspaceCheck'

/**
 * `sudo reconnotes-server terminal-setup <user>`: switch on the terminal in the app (terminal.ts).
 *
 * As root, on the server: a key for the server to log in as <user> – usable
 * only from this machine – in <user>'s authorized_keys; this machine's host
 * key, pinned; the terminal's password; and RECON_TERMINAL=true with the user
 * in /etc/reconnotes.env. Then it tries logging in, so a problem shows now.
 *
 * It offers to do the rest too, asking first: make the user, install the SSH
 * server, install what the workspace uses (tmux, git, gh, Claude Code) and
 * restart Reconnotes – so one command after installing gets it all going.
 * RECON_SETUP_YES=1 answers yes to all of that (for scripts).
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

/** A yes/no question; Enter takes the default. Without a terminal: RECON_SETUP_YES=1 means yes, otherwise no. */
async function yes(question: string): Promise<boolean> {
  if (process.env.RECON_SETUP_YES === '1') return true
  if (!process.stdin.isTTY) return false
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const a = await new Promise<string>((r) => rl.question(`${question} [Y/n] `, r))
  rl.close()
  return !/^n/i.test(a.trim())
}

/** Run a command for all to see; true if it worked. */
function run(cmd: string, args: string[]): boolean {
  console.log(`$ ${cmd} ${args.join(' ')}`)
  return spawnSync(cmd, args, { stdio: 'inherit' }).status === 0
}

const has = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0
/** Does the user have this command, in a login shell (Claude Code installs into ~/.local/bin)? */
const userHas = (user: string, cmd: string) => spawnSync('su', ['-', user, '-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0

let aptUpdated = false
function apt(pkg: string): boolean {
  if (!has('apt-get')) return false
  if (!aptUpdated) aptUpdated = run('apt-get', ['update', '-q'])
  return run('apt-get', ['install', '-y', '-q', pkg])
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

export async function setupTerminal(opts: { dataDir: string; user: string; password?: string; host?: string; port?: number; httpsPort?: number; https?: boolean }): Promise<void> {
  const { user } = opts
  if (inDocker())
    throw new Error(
      'Reconnotes is running in a Docker container: the terminal and the workspace log in to the machine itself over SSH, which a container can’t do. They need the plain Linux install (the guide “Install the server”, option A).',
    )
  if (process.getuid?.() !== 0) throw new Error('Run it as root: sudo reconnotes-server terminal-setup <user>')
  if (user === 'root') throw new Error('Choose your own user, not root: you can still use sudo in the terminal.')
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error(`“${user}” isn’t a usable user name: lower-case letters, digits, - and _.`)

  // the user: made now, if there isn't one
  const known = () => fs.readFileSync('/etc/passwd', 'utf8').split('\n').some((l) => l.split(':')[0] === user)
  if (!known()) {
    if (!(await yes(`There's no user “${user}” on this machine. Make it now?`))) throw new Error(`Make the user first: sudo adduser ${user}`)
    console.log(`It asks for ${user}'s own password (for logging in and sudo) – a different one from the terminal's. The other questions (name, room number…) can be left empty.`)
    if (!run('adduser', ['--gecos', '', user]) || !known()) throw new Error(`Couldn't make the user ${user}.`)
    if (await yes(`Let ${user} use sudo (to install things and update Reconnotes from the terminal)?`)) run('usermod', ['-aG', 'sudo', user])
  }
  const who = account(user)

  // the SSH server the terminal logs in through
  if (!fs.existsSync(HOST_KEY)) {
    if (!(await yes('This machine has no SSH server, which the terminal logs in through. Install it (openssh-server)?')) || !apt('openssh-server'))
      throw new Error(`Install the SSH server first: sudo apt install openssh-server`)
    if (!fs.existsSync(HOST_KEY)) throw new Error(`The SSH server is installed, but there's no ${HOST_KEY}: sudo ssh-keygen -A, then run this again.`)
  }
  if (has('systemctl')) {
    const active = ['ssh', 'sshd'].some((u) => spawnSync('systemctl', ['is-active', '--quiet', u]).status === 0)
    if (!active && (await yes('The SSH server isn’t running. Start it (and at every boot)?'))) run('systemctl', ['enable', '--now', 'ssh']) || run('systemctl', ['enable', '--now', 'sshd'])
  }

  const p = terminalPaths(opts.dataDir)
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 })

  // the password, first: nothing changes if it's left out
  let password = opts.password ?? ''
  if (!password) {
    if (!process.stdin.isTTY) throw new Error('Give the password in RECON_TERMINAL_PASSWORD, or run this in a terminal.')
    console.log('Now a password for the terminal: its own, asked each time it opens – at least 10 characters (a short phrase is good).')
    // asked again until it's long enough and typed the same twice
    for (let tries = 0; ; tries++) {
      if (tries === 5) throw new Error('No password set; nothing was changed. Run this again when ready.')
      const a = await askHidden('Terminal password: ')
      if (a.length < 10) {
        console.log(`That's ${a.length} characters: use at least 10.`)
        continue
      }
      if (a !== (await askHidden('The same again: '))) {
        console.log('The two differ: once more.')
        continue
      }
      password = a
      break
    }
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

  console.log(`\nTerminal set up for ${user}.\n${test}\n${envNote}\n`)

  // what the workspace uses: terminals that keep running (tmux), git, GitHub's gh, and Claude Code
  const missing = ['tmux', 'git', 'gh'].filter((t) => !has(t))
  if (missing.length && has('apt-get') && (await yes(`The workspace uses ${missing.join(', ')}${missing.includes('tmux') ? ' (tmux keeps terminal tabs running when the app closes)' : ''}. Install ${missing.length > 1 ? 'them' : 'it'}?`))) {
    for (const t of missing) if (!apt(t)) console.log(`  (couldn't install ${t}: install it later if you want it)`)
  }
  let claude = userHas(user, 'claude')
  if (!claude && has('curl') && (await yes(`Install Claude Code for ${user} (Anthropic's installer, run as ${user})?`))) {
    claude = run('su', ['-', user, '-c', 'curl -fsSL https://claude.ai/install.sh | bash']) && userHas(user, 'claude')
  }

  // switched on: Reconnotes reads its settings when it starts
  let restarted = false
  const service = has('systemctl') && spawnSync('systemctl', ['cat', 'reconnotes'], { stdio: 'ignore' }).status === 0
  if (service && (await yes('Restart Reconnotes now, to switch the terminal on?'))) restarted = run('systemctl', ['restart', 'reconnotes'])

  const address = `https://${suggestedAddress(defaultNames())}:${opts.httpsPort ?? 8443}`
  const steps = [
    !restarted && 'Restart Reconnotes: sudo systemctl restart reconnotes',
    opts.https === false
      ? 'Give the server HTTPS – the terminal opens only over it: sudo reconnotes-server https-setup (the guide “HTTPS with a private certificate”)'
      : `In Reconnotes, connect over HTTPS (Settings › Sync), e.g. ${address}`,
    'Open Workspace in the sidebar (or Settings › Sync › Terminal) and enter the terminal’s password.',
    !claude && `Install Claude Code as ${user}, in a terminal tab: curl -fsSL https://claude.ai/install.sh | bash`,
    `Sign in to Claude once, in a terminal tab: claude${has('gh') ? `  – and to GitHub, for private repositories: gh auth login` : ''}`,
  ].filter(Boolean)
  console.log(`\nNext:\n${steps.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n\nThe app shows a checklist of what's still missing when you open the workspace.\nTo switch it off: RECON_TERMINAL=false in ${ENV_FILE}, then restart. Run this again to change the password or the user.`)
}
