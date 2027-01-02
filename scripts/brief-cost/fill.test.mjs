import { existsSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { commitAll, git, makeProject, put } from '../../src/host/briefs/testkit'
import * as app from './app'
import { copyProject, openProject } from './fill.mjs'

const SCRIPT = '.carbon/skills/update/scripts/briefs.mjs'
const SKILLS = ['.carbon/skills/initialize/SKILL.md', '.carbon/skills/update/SKILL.md']
const ownFile = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

const folders = []
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })))
const keep = (folder) => {
  folders.push(realpathSync(folder))
  return folders.at(-1)
}
const tempFolder = () => keep(mkdtempSync(join(tmpdir(), 'carbonide-fill-test-')))

it('runs the brief script of the app, also when the project has another one of the same version', async () => {
  const from = keep(makeProject({ [SCRIPT]: 'console.log("not from the app")\n', ...Object.fromEntries(SKILLS.map((path) => [path, ownFile(path)])) }))
  commitAll(from)
  const closed = tempFolder()
  const root = join(closed, 'copy')
  copyProject(from, root)
  expect(existsSync(join(root, '.carbon'))).toBe(false)
  const project = await openProject(app, { root, runsDir: join(closed, 'runs'), closed, adapters: [], home: tempFolder() })
  try {
    await project.addSkills()
    expect(readFileSync(join(root, SCRIPT), 'utf8')).toBe(ownFile(SCRIPT))
  } finally {
    await project.stop()
  }
}, 60_000)

it.skipIf(process.platform === 'win32')('copies a link as a link, and names a submodule that it cannot copy', () => {
  const from = keep(makeProject({ '.agents/skills/a.md': 'A\n' }))
  symlinkSync('.agents/skills', join(from, 'skills'))
  symlinkSync('../outside.txt', join(from, 'outside'))
  commitAll(from)
  const to = tempFolder()
  copyProject(from, to)
  expect(readlinkSync(join(to, 'skills'))).toBe('.agents/skills')
  expect(readlinkSync(join(to, 'outside'))).toBe('../outside.txt')

  put(from, 'vendor/lib/a.ts', 'export const a = 1\n')
  commitAll(join(from, 'vendor/lib'))
  git(from, 'add', '-A')
  git(from, 'commit', '-q', '-m', 'Add a repository in it')
  expect(() => copyProject(from, tempFolder())).toThrow('vendor/lib is a submodule')
})
