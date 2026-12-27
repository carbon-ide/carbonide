import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadCompiledProject } from '../compilers'
import { groupMembers } from '../graph/sourceHash'
import { fileInputHash, type BriefDrafts } from './format'
import { createBriefIndex, type BriefIndex } from './index'
import { GREET, GREET_DRAFTS, briefFile, commitAll, git, makeProject, put, writeBriefs } from './testkit'

const SKILLS = resolve('.carbon/skills')
const SCRIPT = '.carbon/skills/update/scripts/briefs.mjs'
const GREET_PATH = 'lib/greet.ts'
const POST = 'app/blog/[slug]/page.tsx'
const CHANGED = GREET.replace('"hi"', '"hello"')

type Files = Record<string, BriefDrafts>
type Groups = Record<string, { members: string[]; brief: { line: string } | { confirm: true } }>
type Ran = { code: number | null; out: string; err: string }

const indexes: BriefIndex[] = []
const tempFolders: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const folder of tempFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true })
  }
  for (const index of indexes.splice(0)) {
    index.close()
  }
})

function makeAgentProject(files: Record<string, string> = {}): string {
  const root = realpathSync(makeProject(files))
  mkdirSync(dirname(join(root, SCRIPT)), { recursive: true })
  copyFileSync(resolve(SCRIPT), join(root, SCRIPT))
  return root
}

function run(root: string, args: string[], options: { cwd?: string; preload?: string } = {}): Ran {
  const preload = options.preload
    ? ['--import', `data:text/javascript,${encodeURIComponent(options.preload)}`]
    : []
  const ran = spawnSync(process.execPath, [...preload, join(root, SCRIPT), ...args], {
    cwd: options.cwd ?? root,
    encoding: 'utf8'
  })
  return { code: ran.status, out: ran.stdout, err: ran.stderr }
}

function draftFile(text: string): string {
  const folder = mkdtempSync(join(tmpdir(), 'carbonide-draft-'))
  tempFolders.push(folder)
  const path = join(folder, 'draft.json')
  writeFileSync(path, text)
  return path
}

function write(root: string, draft: unknown, options: { cwd?: string; preload?: string } = {}): Ran {
  return run(root, ['write', draftFile(typeof draft === 'string' ? draft : JSON.stringify(draft))], options)
}

/** Every saved brief file and its bytes. */
function saved(root: string, folder = '.carbon/briefs'): Record<string, string> {
  if (!existsSync(join(root, folder))) {
    return {}
  }
  const files = readdirSync(join(root, folder), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  return Object.fromEntries(
    files
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [path.slice(root.length + 1), readFileSync(path, 'utf8')])
  )
}

/** Saves the same draft the way the app does. */
async function saveInApp(root: string, files: Files, groups: Groups = {}): Promise<void> {
  const loaded = await loadCompiledProject(root)
  if (!loaded.ok) {
    throw new Error(loaded.error)
  }
  const index = createBriefIndex({
    root,
    hostId: 'host-a',
    graph: () => loaded,
    publish: () => {},
    onGitMoved: () => {},
    cleanupDelayMs: 60000
  })
  indexes.push(index)
  const requests = [
    ...Object.entries(files).map(([path, drafts]) => ({ target: { kind: 'file', path } as const, drafts })),
    ...Object.entries(groups).map(([id, { brief }]) => ({ target: { kind: 'group', id } as const, drafts: { brief } }))
  ]
  for (const request of requests) {
    expect(await index.save(request)).toMatchObject({ ok: true })
  }
}

function editByHand(root: string, from: string, to: string): void {
  const file = briefFile(GREET_PATH)
  put(root, file, readFileSync(join(root, file), 'utf8').replace(from, to))
}

/** Puts a git first in PATH that fails for commands that fit the pattern. */
function failGit(pattern: string): void {
  const path = process.env.PATH ?? ''
  const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
  tempFolders.push(tools)
  const script = `#!/bin/sh\ncase "$*" in ${pattern}) exit 128;; esac\nPATH='${path}' exec git "$@"\n`
  writeFileSync(join(tools, 'git'), script, { mode: 0o755 })
  vi.stubEnv('PATH', `${tools}${delimiter}${path}`)
}

