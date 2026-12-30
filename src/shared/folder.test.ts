import { describe, expect, it } from 'vitest'
import { matchesFolder } from './folder'

describe('matchesFolder', () => {
  const saved = { ino: '1', birthtime: '2' }

  it('needs the same folder number, and the same creation time when one was saved', () => {
    expect(matchesFolder({ ino: '1', birthtime: '2' }, saved)).toBe(true)
    expect(matchesFolder({ ino: '1', birthtime: '2' }, { ino: '1', birthtime: null })).toBe(true)
    // A disk can give the number of a deleted folder to a new one.
    expect(matchesFolder({ ino: '1', birthtime: '3' }, saved)).toBe(false)
    expect(matchesFolder({ ino: '1', birthtime: null }, saved)).toBe(false)
    expect(matchesFolder({ ino: '2', birthtime: '2' }, saved)).toBe(false)
  })

  it('matches nothing when a folder is not known', () => {
    expect(matchesFolder(null, saved)).toBe(false)
    expect(matchesFolder(saved, undefined)).toBe(false)
    expect(matchesFolder(null, null)).toBe(false)
  })
})
