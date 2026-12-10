import { describe, expect, it } from 'vitest'
import { UpdateCheck, updateLine } from '../src/updates'

const build = { commit: 'aaaaaaa1111111111111111111111111111111111', date: '2026-12-10T12:00:00Z', branch: 'main', repo: 'sam/reconnotes' }
const github = (answer: () => Response) => {
  const asked: string[] = []
  const fn = (async (url: string) => (asked.push(url), answer())) as unknown as typeof fetch
  return { fn, asked }
}

describe('is the server up to date', () => {
  it('compares its commit with the branch on GitHub', async () => {
    const gh = github(() => Response.json({ ahead_by: 2, commits: [{ sha: 'b' }, { sha: 'ccccccc' }] }))
    const s = await new UpdateCheck(true, build, gh.fn).status()
    expect(gh.asked[0]).toBe(`https://api.github.com/repos/sam/reconnotes/compare/${build.commit}...main`)
    expect(s).toMatchObject({ behind: 2, latest: 'ccccccc', error: null, command: 'sudo reconnotes-update' })
    expect(updateLine(s)).toContain('2 commits behind')
    expect(updateLine(s)).toContain('sudo reconnotes-update')
  })

  it('asks GitHub at most hourly, unless told to look again', async () => {
    const gh = github(() => Response.json({ ahead_by: 0, commits: [] }))
    const u = new UpdateCheck(true, build, gh.fn)
    expect((await u.status()).behind).toBe(0)
    await u.status()
    expect(gh.asked).toHaveLength(1)
    await u.status(true)
    expect(gh.asked).toHaveLength(2)
    expect(updateLine(u.cached())).toContain('the newest version')
  })

  it('says why it can’t tell, and never asks when switched off or built without git', async () => {
    const gh = github(() => new Response('nope', { status: 404 }))
    expect((await new UpdateCheck(true, build, gh.fn).status()).error).toContain('doesn’t know this commit')
    expect((await new UpdateCheck(false, build, gh.fn).status()).error).toContain('switched off')
    expect((await new UpdateCheck(true, { ...build, commit: null }, gh.fn).status()).error).toContain('without its git history')
    expect(gh.asked).toHaveLength(1)
    expect(updateLine({ ...(await new UpdateCheck(false, build, gh.fn).status()) })).toBe('The Reconnotes server runs aaaaaaa (2026-12-10).')
  })
})
