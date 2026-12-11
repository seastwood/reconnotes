import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { utils } from 'ssh2'
import { WORKSPACE_DOC, createFolder, createNote, getContent, noteDocName, updateNote } from '@reconnotes/core'
import { loadConfig } from '../src/config'
import { createApp, type App } from '../src/app'
import { hashPassword, terminalPaths } from '../src/terminal'
import { cloneSource, inside, parseStatus, webOf, withHook } from '../src/projects'
import { UserSsh } from '../src/userSsh'
import { sh } from '../src/userSsh'
import { checkWorkspace } from '../src/workspaceCheck'

describe('project pieces', () => {
  it('keeps every path inside the project', () => {
    expect(inside('/home/sam/p', 'src/a.ts')).toBe('/home/sam/p/src/a.ts')
    expect(inside('/home/sam/p', '../../etc/passwd')).toBe('/home/sam/p/etc/passwd')
    expect(inside('/home/sam/p', '/etc/passwd')).toBe('/home/sam/p/etc/passwd')
    expect(inside('/home/sam/p', '')).toBe('/home/sam/p')
  })

  it('clones only real repository addresses – never an option or a command transport', () => {
    expect(cloneSource('sam/site')).toEqual({ kind: 'github', repo: 'sam/site' })
    expect(cloneSource('https://github.com/sam/site.git')).toEqual({ kind: 'url', url: 'https://github.com/sam/site.git' })
    expect(cloneSource('git@github.com:sam/site.git')).toEqual({ kind: 'url', url: 'git@github.com:sam/site.git' })
    for (const bad of ['--upload-pack=touch /tmp/x', '-u x/y', 'ext::sh -c touch% /tmp/x', 'file:///etc', '/etc/passwd', 'http://x/y', 'a/b; rm -rf ~', '../x/y'])
      expect(cloneSource(bad), bad).toBeNull()
  })

  it('gives up on an SSH server it can’t reach – and tries afresh next time, never hanging', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-ssh-'))
    const p = terminalPaths(d)
    fs.mkdirSync(p.dir, { recursive: true })
    fs.writeFileSync(p.key, utils.generateKeyPairSync('ed25519').private)
    fs.writeFileSync(p.hostKey, utils.generateKeyPairSync('ed25519').public)
    const u = new UserSsh({ dataDir: d, terminalUser: 'sam', terminalHost: '127.0.0.1', terminalPort: 1 })
    await expect(u.exec('true')).rejects.toThrow()
    await expect(u.exec('true')).rejects.toThrow(/ECONNREFUSED/)
    u.close()
    fs.rmSync(d, { recursive: true, force: true })
  })

  it('quotes anything for the shell', () => {
    expect(sh(`it's "x" $(rm -rf /)`)).toBe(`'it'\\''s "x" $(rm -rf /)'`)
  })

  it('reads git’s status: branch, upstream, ahead/behind, changes and renames', () => {
    const z = ['## main...origin/main [ahead 2, behind 1]', ' M src/app.ts', '?? notes with spaces.md', 'R  new.ts', 'old.ts', 'A  added.ts', ''].join('\0')
    expect(parseStatus(z)).toEqual({
      branch: 'main',
      upstream: 'origin/main',
      ahead: 2,
      behind: 1,
      files: [
        { path: 'src/app.ts', x: ' ', y: 'M' },
        { path: 'notes with spaces.md', x: '?', y: '?' },
        { path: 'new.ts', x: 'R', y: ' ', from: 'old.ts' },
        { path: 'added.ts', x: 'A', y: ' ' },
      ],
    })
    expect(parseStatus('## No commits yet on main\0')).toMatchObject({ branch: 'main', upstream: null })
  })

  it('finds the repository’s web page from its remote', () => {
    expect(webOf('git@github.com:sam/site.git')).toBe('https://github.com/sam/site')
    expect(webOf('https://github.com/sam/site.git')).toBe('https://github.com/sam/site')
    expect(webOf('https://token@gitlab.com/sam/group/site')).toBe('https://gitlab.com/sam/group/site')
    expect(webOf('/srv/git/site.git')).toBeNull()
  })

  it('adds its SessionStart hook to Claude’s local settings, once, keeping the rest', () => {
    const first = withHook('{"permissions":{"allow":["Bash(ls)"]}}', 'curl http://127.0.0.1:8787/mcp/context')
    const again = JSON.parse(withHook(first, 'curl http://127.0.0.1:8787/mcp/context -v'))
    expect(again.permissions.allow).toEqual(['Bash(ls)'])
    expect(again.hooks.SessionStart).toHaveLength(1)
    expect(again.hooks.SessionStart[0].hooks[0].command).toContain('-v')
    expect(JSON.parse(withHook('not json', 'x/mcp/context')).hooks.SessionStart).toHaveLength(1)
  })
})

