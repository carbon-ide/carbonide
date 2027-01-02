import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readSettings } from '../../src/main/persist'
import { declinedSkills } from '../../src/main/skills'
import { cleanEnvironment, EDITORS, placesOf } from './editors.mjs'

let temp
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'carbonide-editors-'))
})
afterEach(() => rmSync(temp, { recursive: true, force: true }))

it('gives Carbonide a profile that it can read, without its question about the skills', () => {
  EDITORS.carbonide.seed(temp, { project: '/projects/one', known: ['/projects/one', '/projects/two'] })
  expect(readSettings(temp)).toMatchObject({ lastProjectPath: '/projects/one', recentProjects: ['/projects/one'] })
  expect(declinedSkills(temp, '/projects/one')).toBe(1)
  expect(declinedSkills(temp, '/projects/two')).toBe(1)
})

it('starts every other editor with its own profile and the project', () => {
  const user = join('/profile', 'user')
  for (const [id, data] of Object.entries({ zed: '/profile', cursor: user, vscode: user })) {
    const args = EDITORS[id].args('/profile', '/project')
    expect(args).toContain('/project')
    expect(args[args.indexOf('--user-data-dir') + 1]).toBe(data)
  }
})

it('keeps the settings of Zed from an earlier start', () => {
  EDITORS.zed.seed(temp)
  const path = join(temp, 'config/settings.json')
  const first = readFileSync(path, 'utf8')
  EDITORS.zed.seed(temp)
  expect(readFileSync(path, 'utf8')).toBe(first)
})

it('takes the release build of Carbonide before an installed one', () => {
  mkdirSync(join(temp, 'mac-arm64'))
  const options = { home: '/home', release: temp }
  const installed = (app) => [join('/Applications', app), join('/home', 'Applications', app)]
  expect(placesOf('carbonide', options)).toEqual([join(temp, 'mac-arm64/Carbonide.app'), ...installed('Carbonide.app')])
  expect(placesOf('zed', options)).toEqual(installed('Zed.app'))
  expect(placesOf('carbonide', { ...options, named: '/mine.app' })).toEqual(['/mine.app'])
})

it('leaves out what a terminal inside of an editor sets', () => {
  const env = { PATH: '/bin', VSCODE_IPC_HOOK: 'x', ELECTRON_RUN_AS_NODE: '1', npm_config_x: 'y' }
  expect(cleanEnvironment(env)).toEqual({ PATH: '/bin' })
})
