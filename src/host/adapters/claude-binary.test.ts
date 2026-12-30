import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findClaudeOnPath, resolveSdkBinary } from './claude-binary'

describe('findClaudeOnPath', () => {
  it.skipIf(process.platform === 'win32')('finds the first executable and skips everything else', () => {
    const plain = mkdtempSync(join(tmpdir(), 'carbonide-claude-plain-'))
    writeFileSync(join(plain, 'claude'), '')
    chmodSync(join(plain, 'claude'), 0o644)
    const directory = mkdtempSync(join(tmpdir(), 'carbonide-claude-directory-'))
    mkdirSync(join(directory, 'claude'))
    const installed = mkdtempSync(join(tmpdir(), 'carbonide-claude-installed-'))
    writeFileSync(join(installed, 'claude'), '', { mode: 0o755 })

    const PATH = ['', '.', plain, directory, installed].join(delimiter)
    expect(findClaudeOnPath({ PATH })).toBe(join(installed, 'claude'))
    expect(findClaudeOnPath({ PATH: plain })).toBeNull()
    expect(findClaudeOnPath({})).toBeNull()
  })

  it('does not return a Windows npm shim, which the SDK cannot spawn', () => {
    const directory = mkdtempSync(join(tmpdir(), 'carbonide-claude-shim-'))
    writeFileSync(join(directory, 'claude.cmd'), '')
    expect(findClaudeOnPath({ PATH: directory }, 'win32')).toBeNull()
    writeFileSync(join(directory, 'claude.exe'), '')
    expect(findClaudeOnPath({ PATH: directory }, 'win32')).toBe(join(directory, 'claude.exe'))
  })
})

describe('resolveSdkBinary', () => {
  it('returns null for a platform whose package is not installed', () => {
    expect(resolveSdkBinary('linux', 'no-such-arch')).toBeNull()
  })
})
