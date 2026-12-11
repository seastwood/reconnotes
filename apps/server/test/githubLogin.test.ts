import { describe, expect, it } from 'vitest'
import { GithubLoginFlow, identityOf, pollStep } from '../src/githubLogin'
import type { UserSsh } from '../src/userSsh'

describe('Connect GitHub in the app', () => {
  it('reads GitHub’s poll answers', () => {
    expect(pollStep({ error: 'authorization_pending' }, 5)).toEqual({ wait: 5 })
    expect(pollStep({ error: 'slow_down', interval: 15 }, 5)).toEqual({ wait: 15 })
    expect(pollStep({ error: 'slow_down' }, 5)).toEqual({ wait: 10 })
    expect(pollStep({ access_token: 'gho_x' }, 5)).toEqual({ token: 'gho_x' })
    expect('error' in pollStep({ error: 'expired_token' }, 5)).toBe(true)
    expect('error' in pollStep({ error: 'access_denied' }, 5)).toBe(true)
  })

  it('makes a git identity from a GitHub user', () => {
    expect(identityOf({ id: 7, login: 'sam', name: 'Sam Lee' })).toEqual({ name: 'Sam Lee', email: '7+sam@users.noreply.github.com' })
    expect(identityOf({ id: 7, login: 'sam', name: null })).toEqual({ name: 'sam', email: '7+sam@users.noreply.github.com' })
    expect(identityOf({})).toBeNull()
  })

  it('shows a code, then gives the token to gh on stdin and sets who commits', async () => {
    const ran: { command: string; input?: string }[] = []
    const ssh = {
      exec: async (command: string, opts: { input?: string } = {}) => {
        ran.push({ command, input: opts.input })
        return { code: 0, stdout: command.startsWith('command -v gh') ? 'yes\n' : '', stderr: '' }
      },
    } as unknown as UserSsh
    let polls = 0
    const http = (async (url: string) => {
      const body = (j: unknown) => ({ ok: true, status: 200, json: async () => j }) as Response
      if (url.endsWith('/device/code')) return body({ device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 0 })
      if (url.endsWith('/access_token')) return body(++polls < 2 ? { error: 'authorization_pending' } : { access_token: 'gho_secret' })
      return body({ id: 7, login: 'sam', name: 'Sam' })
    }) as unknown as typeof fetch
    const flow = new GithubLoginFlow(ssh, http)
    expect(await flow.start()).toMatchObject({ state: 'waiting', code: 'ABCD-1234' })
    for (let i = 0; i < 50 && flow.status().state !== 'done'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(flow.status()).toEqual({ state: 'done', login: 'sam', identity: 'Sam <7+sam@users.noreply.github.com>' })
    const login = ran.find((r) => r.command.includes('--with-token'))!
    expect(login.input).toBe('gho_secret\n')
    expect(ran.some((r) => r.command.includes('gho_secret'))).toBe(false)
  })
})
