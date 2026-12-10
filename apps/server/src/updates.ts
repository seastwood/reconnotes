import { log } from './log'

/**
 * Is this server up to date?
 * ==========================
 *
 * The build stamps in which commit it was made from (build.mjs). Asked – by
 * Settings › Sync, or when an AI app connects – the server compares that with
 * the newest commit on GitHub and says how far behind it is, with the one
 * command that updates it (scripts/update.sh). Nothing is checked unless
 * asked, an answer is kept for an hour, and RECON_UPDATE_CHECK=false stops
 * it reaching GitHub at all.
 */

declare const __BUILD__: { commit: string | null; date: string | null; branch: string | null; repo: string | null } | undefined

export const BUILD = typeof __BUILD__ !== 'undefined' ? __BUILD__ : { commit: null, date: null, branch: null, repo: null }

/** the command that updates a server installed from git (scripts/update.sh, linked by its first run) */
export const UPDATE_COMMAND = 'sudo reconnotes-update'

export interface UpdateStatus {
  /** the commit this server runs, its date and branch (null: built without git, e.g. in Docker) */
  commit: string | null
  date: string | null
  branch: string | null
  /** newest commit of that branch on GitHub, and how many commits this server lacks */
  latest: string | null
  behind: number | null
  checkedAt: number | null
  /** why it couldn't tell */
  error: string | null
  command: string
}

const HOUR = 3_600_000

export class UpdateCheck {
  private last: { at: number; status: UpdateStatus } | null = null
  private pending: Promise<UpdateStatus> | null = null

  constructor(
    private enabled = true,
    private build = BUILD,
    private fetchFn: typeof fetch = fetch,
  ) {}

  /** What's known without asking GitHub (the last answer, if any). */
  cached(): UpdateStatus | null {
    return this.last?.status ?? null
  }

  async status(refresh = false): Promise<UpdateStatus> {
    if (!refresh && this.last && Date.now() - this.last.at < HOUR) return this.last.status
    this.pending ??= this.check().finally(() => (this.pending = null))
    return this.pending
  }

  private async check(): Promise<UpdateStatus> {
    const { commit, date, branch, repo } = this.build
    const base = { commit, date, branch, latest: null, behind: null, checkedAt: null, command: UPDATE_COMMAND }
    const done = (s: UpdateStatus) => ((this.last = { at: Date.now(), status: s }), s)
    if (!commit || !repo) return done({ ...base, error: 'This server was built without its git history (for example in Docker), so it can’t tell which version it is.' })
    if (!this.enabled) return done({ ...base, error: 'Checking for updates is switched off (RECON_UPDATE_CHECK=false).' })
    const want = branch && branch !== 'HEAD' ? branch : 'main'
    try {
      const res = await this.fetchFn(`https://api.github.com/repos/${repo}/compare/${commit}...${encodeURIComponent(want)}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'reconnotes-server' },
        signal: AbortSignal.timeout(8_000),
      })
      if (!res.ok) throw new Error(res.status === 404 ? `GitHub doesn’t know this commit on ${want} (was it pushed?)` : `GitHub answered ${res.status}`)
      const c = (await res.json()) as { ahead_by?: number; commits?: { sha: string }[] }
      const behind = Number(c.ahead_by ?? 0)
      return done({ ...base, behind, latest: behind ? (c.commits?.at(-1)?.sha ?? null) : commit, checkedAt: Date.now(), error: null })
    } catch (e) {
      log.warn(`update check: ${(e as Error).message}`)
      return done({ ...base, error: `Couldn’t check GitHub: ${(e as Error).message}` })
    }
  }
}

/** One line about it, for AI apps and the log. */
export function updateLine(s: UpdateStatus | null): string {
  if (!s?.commit) return ''
  const v = `${s.commit.slice(0, 7)}${s.date ? ` (${s.date.slice(0, 10)})` : ''}`
  if (s.behind === null) return `The Reconnotes server runs ${v}.`
  if (s.behind === 0) return `The Reconnotes server runs ${v}, the newest version.`
  return `The Reconnotes server runs ${v} and is ${s.behind} commit${s.behind === 1 ? '' : 's'} behind GitHub: features you read about in its code may not be live yet. The user updates it with \`${s.command}\` on the server.`
}
