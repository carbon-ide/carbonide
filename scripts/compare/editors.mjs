// The editors that are compared: where they are, and how each one starts with a profile of its own.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RELEASE_FOLDER } from '../dist/config.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const DEFINITION = 'go to definition works'

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** None of these is a setting of the editor. Without them, questions would cover the project. */
const likeVsCode = (data, project) => [
  project,
  '--user-data-dir',
  join(data, 'user'),
  '--extensions-dir',
  join(data, 'extensions'),
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes'
]

/**
 * `args` is how the editor starts with a profile and a project. `seed` writes what the profile needs before that.
 * `isReady` says that a new profile asks nothing, so the tool opens it once without a person.
 */
export const EDITORS = {
  carbonide: {
    name: 'Carbonide',
    app: 'Carbonide.app',
    understood: 'the map is shown',
    isReady: true,
    hasMap: true,
    args: (data) => [`--user-data-dir=${data}`],
    seed(data, { project, known = [] }) {
      // Carbonide opens the last project when it starts. It takes no folder from the command line.
      writeJson(join(data, 'carbonide-state.json'), { lastProjectPath: project, recentProjects: [project] })
      // The answer "Not now" to the question about the skills, which would cover the map.
      for (const folder of [project, ...known]) {
        writeJson(join(data, 'skills', `${createHash('sha256').update(folder).digest('hex')}.json`), { declined: 1 })
      }
    }
  },
  zed: {
    name: 'Zed',
    app: 'Zed.app',
    understood: DEFINITION,
    args: (data, project) => ['--user-data-dir', data, project],
    seed(data) {
      // Zed has no option for this, as VS Code does. Without it, Zed starts no language server in a new project.
      const settings = join(data, 'config', 'settings.json')
      if (!existsSync(settings)) {
        writeJson(settings, { session: { trust_all_worktrees: true } })
      }
    }
  },
  cursor: { name: 'Cursor', app: 'Cursor.app', understood: DEFINITION, args: likeVsCode, seed: () => undefined },
  vscode: { name: 'VS Code', app: 'Visual Studio Code.app', understood: DEFINITION, args: likeVsCode, seed: () => undefined }
}

const plist = (app, key) => execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim()

/** The places where an app can be, the first one first. For Carbonide, that is what `npm run dist` made. */
export function placesOf(id, { named, home = homedir(), release = join(root, RELEASE_FOLDER) } = {}) {
  const { app } = EDITORS[id]
  const built = id === 'carbonide' && existsSync(release) ? readdirSync(release).filter((name) => name.startsWith('mac')).map((name) => join(release, name, app)) : []
  return named ? [named] : [...built, join('/Applications', app), join(home, 'Applications', app)]
}

/** Null when the editor is not installed. Nothing is installed here. */
export function findEditor(id, options) {
  const app = placesOf(id, options).find((path) => existsSync(join(path, 'Contents/Info.plist')))
  return app ? { ...EDITORS[id], id, app, program: join(app, 'Contents/MacOS', plist(app, 'CFBundleExecutable')), version: versionOf(app) } : null
}

export const versionOf = (app) => plist(app, 'CFBundleShortVersionString')

/** A terminal inside of an editor has values that would change how an editor starts. */
export function cleanEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(VSCODE|CURSOR|ZED|ELECTRON|CARBONIDE|NODE|npm)_/i.test(name)))
}
