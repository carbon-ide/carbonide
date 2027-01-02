import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileTree, openByDefault } from '../../src/renderer/src/shell/fileTree'
import { countFiles, MARKS, writeOtherProject, writeProject } from './projects.mjs'

const git = (project, ...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' })
const filesOf = (project) => git(project, 'ls-files').trim().split('\n')

describe('the projects that every editor opens', () => {
  const temp = mkdtempSync(join(tmpdir(), 'carbonide-compare-'))
  let small
  let medium
  beforeAll(() => {
    small = writeProject(temp, 'small')
    medium = writeProject(temp, 'medium')
  }, 120_000)
  afterAll(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }))

  it('are committed, so no editor has changes to show', () => {
    for (const project of [small, medium]) {
      expect(git(project, 'status', '--porcelain')).toBe('')
      expect(countFiles(project)).toBe(filesOf(project).length)
    }
    // The two files with the texts come on top.
    expect(countFiles(medium)).toBe(2002)
  })

  it('have each text once, and the end far below the start', () => {
    const all = filesOf(small).map((file) => readFileSync(join(small, file), 'utf8')).join('\n')
    for (const mark of [MARKS.start, MARKS.end, MARKS.definition]) {
      expect(all.split(mark)).toHaveLength(2)
    }
    const lines = readFileSync(join(small, MARKS.file), 'utf8').split('\n')
    expect(lines.findIndex((line) => line.includes(MARKS.end)) - lines.findIndex((line) => line.includes(MARKS.start))).toBeGreaterThan(300)
    expect(lines.at(-1)).toContain(MARKS.call)
  })

  it('have the text of the definition where a list of references shows it too', () => {
    const lines = readFileSync(join(small, 'lib/speed/target.ts'), 'utf8').split('\n')
    const below = lines.findIndex((line) => line.includes(MARKS.definition)) - lines.findIndex((line) => line.includes(MARKS.call))
    // Above the function, it would be shown next to the mouse. Zed shows two lines around each reference.
    expect(below).toBeGreaterThan(0)
    expect(below).toBeLessThanOrEqual(2)
  })

  it('show the file without scrolling, also in Carbonide, which opens small folders', () => {
    for (const project of [small, medium]) {
      const nodes = fileTree(filesOf(project), new Map())
      const open = new Set(openByDefault(nodes))
      const rows = (list) => list.flatMap((node) => [node.path, ...(open.has(node.path) ? rows(node.children) : [])])
      expect(rows(nodes).indexOf(MARKS.file)).toBeGreaterThan(-1)
      // A row is 28 pixels high, so this needs 560 pixels.
      expect(rows(nodes).indexOf(MARKS.file)).toBeLessThan(20)
    }
  })

  it('have nothing in common with the project that is open before', () => {
    const other = writeOtherProject(temp)
    const all = filesOf(other).flatMap((file) => [file, readFileSync(join(other, file), 'utf8')]).join('\n')
    Object.values(MARKS).forEach((mark) => expect(all).not.toContain(mark))
  })
})
