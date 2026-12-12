import { describe, expect, it } from 'vitest'
import { aboutOf } from '../src/models3d'

describe('aboutOf', () => {
  it('keeps named notes', () => {
    expect(aboutOf({ notes: ['abcdefgh12'], unlocked: [] })).toEqual({ notes: ['abcdefgh12'], unlocked: [] })
  })
  it('without notes, finds them by search in the chat’s folders (as the web sends it, and as a job keeps it)', () => {
    const sent = aboutOf({ search: true, folders: ['folder1234'], unlocked: ['locked1234'] })
    expect(sent).toEqual({ notes: [], unlocked: ['locked1234'], search: { folders: ['folder1234'] } })
    expect(aboutOf(sent)).toEqual(sent)
  })
  it('nothing to go on: none', () => {
    expect(aboutOf({ notes: [] })).toBeNull()
    expect(aboutOf(undefined)).toBeNull()
  })
})