describe('the built script', () => {
  it('is up to date with its source', async () => {
    const builder = (await import('../../../scripts/build-skills.mjs' as string)) as {
      bundleBriefsScript: () => Promise<string>
    }
    const committed = readFileSync(resolve(SCRIPT), 'utf8').replaceAll('\r\n', '\n')
    expect(committed, 'Run `npm run build:skills` and commit the result.').toBe(await builder.bundleBriefsScript())
  }, 30000)

  it('comes with exactly the two skills, named like their folders', () => {
    expect(readdirSync(SKILLS).sort()).toEqual(['initialize', 'update'])
    for (const name of ['initialize', 'update']) {
      expect(readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8')).toMatch(new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`))
    }
  })
})

describe('app and script', () => {
  it('write the same bytes for new, changed, confirmed, unchanged and kept briefs', async () => {
    const files = { [POST]: 'export default function Post() { return null }\n' }
    const [app, script] = [makeAgentProject(files), makeAgentProject(files)]
    const loaded = await loadCompiledProject(app)
    const members = (loaded.ok && groupMembers(loaded.graph).get('feat:pages:blog')) || []
    expect(members).toContain(POST)

    const both = async (drafts: Files, groups: Groups = {}): Promise<Ran> => {
      await saveInApp(app, drafts, groups)
      const ran = write(script, { files: drafts, groups })
      expect(ran).toMatchObject({ code: 0, err: '' })
      expect(saved(script)).toEqual(saved(app))
      return ran
    }

    await both(
      { [GREET_PATH]: GREET_DRAFTS, [POST]: { brief: { line: '  One "post" – é 🙂 ' }, symbols: { Post: { line: 'Shows it' } } } },
      { 'feat:pages:blog': { members, brief: { line: 'The blog' } } }
    )
    const first = saved(script)
    expect(Object.keys(first)).toHaveLength(3)

    expect((await both({ [GREET_PATH]: GREET_DRAFTS })).out).toContain('Already up to date')
    expect(saved(script)).toEqual(first)

    for (const root of [app, script]) {
      put(root, GREET_PATH, CHANGED)
      editByHand(root, 'Says bye', 'Waves goodbye')
    }
    await both(
      { [GREET_PATH]: { brief: { confirm: true }, symbols: { greet: { line: 'Says hello' } } } },
      { 'feat:pages:blog': { members, brief: { confirm: true } } }
    )
    const second = saved(script)[briefFile(GREET_PATH)]
    expect(second).toContain('Greeting helpers')
    expect(second).toContain('Says hello')
    expect(second).not.toBe(first[briefFile(GREET_PATH)])

    const kept = await both({ [GREET_PATH]: { symbols: { bye: { line: 'Says bye' } } } })
    expect(kept.out).toContain('Kept lib/greet.ts bye: a person edited this line')
    expect(saved(script)[briefFile(GREET_PATH)]).toBe(second)

    await both({ [GREET_PATH]: { symbols: { bye: { confirm: true } } } })
    expect(run(script, ['status', GREET_PATH]).out).toContain('bye: edited by a person, current - Waves goodbye')
  })

  it('give the same hash for Windows line endings', () => {
    const [plain, windows] = [makeAgentProject(), makeAgentProject({ [GREET_PATH]: GREET.replaceAll('\n', '\r\n') })]
    for (const root of [plain, windows]) {
      expect(write(root, { files: { [GREET_PATH]: GREET_DRAFTS } }).code).toBe(0)
    }
    expect(saved(windows)).toEqual(saved(plain))
  })
})

describe('status', () => {
  it('lists current, out of date and edited briefs, and files without any', () => {
    const root = makeAgentProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    expect(run(root, ['status', GREET_PATH, './app/page.tsx'])).toEqual({
      code: 0,
      out: [
        `lib/greet.ts: version ${fileInputHash(readFileSync(join(root, GREET_PATH)))}`,
        'lib/greet.ts: current - Greeting helpers',
        'lib/greet.ts bye: current - Says bye',
        'lib/greet.ts greet: current - Says hi',
        `app/page.tsx: version ${fileInputHash(readFileSync(join(root, 'app/page.tsx')))}`,
        'app/page.tsx: no saved briefs',
        ''
      ].join('\n'),
      err: ''
    })
    put(root, GREET_PATH, CHANGED)
    editByHand(root, 'Says bye', 'Waves')
    const { out } = run(root, ['status', join(root, GREET_PATH)])
    expect(out).toContain('greet: out of date - Says hi')
    expect(out).toContain('bye: edited by a person, out of date - Waves')
  })

  it('reports a missing file and explains how to use it', () => {
    const root = makeAgentProject()
    expect(run(root, ['status', 'lib/no.ts'])).toMatchObject({ code: 1, err: `lib/no.ts does not exist in ${root}.\n` })
    expect(run(root, []).err).toContain('write <draft.json>')
  })
})

describe('the draft file', () => {
  it('is deleted once its briefs are saved, and kept when the draft is refused', () => {
    const root = makeAgentProject()
    const good = draftFile(JSON.stringify({ files: { [GREET_PATH]: GREET_DRAFTS } }))
    expect(run(root, ['write', good])).toMatchObject({ code: 0, err: '' })
    expect(existsSync(good)).toBe(false)

    const refused = draftFile(JSON.stringify({ files: { 'lib/missing.ts': GREET_DRAFTS } }))
    expect(run(root, ['write', refused]).code).toBe(1)
    expect(existsSync(refused)).toBe(true)
  })

  it('is kept when only some of its briefs could be saved', () => {
    const root = makeAgentProject({ [POST]: 'export default function Post() { return null }\n' })
    const draft = draftFile(
      JSON.stringify({ files: { [GREET_PATH]: GREET_DRAFTS, [POST]: { brief: { line: 'Shows a post' } } } })
    )
    // Puts a folder where the second brief file goes, right after the first one is in place.
    const preload = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const { renameSync } = fs
      fs.renameSync = (from, to) => {
        renameSync(from, to)
        fs.mkdirSync(${JSON.stringify(join(root, briefFile(POST)))}, { recursive: true })
      }
      syncBuiltinESMExports()
    `
    const ran = run(root, ['write', draft], { preload })
    expect(ran.code).toBe(1)
    expect(ran.out).toContain(`Saved ${briefFile(GREET_PATH)}`)
    expect(existsSync(draft)).toBe(true)
  })
})

describe('refused drafts', () => {
  it('change nothing and explain each entry in one line', () => {
    const root = makeAgentProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const before = saved(root)
    const ran = write(root, {
      files: {
        [GREET_PATH]: {
          brief: { line: 'A good line' },
          symbols: {
            greet: { line: 'x'.repeat(61) },
            bye: { line: 'Says bye', text: 'A longer story' },
            wave: { line: 'Not in the file' }
          }
        },
        'app/page.tsx': { brief: { confirm: true } },
        'lib/no.ts': { brief: { line: 'Nothing' } },
        'package.json': { brief: { line: 'Settings' }, note: 'x' }
      },
      groups: { blog: { members: ['app/page.tsx'], brief: { line: 'x' } }, 'cap:pages': { brief: { line: 'Pages' } } }
    })
    expect(ran).toMatchObject({ code: 1, out: '' })
    const lines = ran.err.trim().split('\n')
    expect(lines).toHaveLength(9)
    expect(lines[0]).toBe('Nothing was saved. Fix these entries:')
    for (const name of ['greet', 'bye', 'wave', 'app/page.tsx']) {
      expect(lines.filter((line) => line.includes(`The draft for ${name} `))).toHaveLength(1)
    }
    expect(ran.err).toContain('lib/no.ts does not exist')
    expect(ran.err).toContain('package.json: has fields that drafts do not use: note.')
    expect(ran.err).toContain('blog: is not a capability or feature')
    expect(ran.err).toContain("cap:pages: needs the members from Carbonide's request.")
    expect(saved(root)).toEqual(before)
  })

  it.each([
    ['an over-long line', { greet: { line: 'x'.repeat(61) } }, 'greet is longer than 60 characters'],
    ['a text field', { greet: { line: 'Hi', text: 'More' } }, 'greet has fields that briefs do not use: text'],
    ['another unknown field', { greet: { line: 'Hi', inputHash: 'a' } }, 'briefs do not use: inputHash'],
    ['an unknown name', { gret: { line: 'Hi' } }, 'gret does not name a top-level function'],
    ['a confirmed brief that is not there', { greet: { confirm: true } }, 'confirms a brief that does not exist']
  ])('refuses %s', (_name, symbols, message) => {
    const root = makeAgentProject()
    const ran = write(root, { files: { [GREET_PATH]: { brief: { line: 'Greets' }, symbols } } })
    expect(ran.code).toBe(1)
    expect(ran.err).toContain(message)
    expect(ran.err.trim().split('\n')).toHaveLength(2)
    expect(saved(root)).toEqual({})
  })

  it.each([
    ['invalid JSON', '{"files": ', 'not valid JSON'],
    ['a list', '[]', 'must be an object'],
    ['unknown fields', '{"version": 1}', 'not version'],
    ['no entries', '{}', 'names no files or groups'],
    ['an entry without briefs', `{"files": {"${GREET_PATH}": {"symbols": {}}}}`, 'has no briefs'],
    ['a path that leads out', '{"files": {"../x.ts": {"brief": {"line": "x"}}}}', 'not a path inside the project'],
    ['a path that leads out later', '{"files": {"lib/../../x.ts": {"brief": {"line": "x"}}}}', 'not a path inside'],
    ['a file with secrets', '{"files": {".env.local": {"brief": {"line": "x"}}}}', 'not a source file']
  ])('refuses %s', (_name, draft, message) => {
    const root = makeAgentProject({ '.env.local': 'KEY=1\n' })
    const ran = write(root, draft)
    expect(ran.code).toBe(1)
    expect(ran.err).toContain(message)
    expect(saved(root)).toEqual({})
  })

  it('refuses links in the source and in the briefs', () => {
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    writeFileSync(join(outside, 'secret.ts'), 'export function secret() {}\n')
    const root = makeAgentProject()
    symlinkSync(join(outside, 'secret.ts'), join(root, 'lib/link.ts'))
    symlinkSync(outside, join(root, 'linked'))
    for (const path of ['lib/link.ts', 'linked/secret.ts']) {
      const ran = write(root, { files: { [path]: { brief: { line: 'x' } } } })
      expect(ran.code).toBe(1)
      expect(ran.err).toContain('is a symlink')
    }
    symlinkSync(outside, join(root, '.carbon/briefs'))
    expect(write(root, { files: { [GREET_PATH]: GREET_DRAFTS } }).err).toContain('.carbon/briefs is a symlink')
    expect(readdirSync(outside)).toEqual(['secret.ts'])
  })

  it('leaves a brief file with conflict markers alone, and every other file of the draft', () => {
    const root = makeAgentProject()
    const conflict = '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> other\n'
    put(root, briefFile(GREET_PATH), conflict)
    const ran = write(root, { files: { 'app/page.tsx': { brief: { line: 'Home' } }, [GREET_PATH]: GREET_DRAFTS } })
    expect(ran.code).toBe(1)
    expect(ran.err).toContain('has conflict markers')
    expect(saved(root)).toEqual({ [briefFile(GREET_PATH)]: conflict })
  })

  it('does not stamp a file that changed after the version in the draft', () => {
    const root = makeAgentProject()
    const draft = (): unknown => {
      const version = /^lib\/greet\.ts: version (\S+)$/m.exec(run(root, ['status', GREET_PATH]).out)?.[1]
      expect(version).toBeDefined()
      return { files: { [GREET_PATH]: { version, ...GREET_DRAFTS } } }
    }
    const early = draft()
    put(root, GREET_PATH, CHANGED)
    const ran = write(root, early)
    expect(ran).toMatchObject({ code: 1, out: '' })
    expect(ran.err).toContain('lib/greet.ts: is not at the version in the draft.')
    expect(saved(root)).toEqual({})
    expect(write(root, draft())).toMatchObject({ code: 0, err: '' })
    expect(run(root, ['status', GREET_PATH]).out).toContain('greet: current - Says hi')
  })

  it('does not stamp a file that changes during the write', () => {
    const root = makeAgentProject()
    const preload = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const read = fs.readFileSync
      let changed = false
      fs.readFileSync = (path, ...rest) => {
        const bytes = read(path, ...rest)
        if (!changed && String(path).endsWith('greet.ts')) {
          changed = true
          fs.appendFileSync(path, '// later\\n')
        }
        return bytes
      }
      syncBuiltinESMExports()
    `
    const draft = { files: { 'app/page.tsx': { brief: { line: 'Home' } }, [GREET_PATH]: GREET_DRAFTS } }
    const ran = write(root, draft, { preload })
    expect(ran).toMatchObject({ code: 1, out: '' })
    expect(ran.err).toContain('lib/greet.ts changed while its briefs were checked.')
    expect(saved(root)).toEqual({})
    expect(write(root, draft).code).toBe(0)
  })
})

describe('git operations', () => {
  const draft = { files: { [GREET_PATH]: GREET_DRAFTS } }

  it.each([
    ['merge', ['merge', 'other']],
    ['rebase', ['rebase', 'other']],
    ['cherry-pick', ['cherry-pick', 'other']],
    ['squash merge', ['merge', '--squash', 'other']]
  ])('refuses to write until a %s is finished', (_name, command) => {
    const root = makeAgentProject()
    writeBriefs(root, GREET_PATH, { brief: { line: 'Greeting helpers' } })
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'other')
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hey"'))
    commitAll(root)
    expect(() => git(root, ...command)).toThrow()

    put(root, GREET_PATH, GREET.replace('"hi"', '"both"'))
    const before = saved(root)
    const expectRefused = (): void => {
      const ran = write(root, draft)
      expect(ran).toMatchObject({ code: 1, out: '' })
      expect(ran.err).toBe('Nothing was saved. A git operation, such as a merge or rebase, is not finished.\n')
      expect(saved(root)).toEqual(before)
    }
    expectRefused()

    git(root, 'add', GREET_PATH)
    if (command.includes('--squash')) {
      git(root, 'commit', '-q', '-m', 'Squash')
    } else {
      // No conflicts are left in the index now, but the operation is still not finished.
      expectRefused()
      git(root, command[0] ?? '', '--continue')
    }
    expect(write(root, draft)).toMatchObject({ code: 0, err: '' })
  })

  it.skipIf(process.platform === 'win32').each([
    ['only the check for conflicts fails', '*ls-files*', false],
    ['only the cherry-pick check fails', '*CHERRY_PICK_HEAD*', false],
    ['the check for conflicts fails during a merge', '*ls-files*', true]
  ])('says why it refuses to write when %s', (_name, pattern, merging) => {
    const root = makeAgentProject()
    commitAll(root)
    // Only this folder makes the script ask git for the cherry-pick ref.
    mkdirSync(join(root, '.git/reftable'))
    if (merging) {
      put(root, '.git/MERGE_HEAD', '')
    }
    failGit(pattern)
    const reason = merging
      ? 'A git operation, such as a merge or rebase, is not finished.'
      : 'Git could not check the project for conflicts.'
    expect(write(root, draft)).toEqual({ code: 1, out: '', err: `Nothing was saved. ${reason}\n` })
    expect(saved(root)).toEqual({})
  })
})