describe('the workspace’s setup checklist', () => {
  const status = { enabled: true, ready: true, user: 'sam', secure: true, lockedUntil: null, log: [], remembered: [] }
  const ssh = (stdout: string) => ({ exec: async () => ({ code: 0, stdout, stderr: '' }) }) as never
  it('lists the tools the user has', async () => {
    expect((await checkWorkspace(status, ssh('tmux\ngit\ngh\n'), false)).tools).toEqual({ tmux: true, git: true, claude: false, gh: true, ghSignedIn: false })
  })
  it('says when the server can’t log in, and doesn’t try before the terminal is set up', async () => {
    const failing = { exec: async () => Promise.reject(new Error('connect ECONNREFUSED')) } as never
    expect((await checkWorkspace(status, failing, false)).sshError).toContain('ECONNREFUSED')
    const c = await checkWorkspace({ ...status, ready: false }, failing, false)
    expect(c).toMatchObject({ ready: false, sshError: null, tools: null })
  })
  it('knows Docker can’t have it', async () => {
    expect((await checkWorkspace({ ...status, enabled: false, ready: false }, ssh(''), true)).docker).toBe(true)
  })
})

describe('the workspace on the server', () => {
  const TOKEN = 'test-token-0123456789abcdef'
  let app: App
  let base: string
  let dir: string
  const FOLDER = 'folderprojwork01'

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnotes-proj-'))
    const p = terminalPaths(dir)
    fs.mkdirSync(p.dir, { recursive: true })
    const host = utils.generateKeyPairSync('ed25519')
    fs.writeFileSync(p.key, utils.generateKeyPairSync('ed25519').private)
    fs.writeFileSync(p.hostKey, host.public)
    fs.writeFileSync(p.password, hashPassword('the terminal password'))
    app = createApp(loadConfig({ RECON_TOKEN: TOKEN, RECON_DATA_DIR: dir, RECON_AUTO_HANDWRITING: 'false', RECON_TERMINAL: 'true', RECON_TERMINAL_USER: 'sam', RECON_TERMINAL_PORT: '1' }), { backups: false })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const call = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(base + p, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https', ...headers }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({
      status: r.status,
      body: await r.json(),
    }))

  it('answers the setup checklist without the unlock', async () => {
    const r = await call('GET', '/api/workspace/check')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ enabled: true, ready: true, user: 'sam', secure: true, tools: null })
    expect(r.body.sshError).toContain('ECONNREFUSED')
  })

  it('stays locked without the terminal’s password; an unlock opens it, and locking closes it again', async () => {
    expect((await call('GET', '/api/projects')).status).toBe(423)
    expect((await call('GET', '/api/projects', undefined, { 'X-Terminal-Unlock': 'made-up' })).status).toBe(423)
    expect((await call('POST', '/api/terminal/unlock', { password: 'wrong' })).status).toBe(401)
    const u = await call('POST', '/api/terminal/unlock', { password: 'the terminal password' })
    expect(u.body.token).toBeTruthy()
    // the files are reached over SSH as the user: here there is no SSH server, so it fails – but it got past the lock
    expect((await call('GET', '/api/projects', undefined, { 'X-Terminal-Unlock': u.body.token })).status).not.toBe(423)
    // not over plain http
    expect((await call('GET', '/api/projects', undefined, { 'X-Terminal-Unlock': u.body.token, 'X-Forwarded-Proto': 'http' })).status).toBe(423)
    await call('POST', '/api/terminal/lock', undefined, { 'X-Terminal-Unlock': u.body.token })
    expect((await call('GET', '/api/projects', undefined, { 'X-Terminal-Unlock': u.body.token })).status).toBe(423)
  })

  it('remembers a device when asked, until it’s forgotten', async () => {
    const u = await call('POST', '/api/terminal/unlock', { password: 'the terminal password', remember: true })
    expect(u.body.remembered).toBe(true)
    const h = { 'X-Terminal-Unlock': u.body.token }
    expect((await call('GET', '/api/projects', undefined, h)).status).not.toBe(423)
    const st = await call('GET', '/api/terminal')
    expect(st.body.remembered).toHaveLength(1)
    // the token is kept hashed on the server, never as it is
    expect(fs.readFileSync(terminalPaths(dir).remembered, 'utf8')).not.toContain(u.body.token)
    await call('POST', '/api/terminal/forget', { id: st.body.remembered[0].id })
    expect((await call('GET', '/api/projects', undefined, h)).status).toBe(423)
  })

  it('lets anyone switch an automation off, but not on, without the unlock', async () => {
    expect((await call('POST', '/api/automations', { projectId: 'x' })).status).toBe(423)
    expect((await call('GET', '/api/automations')).status).toBe(200)
  })

  it('hands Claude, as a session starts, the project’s context, memory and to-dos – for its own key only', async () => {
    const para = (t: string) => {
      const p = new Y.XmlElement('paragraph')
      p.insert(0, [new Y.XmlText(t)])
      return p
    }
    await app.sync.change(WORKSPACE_DOC, (ws) => {
      createFolder(ws, { id: FOLDER, name: 'Website' })
      createNote(ws, { id: 'noteprojctx00001', title: 'How we work', folderId: FOLDER })
      createNote(ws, { id: 'noteprojmem00001', title: 'Website – memory', folderId: FOLDER })
      createNote(ws, { id: 'noteprojtodo0001', title: 'Todo', folderId: FOLDER })
      updateNote(ws, 'noteprojctx00001', { tags: ['ai-context'] })
    })
    await app.sync.change(noteDocName('noteprojctx00001'), (d) => getContent(d).insert(0, [para('How we work'), para('Tests before pushing.')]))
    await app.sync.change(noteDocName('noteprojmem00001'), (d) => getContent(d).insert(0, [para('Website – memory'), para('2026-12-10: the login fix needed a cache bust.')]))
    const item = new Y.XmlElement('taskItem')
    item.setAttribute('aiId', 'aitaskproj0001')
    item.setAttribute('aiStatus', 'ready')
    item.insert(0, [para('Make the footer sticky')])
    const list = new Y.XmlElement('taskList')
    list.insert(0, [item])
    await app.sync.change(noteDocName('noteprojtodo0001'), (d) => getContent(d).insert(0, [para('Todo'), list]))
    // a project, as create() leaves it (its folder on disk is made over SSH, which a test can't reach)
    const made = (await call('POST', '/api/agent-keys', { name: 'Claude – Website', folders: [FOLDER], tasks: true, write: true })).body
    const { key, token } = made as { key: { id: string }; token: string }
    app.store.setSetting('projects', [{ id: 'proj000000000001', name: 'Website', dir: '/home/sam/projects/website', folderId: FOLDER, memoryNoteId: 'noteprojmem00001', keyId: key.id, createdAt: Date.now() }])
    const ctx = await fetch(`${base}/mcp/context`, { headers: { Authorization: `Bearer ${token}` } })
    expect(ctx.status).toBe(200)
    const text = await ctx.text()
    expect(text).toContain('the project “Website”')
    expect(text).toContain('Tests before pushing.')
    expect(text).toContain('the login fix needed a cache bust')
    expect(text).toContain('append_to_note')
    expect(text).toContain('noteprojtodo0001:aitaskproj0001 – Make the footer sticky')
    // another app's key isn't a project's; no key, nothing
    const other = (await call('POST', '/api/agent-keys', { name: 'Other', all: true })).body.token as string
    expect((await fetch(`${base}/mcp/context`, { headers: { Authorization: `Bearer ${other}` } })).status).toBe(404)
    expect((await fetch(`${base}/mcp/context`)).status).toBe(401)
  })
})

