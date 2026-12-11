import type { UserSsh } from './userSsh'
import { sh } from './userSsh'

/**
 * Connect GitHub, inside the app
 * ==============================
 *
 * GitHub's device flow, run by the server instead of `gh auth login -w` in a
 * terminal tab: the app shows a one-time code and a link to
 * github.com/login/device; the server waits for the user to approve it, then
 * hands the token to gh as the terminal's user (`gh auth login --with-token`,
 * read from stdin, never on a command line) and runs `gh auth setup-git`, so
 * git push and pull (and Claude's) work with it. When git doesn't know who the
 * user is yet, their GitHub name and no-reply address are set too.
 *
 * It asks as the GitHub CLI's own OAuth app (gh's public client id), so the
 * token is the same kind `gh auth login` makes, with the scopes gh needs.
 */

/** the GitHub CLI's OAuth app (public: it's in gh's source) */
export const GH_CLIENT_ID = '178c6fc778ccc68e1d6a'
/** what gh asks for (repo, read:org, gist), plus workflow so changes to .github/workflows can be pushed */
export const GH_SCOPES = 'repo read:org gist workflow'

export type GithubLogin =
  | { state: 'idle' }
  | { state: 'waiting'; code: string; url: string; expiresAt: number }
  | { state: 'finishing' }
  | { state: 'done'; login: string | null; identity: string | null }
  | { state: 'failed'; error: string }

/** What one poll of the token endpoint means. */
export type PollStep = { token: string } | { wait: number } | { error: string }

/** GitHub's answer to a token poll → keep waiting (seconds), the token, or why it stopped. */
export function pollStep(j: { access_token?: string; error?: string; error_description?: string; interval?: number }, interval: number): PollStep {
  if (j.access_token) return { token: j.access_token }
  switch (j.error) {
    case 'authorization_pending':
      return { wait: interval }
    case 'slow_down':
      return { wait: Math.max(interval + 5, j.interval ?? 0) }
    case 'expired_token':
      return { error: 'The code expired before it was entered. Connect GitHub again for a new one.' }
    case 'access_denied':
      return { error: 'GitHub says the request was cancelled.' }
    default:
      return { error: `GitHub said: ${j.error_description || j.error || 'no token'}` }
  }
}

/** A git identity from a GitHub user: their name (or login) and their no-reply address. */
export function identityOf(u: { id?: number; login?: string; name?: string | null }): { name: string; email: string } | null {
  if (!u.login || typeof u.id !== 'number') return null
  return { name: (u.name ?? '').trim() || u.login, email: `${u.id}+${u.login}@users.noreply.github.com` }
}

export class GithubLoginFlow {
  private s: GithubLogin = { state: 'idle' }
  private run = 0

  constructor(
    private ssh: UserSsh,
    private http: typeof fetch = fetch,
  ) {}

  status(): GithubLogin {
    if (this.s.state === 'waiting' && Date.now() > this.s.expiresAt) this.s = { state: 'failed', error: 'The code expired before it was entered. Connect GitHub again for a new one.' }
    return this.s
  }

  cancel() {
    this.run++
    this.s = { state: 'idle' }
  }

  /** Ask GitHub for a code to show; the server then waits in the background for it to be entered. */
  async start(): Promise<GithubLogin> {
    const gh = await this.ssh.exec('command -v gh >/dev/null && echo yes', { timeoutMs: 15_000 })
    if (!gh.stdout.includes('yes')) throw new Error('The GitHub CLI isn’t installed on the server. Install it (sudo apt install gh), then Connect GitHub again.')
    const res = await this.http('https://github.com/login/device/code', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: GH_CLIENT_ID, scope: GH_SCOPES }),
      signal: AbortSignal.timeout(15_000),
    })
    const j = (await res.json().catch(() => ({}))) as { device_code?: string; user_code?: string; verification_uri?: string; expires_in?: number; interval?: number; error_description?: string }
    if (!res.ok || !j.device_code || !j.user_code) throw new Error(`GitHub didn’t give a code: ${j.error_description ?? res.status}`)
    const run = ++this.run
    this.s = { state: 'waiting', code: j.user_code, url: j.verification_uri ?? 'https://github.com/login/device', expiresAt: Date.now() + (j.expires_in ?? 900) * 1000 }
    void this.wait(run, j.device_code, j.interval ?? 5).catch((e: Error) => {
      if (run === this.run) this.s = { state: 'failed', error: e.message }
    })
    return this.s
  }

  private async wait(run: number, deviceCode: string, interval: number) {
    for (;;) {
      await new Promise((r) => setTimeout(r, interval * 1000))
      if (run !== this.run || this.status().state !== 'waiting') return
      const res = await this.http('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: GH_CLIENT_ID, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null)
      // a network hiccup: try again at the next interval
      if (!res) continue
      const step = pollStep((await res.json().catch(() => ({}))) as Parameters<typeof pollStep>[0], interval)
      if (run !== this.run) return
      if ('wait' in step) {
        interval = step.wait
        continue
      }
      if ('error' in step) {
        this.s = { state: 'failed', error: step.error }
        return
      }
      this.s = { state: 'finishing' }
      const done = await this.finish(step.token)
      if (run === this.run) this.s = done
      return
    }
  }

  /** Give gh the token, let git use it, and (when git doesn't know who you are) set your GitHub name and address. */
  private async finish(token: string): Promise<GithubLogin> {
    const r = await this.ssh.exec('gh auth login -h github.com --git-protocol https --with-token 2>&1 && gh auth setup-git -h github.com 2>&1', { input: token + '\n', timeoutMs: 60_000 })
    if (r.code !== 0) return { state: 'failed', error: `gh couldn’t save the sign-in: ${(r.stdout + r.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300) || 'it failed'}` }
    let login: string | null = null
    let identity: string | null = null
    const user = await this.http('https://api.github.com/user', { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'reconnotes' }, signal: AbortSignal.timeout(15_000) })
      .then((x) => (x.ok ? (x.json() as Promise<{ id?: number; login?: string; name?: string | null }>) : null))
      .catch(() => null)
    login = user?.login ?? null
    const id = user && identityOf(user)
    if (id) {
      const set = await this.ssh.exec(`git config --global user.email >/dev/null && exit 7; git config --global user.name ${sh(id.name)} && git config --global user.email ${sh(id.email)}`, { timeoutMs: 15_000 })
      if (set.code === 0) identity = `${id.name} <${id.email}>`
    }
    return { state: 'done', login, identity }
  }
}
