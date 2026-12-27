import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { extraInstructions } from './claude-input'
import { isSkillPointer, loadProjectInstructions } from './instructions'

describe('loadProjectInstructions', () => {
  it('loads root instruction files and rule files from the run worktree', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-'))
    mkdirSync(join(cwd, '.claude/rules'), { recursive: true })
    mkdirSync(join(cwd, '.cursor/rules'), { recursive: true })
    writeFileSync(join(cwd, 'AGENTS.md'), 'Use the brief skills.')
    writeFileSync(join(cwd, 'CLAUDE.md'), 'Keep replies short.')
    writeFileSync(join(cwd, '.claude/rules/briefs.md'), 'Write briefs after edits.')
    writeFileSync(join(cwd, '.cursor/rules/style.mdc'), 'Prefer small diffs.')
    writeFileSync(join(cwd, 'README.md'), 'Not an instruction file.')

    expect(loadProjectInstructions(cwd)).toEqual([
      { path: 'AGENTS.md', text: 'Use the brief skills.' },
      { path: 'CLAUDE.md', text: 'Keep replies short.' },
      { path: '.claude/rules/briefs.md', text: 'Write briefs after edits.' },
      { path: '.cursor/rules/style.mdc', text: 'Prefer small diffs.' }
    ])
  })

  it('loads the other places Claude reads, and leaves them to Claude in a trusted project', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-claude-'))
    mkdirSync(join(cwd, '.claude/rules/web/forms'), { recursive: true })
    writeFileSync(join(cwd, '.claude/CLAUDE.md'), 'Use tabs.')
    writeFileSync(join(cwd, 'CLAUDE.local.md'), 'Use port 4000.')
    writeFileSync(join(cwd, '.claude/rules/web/forms/inputs.md'), 'Label every input.')
    writeFileSync(join(cwd, '.claude/rules/zero.md'), 'Keep it small.')
    symlinkSync(join(cwd, '.claude/rules'), join(cwd, '.claude/rules/web/loop'))

    const files = loadProjectInstructions(cwd)
    expect(files).toEqual([
      { path: '.claude/CLAUDE.md', text: 'Use tabs.' },
      { path: 'CLAUDE.local.md', text: 'Use port 4000.' },
      { path: '.claude/rules/zero.md', text: 'Keep it small.' },
      { path: '.claude/rules/web/forms/inputs.md', text: 'Label every input.' }
    ])
    expect(extraInstructions(files, false)).toContain('Use port 4000.')
    expect(extraInstructions(files, true)).toBeUndefined()
  })

  it('points to the initialize and update skills without loading their full text', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-skills-'))
    for (const name of ['initialize', 'update', 'other']) {
      mkdirSync(join(cwd, '.carbon/skills', name), { recursive: true })
      writeFileSync(
        join(cwd, '.carbon/skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: How to ${name} briefs.\n---\n\n# Long body\n`
      )
    }

    const files = loadProjectInstructions(cwd)
    expect(files.map((file) => file.path)).toEqual([
      '.carbon/skills/initialize/SKILL.md',
      '.carbon/skills/update/SKILL.md'
    ])
    expect(files[1]?.text).toBe(
      'Skill "update": How to update briefs.\nRead .carbon/skills/update/SKILL.md before you use this skill.'
    )
    expect(extraInstructions(files, true)).toContain('Skill "initialize"')
  })

  it('finds both skills that ship in this repository', () => {
    const files = loadProjectInstructions(resolve(__dirname, '../../..'))
    expect(files.filter(isSkillPointer)).toHaveLength(2)
  })

  it('returns an empty list when the worktree has no instruction files', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-empty-'))
    expect(loadProjectInstructions(cwd)).toEqual([])
  })

  it('ignores instruction files and rule directories that resolve outside the worktree', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-link-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-instructions-outside-'))
    writeFileSync(join(outside, 'secret.md'), 'Do not load this.')
    mkdirSync(join(outside, 'rules'))
    writeFileSync(join(outside, 'rules', 'escape.md'), 'Stay outside.')
    symlinkSync(join(outside, 'secret.md'), join(cwd, 'AGENTS.md'))
    mkdirSync(join(cwd, '.claude'))
    symlinkSync(join(outside, 'rules'), join(cwd, '.claude/rules'))
    writeFileSync(join(cwd, 'CLAUDE.md'), 'Keep this.')

    expect(loadProjectInstructions(cwd)).toEqual([{ path: 'CLAUDE.md', text: 'Keep this.' }])
  })

  it('does not load instruction text from a path replaced during the read', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-race-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-instructions-race-outside-'))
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

  it('skips a FIFO at an instruction path without waiting for a writer', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-fifo-'))
    execFileSync('mkfifo', [join(cwd, 'AGENTS.md')])
    writeFileSync(join(cwd, 'CLAUDE.md'), 'Keep this.')

    const started = Date.now()
    expect(loadProjectInstructions(cwd)).toEqual([{ path: 'CLAUDE.md', text: 'Keep this.' }])
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('loads an in-worktree instruction target whose name starts with two dots', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-dots-'))
    writeFileSync(join(cwd, '..instructions.md'), 'Stay inside.')
    symlinkSync(join(cwd, '..instructions.md'), join(cwd, 'AGENTS.md'))

    expect(loadProjectInstructions(cwd)).toEqual([{ path: 'AGENTS.md', text: 'Stay inside.' }])
  })

  it('stops reading rule files once the instruction budget is full', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-budget-'))
    writeFileSync(join(cwd, 'AGENTS.md'), 'Root first.')
    mkdirSync(join(cwd, '.claude/rules'), { recursive: true })
    for (let index = 0; index < 40; index += 1) {
      const name = `rule-${String(index).padStart(2, '0')}.md`
      writeFileSync(join(cwd, '.claude/rules', name), `Rule ${index}`)
    }

    const loaded = loadProjectInstructions(cwd)
    expect(loaded).toHaveLength(32)
    expect(loaded[0]).toEqual({ path: 'AGENTS.md', text: 'Root first.' })
    expect(loaded[1]?.path).toBe('.claude/rules/rule-00.md')
    expect(loaded.at(-1)?.path).toBe('.claude/rules/rule-30.md')
  })
})
