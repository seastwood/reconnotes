import { useEffect, useState } from 'react'
import { api } from './api'

/**
 * "Made by" on a 3D model (editor/model3d.tsx; server: GET /api/models3d/makers):
 * who writes its script – your AI as Settings › AI says (''), one of your AI
 * agents (its id), or Claude on your Claude plan ('claude').
 */

export interface Maker {
  id: string
  name: string
  model: string
}

const MAKER_KEY = 'reconnotes.model3d.maker'
/** The one picked last: a new model starts with it. */
export function lastMaker(): string {
  try {
    return localStorage.getItem(MAKER_KEY) ?? ''
  } catch {
    return ''
  }
}

let makersLoad: Promise<Maker[]> | null = null
/** Who can make a model: your AI agents and Claude (asked once per page load; again after a failure). */
export function useMakers(): Maker[] | null {
  const [makers, setMakers] = useState<Maker[] | null>(null)
  useEffect(() => {
    let alive = true
    makersLoad ??= api<{ makers: Maker[] }>('GET', '/api/models3d/makers').then((r) => r.makers)
    makersLoad.then(
      (m) => alive && setMakers(m),
      () => ((makersLoad = null), alive && setMakers([])),
    )
    return () => void (alive = false)
  }, [])
  return makers
}

export function setLastMaker(id: string) {
  try {
    localStorage.setItem(MAKER_KEY, id)
  } catch {
    /* private mode */
  }
}
