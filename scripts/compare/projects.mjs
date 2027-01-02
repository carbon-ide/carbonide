// The projects that every editor opens, and the texts that show on the screen how far an editor is.
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUGE_PROJECT_FILES, writeHugeProject } from '../huge-project.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')

/** `limitMs` is how long a step may take before it counts as not reached. */
export const SIZES = {
  small: { name: 'opentest-small', limitMs: 60_000, write: (target) => cpSync(join(root, 'fixtures/mini-next'), target, { recursive: true }) },
  medium: { name: 'opentest-medium', limitMs: 120_000, write: (target) => writeHugeProject(target, 2000) },
  large: { name: 'opentest-large', limitMs: 300_000, write: (target) => writeHugeProject(target, HUGE_PROJECT_FILES) }
}

/** Every editor opens this one before the measurements, and has it open when it is measured while running. */
export const OTHER_PROJECT = 'opentest-other'

/** No other file or name of an editor has one of these. They are only in comments, so no list of functions shows them. */
export const MARKS = {
  /** In the top folder, because every editor shows that without a click. */
  file: 'speedcheck.ts',
  start: 'firstmarker',
  end: 'lastmarker',
  call: 'farawayTarget',
  definition: 'definitionreached'
}
const DEFINITION_FILE = 'lib/speed/target.ts'
/** More than any screen shows, so the end is seen only after scrolling. */
const LINES = 400

function markFiles({ file, start, end, call, definition }) {
  return [
    [
      file,
      [
        `// ${start}`,
        `import { ${call} } from '@/lib/speed/target'`,
        ...Array.from({ length: LINES }, (_, index) => `// Row ${index + 1}`),
        `export const answer = ${call}() // ${end}`
      ].join('\n')
    ],
    // The comment is not above the function, because an editor shows that one next to the mouse. It is right below the first
    // line, because one more F12 there lists the references in Zed, with only two lines around each.
    [DEFINITION_FILE, `export function ${call}() {\n  // ${definition}\n  return 42\n}\n`]
  ]
}

function addFiles(project, files) {
  for (const [file, text] of files) {
    mkdirSync(dirname(join(project, file)), { recursive: true })
    writeFileSync(join(project, file), text)
  }
}

/** Real projects are in git. Everything is committed, so no editor has changes to show. */
function commit(project) {
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.safecrlf=false', ...args], { cwd: project })
  git('init', '--quiet')
  git('add', '--all')
  git('-c', 'user.name=Speed test', '-c', 'user.email=speed-test@example.invalid', 'commit', '--quiet', '-m', 'The project of the speed test')
}

/** Writes one of the sizes into `folder`, and gives its path. */
export function writeProject(folder, size) {
  const { name, write } = SIZES[size]
  const project = join(folder, name)
  write(project)
  addFiles(project, markFiles(MARKS))
  commit(project)
  return project
}

/** It has none of the texts, so nothing of it is taken for the project that is measured. */
export function writeOtherProject(folder) {
  const project = join(folder, OTHER_PROJECT)
  SIZES.small.write(project)
  addFiles(project, markFiles({ file: 'warmup.ts', start: 'Start', end: 'End', call: 'otherCall', definition: 'Other' }))
  commit(project)
  return project
}

export function countFiles(project) {
  return readdirSync(project, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && relative(project, entry.parentPath).split(sep)[0] !== '.git').length
}
