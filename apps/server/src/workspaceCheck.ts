import fs from 'node:fs'
import type { TerminalStatus } from './terminal'
import type { UserSsh } from './userSsh'

/**
 * What the workspace needs, and what's there: shown in the app as a
 * checklist (with the command for each missing piece) before the workspace
 * opens, so setting it up needs no guesswork.
 */
export interface WorkspaceCheck {
  /** running in a Docker container: the terminal (and so the workspace) needs the plain Linux install */
  docker: boolean
  enabled: boolean
  ready: boolean
  user: string | null
  secure: boolean
  /** logging in over SSH as the user: null if it worked (or wasn't tried) */
  sshError: string | null
  tools: { tmux: boolean; git: boolean; claude: boolean; gh: boolean; ghSignedIn: boolean } | null
}

const TOOLS_SCRIPT = `for t in tmux git claude gh; do command -v $t >/dev/null 2>&1 && echo $t; done; command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 && echo gh-signed-in; true`

export function inDocker(): boolean {
  try {
    return fs.existsSync('/.dockerenv') || /docker|containerd|kubepods/.test(fs.readFileSync('/proc/1/cgroup', 'utf8'))
  } catch {
    return false
  }
}

export async function checkWorkspace(status: TerminalStatus, ssh: UserSsh, docker = inDocker()): Promise<WorkspaceCheck> {
  const out: WorkspaceCheck = { docker, enabled: status.enabled, ready: status.ready, user: status.user, secure: status.secure, sshError: null, tools: null }
  if (!status.ready) return out
  try {
    const r = await ssh.exec(TOOLS_SCRIPT, { timeoutMs: 15_000 })
    const have = new Set(r.stdout.split('\n').map((l) => l.trim()))
    out.tools = { tmux: have.has('tmux'), git: have.has('git'), claude: have.has('claude'), gh: have.has('gh'), ghSignedIn: have.has('gh-signed-in') }
  } catch (e) {
    out.sshError = (e as Error).message
  }
  return out
}