describe('git in the workspace: history, commit, push and branches (real git, run here instead of over SSH)', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { Projects, authFailed, behindRemote, privateEmail } = await import('../src/projects')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-git-'))
  const dir = path.join(root, 'work')
  const bare = path.join(root, 'origin.git')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', PATH: `${root}/bin:${process.env.PATH}` }
  // no gh here: the panel shouldn't ask GitHub about a local remote anyway
  fs.mkdirSync(`${root}/bin`)
  fs.writeFileSync(`${root}/bin/gh`, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, env, encoding: 'utf8' })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env })
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { env })
  git('config', 'user.email', 'sam@example.com')
  git('config', 'user.name', 'Sam')
  git('remote', 'add', 'origin', bare)
  const ssh = {
    exec: async (command: string, opts: { input?: string } = {}) => {
      const r = spawnSync('bash', ['-c', command], { input: opts.input ?? '', env, encoding: 'utf8' })
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
    },
  }
  const store = { getSetting: () => [{ id: 'p1', name: 'site', dir, folderId: null, memoryNoteId: null, keyId: null, createdAt: 0 }] }
  const projects = new Projects({ store, ssh } as never)

  it('commits everything with a message, and shows it in the history as not pushed', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
    await expect(projects.commit('p1', '   ')).rejects.toThrow(/message/)
    expect(await projects.commit('p1', 'First: a "quoted" $HOME `thing`')).toMatch(/^Committed \w+ First: a "quoted" \$HOME `thing`$/)
    await expect(projects.commit('p1', 'again')).rejects.toThrow(/Nothing changed/)
    const s = await projects.git('p1')
    expect(s.branch).toBe('main')
    expect(s.log).toHaveLength(1)
    expect(s.log[0]).toMatchObject({ subject: 'First: a "quoted" $HOME `thing`', author: 'Sam', pushed: false })
    expect(s.branches).toEqual(['main'])
    expect(s.github).toBeNull()
  })
  it('pushes (linking a new branch to origin), after which the commits count as pushed', async () => {
    expect(await projects.push('p1')).toBe('Pushed.')
    const s = await projects.git('p1')
    expect(s.upstream).toBe('origin/main')
    expect(s.log[0].pushed).toBe(true)
    expect(await projects.push('p1')).toMatch(/Nothing to push/)
  })
  it('makes and switches branches, refusing names git can’t take', async () => {
    await expect(projects.switchBranch('p1', 'bad name', true)).rejects.toThrow(/can’t be a branch name/)
    await expect(projects.switchBranch('p1', '--force', true)).rejects.toThrow(/isn’t a branch name/)
    expect(await projects.switchBranch('p1', 'feature/x', true)).toMatch(/new branch/)
    await expect(projects.switchBranch('p1', 'feature/x', true)).rejects.toThrow(/already/)
    fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n')
    await projects.commit('p1', 'Second')
    let s = await projects.git('p1')
    expect(s.branch).toBe('feature/x')
    expect(s.branches.sort()).toEqual(['feature/x', 'main'])
    expect(s.log.map((c) => [c.subject, c.pushed])).toEqual([['Second', false], ['First: a "quoted" $HOME `thing`', true]])
    expect(await projects.switchBranch('p1', 'main', false)).toBe('On main.')
    s = await projects.git('p1')
    expect(s.log).toHaveLength(1)
  })
  it('knows when the remote wants a sign-in', () => {
    expect(authFailed("remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/s/r/'")).toBe(true)
    expect(authFailed('fatal: could not read Username for \'https://github.com\': terminal prompts disabled')).toBe(true)
    expect(authFailed('Everything up-to-date')).toBe(false)
  })
  it('tells a private-email refusal apart from being behind', () => {
    const gh007 = 'remote: error: GH007: Your push would publish a private email address.\n ! [remote rejected] HEAD -> main (push declined due to email privacy restrictions)'
    expect(privateEmail(gh007)).toBe(true)
    expect(behindRemote(gh007)).toBe(false)
    expect(behindRemote(' ! [rejected]        HEAD -> main (fetch first)')).toBe(true)
    expect(privateEmail(' ! [rejected]        HEAD -> main (non-fast-forward)')).toBe(false)
  })
  it('on a private-email refusal, switches to the GitHub no-reply address, re-signs the unpushed commits and pushes', async () => {
    // the remote refuses commits by sam@example.com, as GitHub does with GH007
    fs.writeFileSync(
      path.join(bare, 'hooks', 'pre-receive'),
      '#!/bin/sh\nwhile read old new ref; do if git log --format=%ae%n%ce "$old..$new" 2>/dev/null | grep -q sam@example.com; then echo "error: GH007: Your push would publish a private email address."; exit 1; fi; done\n',
      { mode: 0o755 },
    )
    fs.writeFileSync(`${root}/bin/gh`, '#!/bin/sh\nprintf "42\\tsam\\tSam S\\n"\n', { mode: 0o755 })
    fs.writeFileSync(path.join(dir, 'c.txt'), 'three\n')
    fs.writeFileSync(path.join(dir, 'd.txt'), 'four\n')
    await projects.commit('p1', 'Third')
    fs.writeFileSync(path.join(dir, 'e.txt'), 'not committed\n')
    await expect(projects.push('p1')).rejects.toMatchObject({ status: 422 })
    expect(await projects.push('p1', { noreply: true })).toMatch(/42\+sam@users\.noreply\.github\.com.*Pushed\.$/)
    expect(git('log', '-2', '--format=%an <%ae> %s').trim().split('\n')).toEqual(['Sam S <42+sam@users.noreply.github.com> Third', 'Sam <sam@example.com> First: a "quoted" $HOME `thing`'])
    expect(fs.readFileSync(path.join(dir, 'e.txt'), 'utf8')).toBe('not committed\n')
    expect((await projects.git('p1')).log[0].pushed).toBe(true)
  })
})