describe('where the script runs', () => {
  const draft = { files: { [GREET_PATH]: GREET_DRAFTS } }

  it('finds the project from the root, a subfolder and outside it', () => {
    const expected = makeAgentProject()
    write(expected, draft)
    for (const folder of ['lib', '..']) {
      const root = makeAgentProject()
      expect(write(root, draft, { cwd: join(root, folder) }).code).toBe(0)
      expect(saved(root)).toEqual(saved(expected))
    }
  })

  it('uses its own project when the repository above has briefs too', () => {
    const repository = makeAgentProject()
    const web = join(repository, 'apps/web')
    put(web, GREET_PATH, GREET)
    mkdirSync(dirname(join(web, SCRIPT)), { recursive: true })
    copyFileSync(resolve(SCRIPT), join(web, SCRIPT))
    commitAll(repository)
    expect(write(web, draft, { cwd: repository }).code).toBe(0)
    expect(Object.keys(saved(web))).toEqual([briefFile(GREET_PATH)])
    expect(saved(repository)).toEqual({})
  })

  it('writes to the worktree it runs in, also when started from the main checkout', () => {
    const root = makeAgentProject()
    commitAll(root)
    const tree = join(root, 'trees/one')
    git(root, 'worktree', 'add', '-q', tree)
    expect(write(tree, draft).code).toBe(0)
    expect(Object.keys(saved(tree))).toEqual([briefFile(GREET_PATH)])
    rmSync(join(tree, '.carbon/briefs'), { recursive: true })
    expect(write(root, draft, { cwd: join(tree, 'lib') }).code).toBe(0)
    expect(Object.keys(saved(tree))).toEqual([briefFile(GREET_PATH)])

    rmSync(join(tree, '.carbon'), { recursive: true })
    expect(write(root, draft, { cwd: tree }).err).toContain('No .carbon folder was found')
    expect(saved(root)).toEqual({})
  })
})
