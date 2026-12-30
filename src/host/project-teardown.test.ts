import { mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { outgoingProjectRoot, shouldStopSessionsOnWatchFault } from './project-teardown'

describe('outgoingProjectRoot', () => {
  it('keeps sessions when the current project is reopened', () => {
    expect(outgoingProjectRoot('/tmp/app', '/tmp/app')).toBeNull()
  })

  it('keeps sessions when the same directory is reopened through an alias', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-teardown-root-'))
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-teardown-alias-')), 'project')
    symlinkSync(root, alias)
    expect(outgoingProjectRoot(root, alias)).toBeNull()
    expect(outgoingProjectRoot(alias, root)).toBeNull()
  })

  it('stops the outgoing project when the root changes', () => {
    expect(outgoingProjectRoot('/tmp/app', '/tmp/other')).toBe('/tmp/app')
  })

  it('stops the lost project when a watch cannot be kept', () => {
    expect(outgoingProjectRoot('/tmp/app', null)).toBe('/tmp/app')
  })

  it('leaves sessions alone when no project was open', () => {
    expect(outgoingProjectRoot(null, '/tmp/app')).toBeNull()
    expect(outgoingProjectRoot(null, null)).toBeNull()
  })

  it('releases only the closed project', () => {
    expect(outgoingProjectRoot('/tmp/app', null)).toBe('/tmp/app')
  })
})

describe('shouldStopSessionsOnWatchFault', () => {
  it('keeps sessions while a same-root reopen is pending', () => {
    expect(shouldStopSessionsOnWatchFault('/tmp/app', '/tmp/app')).toBe(false)
  })

  it('keeps sessions while an alias of the open project is being opened', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-teardown-watch-'))
    const alias = join(mkdtempSync(join(tmpdir(), 'carbonide-teardown-watch-alias-')), 'project')
    symlinkSync(root, alias)
    expect(shouldStopSessionsOnWatchFault(root, alias)).toBe(false)
  })

  it('stops the failed project when no same-root open is pending', () => {
    expect(shouldStopSessionsOnWatchFault('/tmp/app', null)).toBe(true)
    expect(shouldStopSessionsOnWatchFault('/tmp/app', '/tmp/other')).toBe(true)
  })

  it('stops nothing when no project watch failed', () => {
    expect(shouldStopSessionsOnWatchFault(null, '/tmp/app')).toBe(false)
    expect(shouldStopSessionsOnWatchFault(null, null)).toBe(false)
  })
})
