import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    realpathSync: ((path: Parameters<typeof actual.realpathSync>[0], options?: Parameters<typeof actual.realpathSync>[1]) => {
      if (String(path).startsWith('/proc/self/fd/') || String(path).startsWith('/dev/fd/')) {
        throw Object.assign(new Error('descriptor path unavailable'), { code: 'ENOENT' })
      }
      return actual.realpathSync(path, options as never)
    }) as typeof actual.realpathSync
  }
})

const { loadProjectInstructions } = await import('./instructions')

describe('loadProjectInstructions without a descriptor path', () => {
  it('loads a contained instruction file and rejects one that resolves outside', () => {
    expect(() => realpathSync('/proc/self/fd/1')).toThrow(/descriptor path unavailable/)
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-fallback-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-instructions-fallback-outside-'))
    writeFileSync(join(cwd, 'CLAUDE.md'), 'Keep this.')
    writeFileSync(join(outside, 'secret.md'), 'Do not load this.')
    symlinkSync(join(outside, 'secret.md'), join(cwd, 'AGENTS.md'))
    mkdirSync(join(cwd, '.claude/rules'), { recursive: true })
    writeFileSync(join(cwd, '.claude/rules/briefs.md'), 'Write briefs after edits.')

    expect(loadProjectInstructions(cwd)).toEqual([
      { path: 'CLAUDE.md', text: 'Keep this.' },
      { path: '.claude/rules/briefs.md', text: 'Write briefs after edits.' }
    ])
  })

  it('does not load instruction text from a path replaced during the read', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-fallback-race-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-instructions-fallback-race-outside-'))
    const agents = join(cwd, 'AGENTS.md')
    const secret = join(outside, 'secret.md')
    writeFileSync(secret, 'Do not load this.')
    writeFileSync(agents, 'Stay inside.')

    const child = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs')
const agents = process.argv[1]
const secret = process.argv[2]
const end = Date.now() + 1200
while (Date.now() < end) {
  try { fs.unlinkSync(agents) } catch {}
  try { fs.writeFileSync(agents, 'Stay inside.') } catch {}
  try { fs.unlinkSync(agents) } catch {}
  try { fs.symlinkSync(secret, agents) } catch {}
}`,
        agents,
        secret
      ],
      { stdio: 'ignore' }
    )

    const loadedTexts = new Set<string>()
    const deadline = Date.now() + 700
    try {
      while (Date.now() < deadline) {
        for (const file of loadProjectInstructions(cwd)) {
          loadedTexts.add(file.text)
        }
      }
    } finally {
      child.kill()
      await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }

    expect(loadedTexts.has('Do not load this.')).toBe(false)
  })
})
