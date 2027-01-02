import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SkillsResult } from '../../shared/skills'
import { loadProjectInstructions } from '../adapters/instructions'
import { createAgentRunHost } from '../agent-runs'
import { canCreateSymlink } from '../agent-runs.fixtures'
import { commitAll, git, interruptGit, makeProject, put } from '../briefs/testkit'
import { disk } from '../disk.fixtures'
import { OWNED_FILES, POINTER_BLOCK, RULE_FILE, SKILLS_VERSION, skillVersion } from './content'
import * as skills from './index'

vi.mock('node:fs', async (original) => (await import('../disk.fixtures')).watchDisk(await original<object>()))

const AGENTS = 'AGENTS.md'
const UPDATE = '.carbon/skills/update/SKILL.md'
const INITIALIZE = '.carbon/skills/initialize/SKILL.md'
const SCRIPT = '.carbon/skills/update/scripts/briefs.mjs'
const ALL = [SCRIPT, UPDATE, INITIALIZE, RULE_FILE, AGENTS]
/** The order in which Remove goes through them. */
const REMOVED = [AGENTS, RULE_FILE, INITIALIZE, SCRIPT, UPDATE]
const REMOVABLE = REMOVED.map((path) => expect.objectContaining({ path }))
/** Windows needs a permission for links. */
const LINKS = canCreateSymlink()
const folders: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  disk.before = null
  disk.resolve = null
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true })
  }
})

function project(files: Record<string, string> = {}): string {
  const root = realpathSync(makeProject(files))
  folders.push(root)
  return root
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), 'latin1')
}

/** Every file, link and folder outside git, with its bytes. */
function tree(root: string): Record<string, string> {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true })
  return Object.fromEntries(
    entries
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !path.startsWith(join(root, '.git/')))
      .sort()
      .map((path) => {
        const stat = lstatSync(path)
        const content = stat.isSymbolicLink() ? `-> ${readlinkSync(path)}` : stat.isFile() ? readFileSync(path, 'latin1') : ''
        return [path.slice(root.length + 1), `${stat.mode} ${content}`]
      })
  )
}

async function checkSkills(root: string): ReturnType<typeof skills.addIgnoredNotice> {
  return skills.addIgnoredNotice(skills.checkSkills(root, await skills.agentsLinkForCheck(root)))
}

/** Approves what the check shows. */
async function add(root: string): Promise<SkillsResult> {
  const { changes } = await checkSkills(root)
  return skills.addSkills(root, changes, await skills.agentsLinkInGit(root))
}

/** Approves what the check shows. */
async function remove(root: string): Promise<SkillsResult> {
  const { removals } = await checkSkills(root)
  return skills.removeSkills(root, removals, await skills.agentsLinkInGit(root))
}

function hashOf(root: string, path: string): string {
  return createHash('sha256').update(readFileSync(join(root, path))).digest('hex')
}

function withVersion(text: string, version: number): string {
  return text
    .replace(/version: "\d+"/, `version: "${version}"`)
    .replace(/briefs:start v\d+/, `briefs:start v${version}`)
}

/** All files as another version of Carbonide would have written them. */
function putVersion(root: string, version: number): void {
  for (const { path, text } of OWNED_FILES) {
    put(root, path, path === SCRIPT ? '// other script\n' : withVersion(text, version))
  }
  put(root, AGENTS, `# Mine\n\n${withVersion(POINTER_BLOCK, version)}\n`)
}

describe('the texts', () => {
  it('get a new version when they change', () => {
    const texts = [POINTER_BLOCK, ...OWNED_FILES.map(({ text }) => text)]
    const digest = createHash('sha256').update(texts.join('\0')).digest('hex')
    expect(
      { version: SKILLS_VERSION, digest },
      'Raise `version` in both SKILL.md files, unless this version was never released. Then update this test.'
    ).toEqual({ version: 1, digest: 'af1e10a4eedc72afe3f4e643ec2faa0d5ef4ba572567d698c9486d6aab4c601d' })
    for (const path of [UPDATE, INITIALIZE]) {
      expect(skillVersion(readFileSync(resolve(path), 'utf8'))).toBe(SKILLS_VERSION)
    }
  })

  it('name both skills with their full paths, and no other skill', () => {
    const rule = OWNED_FILES.find(({ path }) => path === RULE_FILE)
    expect(rule?.text).toBe(`${POINTER_BLOCK}\n`)
    expect(POINTER_BLOCK).toContain('`update`')
    expect(POINTER_BLOCK).toContain('`initialize`')
    expect(POINTER_BLOCK.match(/\.carbon\/skills\/[\w/.]+/g)).toEqual([UPDATE, INITIALIZE])
    expect(POINTER_BLOCK).toMatch(/^[\n\x20-\x7e]+$/)
  })
})

describe('adding and removing', () => {
  it('writes nothing while it only checks, and exactly what it showed after a yes', async () => {
    const root = project()
    const before = tree(root)
    const state = await checkSkills(root)
    expect(tree(root)).toEqual(before)
    expect(state).toMatchObject({ offer: 'add', paste: null, removals: [], notices: [] })
    expect(state.changes.map(({ path }) => path)).toEqual(ALL)

    expect(await add(root)).toEqual({ ok: true, changed: ALL })
    for (const { path, text } of state.changes) {
      expect(read(root, path).trimEnd()).toBe(Buffer.from(text).toString('latin1').trimEnd())
    }
    expect(readdirSync(join(root, '.carbon/skills')).sort()).toEqual(['initialize', 'update'])
    const ran = spawnSync(process.execPath, [SCRIPT, 'status', 'lib/greet.ts'], { cwd: root, encoding: 'utf8' })
    expect(ran.stdout).toContain('lib/greet.ts: no saved briefs')
  })

  it.each<[string, string | null]>([
    ['no AGENTS.md', null],
    ['an existing one', '# Rules\n\nBe kind.\n'],
    ['one without a last line break', '# Rules'],
    ['one that ends with blank lines', '# Rules\n\n\n'],
    ['an empty one', ''],
    ['one with only a line break', '\n'],
    ['Windows line endings', '# Rules\r\n\r\nBe kind.\r\n'],
    ['Windows line endings without a last one', '# Rules\r\nBe kind.'],
    ['mixed line endings', '# Rules\r\nBe kind.\n'],
    ['a carriage return at the end', '# Rules\r'],
    ['a carriage return at the end after plain line endings', '# Rules\nBe kind.\r'],
    ['bytes that are not UTF-8', '# R\xe8gles\n']
  ])('with %s keeps the rest, changes nothing the second time, and can be undone', async (_name, text) => {
    const root = project()
    if (text !== null) {
      writeFileSync(join(root, AGENTS), text, 'latin1')
    }
    const before = tree(root)
    expect(await add(root)).toMatchObject({ ok: true })
    const added = read(root, AGENTS)
    expect(added.startsWith(text ?? '')).toBe(true)
    expect(added.replaceAll('\r\n', '\n')).toContain(POINTER_BLOCK)
    if (text?.includes('\r\n')) {
      expect(added.slice(text.length)).not.toMatch(/(?<!\r)\n/)
    }

    const once = tree(root)
    expect(await checkSkills(root)).toMatchObject({ offer: 'none', changes: [], paste: null, removals: REMOVABLE })
    expect(await add(root)).toEqual({ ok: true, changed: [] })
    expect(tree(root)).toEqual(once)

    expect(await remove(root)).toMatchObject({ ok: true, changed: REMOVED })
    expect(tree(root)).toEqual(before)
  })

  it.each([
    ['CLAUDE.md', { 'CLAUDE.md': '# Claude\n' }],
    ['CLAUDE.local.md', { 'CLAUDE.local.md': '# Local\n' }],
    ['neither', {}]
  ])('adds the rule next to %s and leaves that alone', async (_name, files: Record<string, string>) => {
    const root = project(files)
    const before = tree(root)
    expect(await add(root)).toMatchObject({ ok: true })
    expect(existsSync(join(root, RULE_FILE))).toBe(true)
    expect(tree(root)).toMatchObject(before)
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md']) {
      expect(existsSync(join(root, name))).toBe(name in files)
    }
  })

  it('leaves briefs, other files in its folders, and text around the block', async () => {
    const root = project({ [AGENTS]: '# Mine\n' })
    await add(root)
    put(root, '.carbon/briefs/files/a.ts.json', '{}')
    put(root, '.claude/rules/own.md', 'Own rule\n')
    put(root, '.carbon/skills/update/notes.md', 'Own notes\n')
    writeFileSync(join(root, AGENTS), `${read(root, AGENTS)}\n## Later\n`)
    expect((await remove(root)).ok).toBe(true)
    expect(read(root, AGENTS)).toBe('# Mine\n\n## Later\n')
    expect(read(root, '.claude/rules/own.md')).toBe('Own rule\n')
    expect(existsSync(join(root, '.carbon/briefs/files/a.ts.json'))).toBe(true)
    expect(readdirSync(join(root, '.carbon/skills/update'))).toEqual(['notes.md'])
    expect(existsSync(join(root, '.carbon/skills/initialize'))).toBe(false)
  })

  it.each([
    ['plain', '\n'],
    ['Windows', '\r\n']
  ])('keeps the line above a block that was moved directly under it, with %s line endings', async (_name, eol) => {
    const block = POINTER_BLOCK.replaceAll('\n', eol)
    const root = project({ [AGENTS]: `# Mine${eol}${block}${eol}rest${eol}` })
    expect(await remove(root)).toEqual({ ok: true, changed: [AGENTS] })
    expect(read(root, AGENTS)).toBe(`# Mine${eol}rest${eol}`)
  })

  it('asks a teammate nothing, also when git checks out Windows line endings', async () => {
    const root = project()
    await add(root)
    commitAll(root)
    const clone = mkdtempSync(join(tmpdir(), 'carbonide-clone-'))
    folders.push(clone)
    git(clone, 'clone', '-q', '-c', 'core.autocrlf=true', root, 'app')
    expect(read(join(clone, 'app'), UPDATE)).toContain('\r\n')
    expect(await checkSkills(join(clone, 'app'))).toMatchObject({ offer: 'none', changes: [], notices: [] })
  })

  it('does not stage or commit anything', async () => {
    const root = project()
    commitAll(root)
    const head = git(root, 'rev-parse', 'HEAD')
    await add(root)
    expect(git(root, 'diff', '--cached', '--name-only')).toBe('')
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('gives sessions that Carbonide starts the same text', async () => {
    const root = project()
    await add(root)
    const loaded = loadProjectInstructions(root).map(({ path }) => path)
    expect(loaded).toEqual(expect.arrayContaining([AGENTS, RULE_FILE, UPDATE, INITIALIZE]))
  })
})

describe('AGENTS.md that is left alone', () => {
  const START = `<!-- carbonide:briefs:start v${SKILLS_VERSION} -->`
  const END = '<!-- carbonide:briefs:end -->'
  it.each([
    ['no end', `# Mine\n${START}\ntext\n`],
    ['no start', `text\n${END}\n`],
    ['the wrong order', `${END}\n${START}\n`],
    ['two blocks', `${POINTER_BLOCK}\n${POINTER_BLOCK}\n`],
    ['a broken start', `<!-- carbonide:briefs:start -->\n${END}\n`]
  ])('has a damaged marker: %s', async (_name, text) => {
    const root = project({ [AGENTS]: text })
    const state = await checkSkills(root)
    expect(state.paste).toMatchObject({ path: AGENTS, text: POINTER_BLOCK, reason: expect.stringContaining('damaged') })
    expect(await add(root)).toMatchObject({ ok: true, changed: ALL.slice(0, -1) })
    expect(read(root, AGENTS)).toBe(text)
    expect((await remove(root)).ok).toBe(true)
    expect(read(root, AGENTS)).toBe(text)
  })

  /** A clone in which git checked out the committed links as plain files, as it does on Windows. */
  function cloneWithoutLinks(root: string): string {
    commitAll(root)
    const clone = mkdtempSync(join(tmpdir(), 'carbonide-clone-'))
    folders.push(clone)
    git(clone, 'clone', '-q', '-c', 'core.symlinks=false', root, 'app')
    return realpathSync(join(clone, 'app'))
  }

  /** Adds and removes everything else, and expects that `AGENTS.md` stays as it is. */
  async function expectLocked(root: string): Promise<void> {
    const before = tree(root)
    expect(await add(root)).toEqual({ ok: true, changed: ALL.slice(0, -1) })
    expect(tree(root)).toMatchObject(before)
    expect(existsSync(join(root, AGENTS))).toBe(AGENTS in before)
    expect(await remove(root)).toEqual({ ok: true, changed: REMOVED.slice(1) })
    expect(tree(root)).toEqual(before)
  }

  it.skipIf(!LINKS).each([
    ['a plain file on disk', false],
    ['missing on disk', true]
  ])('is a link in git without links, and %s', async (_name, missing) => {
    const source = project({ 'CLAUDE.md': '# Claude\n' })
    symlinkSync('CLAUDE.md', join(source, AGENTS))
    const root = cloneWithoutLinks(source)
    expect(lstatSync(join(root, AGENTS)).isFile()).toBe(true)
    if (missing) {
      rmSync(join(root, AGENTS))
    }
    const reason = expect.stringContaining('git records it as a link to CLAUDE.md')
    expect(await checkSkills(root)).toMatchObject({
      paste: { path: 'CLAUDE.md', text: POINTER_BLOCK, reason },
      agentsLocked: { reason, textIn: 'CLAUDE.md' }
    })
    await expectLocked(root)

    // Only the file that the link leads to counts, not AGENTS.md.
    writeFileSync(join(root, AGENTS), `${POINTER_BLOCK}\n`)
    expect((await checkSkills(root)).paste).toMatchObject({ path: 'CLAUDE.md' })
    writeFileSync(join(root, 'CLAUDE.md'), `# Claude\n\n${START}\n`)
    expect((await checkSkills(root)).paste?.reason).toContain('markers in CLAUDE.md are damaged')
    writeFileSync(join(root, 'CLAUDE.md'), `# Claude\n\n${POINTER_BLOCK}\n`)
    expect(await checkSkills(root)).toMatchObject({ paste: null, notices: [], removals: [] })

    // Without git, only the disk counts.
    rmSync(join(root, '.git'), { recursive: true })
    expect(await checkSkills(root)).toMatchObject({ paste: null, agentsLocked: null })
  })

  it.skipIf(!LINKS)('names the last file when a link in git leads to another link, also below the top of the repository', async () => {
    const source = project({ 'web/docs/agents.md': '# Shared\n' })
    symlinkSync('docs/link.md', join(source, 'web', AGENTS))
    symlinkSync('agents.md', join(source, 'web/docs/link.md'))
    const root = join(cloneWithoutLinks(source), 'web')
    expect((await checkSkills(root)).paste).toMatchObject({ path: 'docs/agents.md' })
    await expectLocked(root)
  })

  it.skipIf(!LINKS).each([
    ['out of the project', '../shared.md'],
    ['to nothing', 'missing.md'],
    ['to a folder', 'lib'],
    ['to itself', AGENTS]
  ])('is a link in git that leads %s, so there is no text to paste', async (_name, target) => {
    const source = project()
    symlinkSync(target, join(source, AGENTS))
    const root = cloneWithoutLinks(source)
    writeFileSync(join(root, '../shared.md'), '# Shared\n')
    expect(await checkSkills(root)).toMatchObject({
      offer: 'add',
      paste: null,
      agentsLocked: { textIn: null },
      notices: [expect.stringContaining('leaves AGENTS.md alone, because git records it as a link')]
    })
    await expectLocked(root)
  })

  it.skipIf(!LINKS)('is not locked by git when the user made the link by hand in a checkout without links', async () => {
    const source = project({ 'docs/agents.md': '# Shared\n' })
    symlinkSync('docs/agents.md', join(source, AGENTS))
    const root = cloneWithoutLinks(source)
    rmSync(join(root, AGENTS))
    symlinkSync('docs/agents.md', join(root, AGENTS))
    const before = tree(root)
    const link = await skills.agentsLinkInGit(root)
    expect(link).toEqual({ target: 'docs/agents.md' })
    expect(await checkSkills(root)).toMatchObject({ paste: null, agentsLocked: null })
    const changed = [...ALL.slice(0, -1), 'docs/agents.md']
    expect(await add(root)).toEqual({ ok: true, changed })
    expect(read(root, 'docs/agents.md')).toBe(`# Shared\n\n${POINTER_BLOCK}\n`)
    expect(await remove(root)).toEqual({ ok: true, changed: ['docs/agents.md', ...REMOVED.slice(1)] })
    expect(tree(root)).toEqual(before)
  })

  it.skipIf(!LINKS)('is a link in git whose target is a whole document, so there is no text to paste', async () => {
    const source = project({ 'CLAUDE.md': '# Claude\n' })
    symlinkSync('CLAUDE.md', join(source, AGENTS))
    const root = cloneWithoutLinks(source)
    // Too long for one argument of a command, on Linux as well.
    writeFileSync(join(root, AGENTS), '# Real instructions\n'.repeat(10_000))
    commitAll(root)
    expect(git(root, 'ls-files', '--stage', '--', AGENTS)).toMatch(/^120000 /)
    expect(await checkSkills(root)).toMatchObject({
      offer: 'add',
      paste: null,
      agentsLocked: { textIn: null },
      notices: [expect.stringContaining('leaves AGENTS.md alone, because git records it as a link')]
    })
    await expectLocked(root)
  })

  it.skipIf(!LINKS).each([
    ['a file that replaced it', '# Mine\n'],
    ['nothing in its place', null]
  ])('is not a link in git where links work, with %s', async (_name, text) => {
    const root = project({ 'CLAUDE.md': '# Claude\n' })
    symlinkSync('CLAUDE.md', join(root, AGENTS))
    commitAll(root)
    rmSync(join(root, AGENTS))
    if (text !== null) {
      writeFileSync(join(root, AGENTS), text)
    }
    const before = tree(root)
    expect(await checkSkills(root)).toMatchObject({ paste: null, agentsLocked: null })
    expect(await add(root)).toEqual({ ok: true, changed: ALL })
    expect(await checkSkills(root)).toMatchObject({ offer: 'none', removals: REMOVABLE })
    expect(await remove(root)).toEqual({ ok: true, changed: REMOVED })
    expect(tree(root)).toEqual(before)
  })

  it.skipIf(!LINKS).each([
    ['before Add', false],
    ['after Add', true]
  ])('is a link in git to a file with a newer block, so nothing is added or removed, %s', async (_name, added) => {
    const source = project({ 'docs/agents.md': '# Shared\n' })
    symlinkSync('docs/agents.md', join(source, AGENTS))
    const root = cloneWithoutLinks(source)
    if (added) {
      expect(await add(root)).toEqual({ ok: true, changed: ALL.slice(0, -1) })
    }
    // What the user saw before the newer block came.
    const { changes, removals } = await checkSkills(root)
    put(root, 'docs/agents.md', `${withVersion(POINTER_BLOCK, SKILLS_VERSION + 1)}\n`)
    const before = tree(root)
    const error = expect.stringContaining('newer Carbonide')
    expect(await checkSkills(root)).toMatchObject({ offer: 'none', paste: null, changes: [], removals: [], notices: [error] })
    const link = await skills.agentsLinkInGit(root)
    expect(link).toEqual({ target: 'docs/agents.md' })
    expect(skills.addSkills(root, changes, link)).toEqual({ ok: false, changed: [], error })
    expect(skills.removeSkills(root, removals, link)).toEqual({ ok: false, changed: [], error })
    expect(tree(root)).toEqual(before)
  })

  it.skipIf(!LINKS)('is not AGENTS.md when only CLAUDE.md is a link in git', async () => {
    const source = project({ [AGENTS]: '# Mine\n' })
    symlinkSync(AGENTS, join(source, 'CLAUDE.md'))
    const root = cloneWithoutLinks(source)
    expect(await add(root)).toEqual({ ok: true, changed: ALL })
    expect(read(root, 'CLAUDE.md')).toBe(AGENTS)
    expect(git(root, 'status', '--porcelain', '--', 'CLAUDE.md')).toBe('')
  })

  it.skipIf(!LINKS)('is a link out of the project, to nothing, or to CLAUDE.md', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    folders.push(outside)
    put(outside, 'shared.md', '# Shared\n')
    for (const [target, reason] of [
      [join(outside, 'shared.md'), 'outside the project'],
      ['missing.md', 'cannot be found'],
      ['CLAUDE.md', 'never changes']
    ] as const) {
      const root = project({ 'CLAUDE.md': '# Claude\n' })
      symlinkSync(target, join(root, AGENTS))
      const before = tree(root)
      const state = await checkSkills(root)
      expect(state.paste).toMatchObject({ text: POINTER_BLOCK, reason: expect.stringContaining(reason) })
      expect(await add(root)).toMatchObject({ ok: true, changed: ALL.slice(0, -1) })
      expect(tree(root)).toMatchObject(before)
      expect(read(outside, 'shared.md')).toBe('# Shared\n')
      expect((await remove(root)).ok).toBe(true)
      expect(tree(root)).toEqual(before)
    }
  })
})

it.skipIf(!LINKS)('edits the file that a link inside the project leads to, and keeps the link and its mode', async () => {
  const root = project({ 'docs/agents.md': '# Shared\n' })
  chmodSync(join(root, 'docs/agents.md'), 0o640)
  symlinkSync('docs/agents.md', join(root, AGENTS))
  const before = tree(root)
  expect((await checkSkills(root)).changes.at(-1)).toMatchObject({ path: 'docs/agents.md', action: 'edit', older: false })
  await add(root)
  expect(lstatSync(join(root, AGENTS)).isSymbolicLink()).toBe(true)
  expect(read(root, 'docs/agents.md')).toBe(`# Shared\n\n${POINTER_BLOCK}\n`)
  // Windows keeps only whether a file can be written.
  if (process.platform !== 'win32') {
    expect(statSync(join(root, 'docs/agents.md')).mode & 0o777).toBe(0o640)
  }
  expect((await remove(root)).ok).toBe(true)
  expect(tree(root)).toEqual(before)
})

describe.skipIf(!LINKS).each([UPDATE, INITIALIZE, RULE_FILE, SCRIPT])('AGENTS.md that is a link to %s', (own) => {
  /** Also approves what a project without the link would show, and still expects the link as the reason. */
  async function expectRefused(root: string): Promise<void> {
    const before = tree(root)
    const error = expect.stringContaining(`AGENTS.md is a link to ${own},`)
    const state = await checkSkills(root)
    expect(state).toMatchObject({ offer: 'none', changes: [], paste: null, removals: [], notices: [error] })
    expect(state.notices[0]).toContain('Change the link first.')

    const link = await skills.agentsLinkInGit(root)
    const other = project()
    const { changes } = await checkSkills(other)
    await add(other)
    const { removals } = await checkSkills(other)
    expect(removals).toHaveLength(ALL.length)
    for (const approved of [[], changes]) {
      expect(skills.addSkills(root, approved, link)).toEqual({ ok: false, changed: [], error })
    }
    for (const approved of [[], removals]) {
      expect(skills.removeSkills(root, approved, link)).toEqual({ ok: false, changed: [], error })
    }
    expect(tree(root)).toEqual(before)
  }

  /** Puts Carbonide's own files there, without `AGENTS.md`. */
  function putOwn(root: string, state: string): void {
    if (state !== 'missing') {
      putVersion(root, state === 'older' ? SKILLS_VERSION - 1 : SKILLS_VERSION)
      rmSync(join(root, AGENTS))
    }
  }

  it.each(['current', 'older', 'missing'])('on disk, directly or through another link, is refused while the files are %s', async (state) => {
    const root = project()
    putOwn(root, state)
    symlinkSync(own, join(root, AGENTS))
    await expectRefused(root)

    unlinkSync(join(root, AGENTS))
    mkdirSync(join(root, 'docs'))
    symlinkSync(join('..', own), join(root, 'docs/link.md'))
    symlinkSync('docs/link.md', join(root, AGENTS))
    await expectRefused(root)

    unlinkSync(join(root, AGENTS))
    expect(await add(root)).toMatchObject({ ok: true })
    expect(await remove(root)).toMatchObject({ ok: true })
  })

  it.each(['current', 'older', 'missing'])('only in git is refused while the files are %s', async (state) => {
    const source = project()
    putOwn(source, state)
    symlinkSync(own, join(source, AGENTS))
    commitAll(source)
    const clone = mkdtempSync(join(tmpdir(), 'carbonide-clone-'))
    folders.push(clone)
    git(clone, 'clone', '-q', '-c', 'core.symlinks=false', source, 'app')
    const root = realpathSync(join(clone, 'app'))
    expect(lstatSync(join(root, AGENTS)).isFile()).toBe(true)
    await expectRefused(root)
  })
})

it.skipIf(process.platform === 'win32')('edits a linked file with a backslash in its name, and never one outside the project', async () => {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-outer-')))
  folders.push(outer)
  const root = join(outer, 'app')
  put(root, '..\\outside.md', '# Inside\n')
  put(outer, 'outside.md', '# Outside\n')
  symlinkSync('..\\outside.md', join(root, AGENTS))
  const before = tree(outer)
  expect((await checkSkills(root)).changes.at(-1)).toMatchObject({ path: '..\\outside.md' })
  expect(await add(root)).toMatchObject({ ok: true })
  expect(read(root, '..\\outside.md')).toBe(`# Inside\n\n${POINTER_BLOCK}\n`)
  expect(read(outer, 'outside.md')).toBe('# Outside\n')
  expect(await remove(root)).toMatchObject({ ok: true })
  expect(tree(outer)).toEqual(before)
})

it.skipIf(!LINKS)('writes and removes nothing outside when a folder becomes a link during the work', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
  folders.push(outside)
  put(outside, 'rules/carbonide-briefs.md', 'Outside\n')
  const root = project()
  const linkRules = (): void => {
    let linked = false
    disk.before = () => {
      if (!linked) {
        linked = true
        rmSync(join(root, '.claude'), { recursive: true, force: true })
        symlinkSync(outside, join(root, '.claude'), 'junction')
      }
    }
  }
  linkRules()
  const error = expect.stringContaining('it leads out of the project')
  expect(await add(root)).toEqual({ ok: false, changed: ALL.slice(0, 3), error })

  unlinkSync(join(root, '.claude'))
  expect(await add(root)).toEqual({ ok: true, changed: [RULE_FILE, AGENTS] })
  linkRules()
  expect(await remove(root)).toEqual({ ok: false, changed: [AGENTS], error })
  expect(read(outside, 'rules/carbonide-briefs.md')).toBe('Outside\n')
})

it.skipIf(!LINKS)('does not follow a linked folder, and adds no pointer to a skill it cannot write', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
  folders.push(outside)
  const linkedRules = project()
  symlinkSync(outside, join(linkedRules, '.claude'))
  const rules = await checkSkills(linkedRules)
  expect(rules.changes.map(({ path }) => path)).toEqual(ALL.filter((path) => path !== RULE_FILE))
  expect(rules.notices).toEqual([expect.stringContaining('.claude is a symlink')])

  const linkedSkills = project()
  symlinkSync(outside, join(linkedSkills, '.carbon'))
  expect(await checkSkills(linkedSkills)).toMatchObject({ offer: 'none', changes: [] })
  expect(await add(linkedSkills)).toEqual({ ok: true, changed: [] })
  expect(readdirSync(outside)).toEqual([])
})

describe('what keeps an agent from seeing the text', () => {
  it('is named for an override, ignored files and a long AGENTS.md', async () => {
    const root = project({ 'AGENTS.override.md': 'Mine\n', '.gitignore': '.claude/\n' })
    commitAll(root)
    const both = [expect.stringContaining('AGENTS.override.md instead'), expect.stringContaining(`Git ignores ${RULE_FILE},`)]
    expect((await checkSkills(root)).notices).toEqual(both)
    await add(root)
    expect((await checkSkills(root)).notices).toEqual(both)

    const long = project({ [AGENTS]: `${'x'.repeat(32 * 1024)}\n` })
    expect((await checkSkills(long)).notices).toEqual([expect.stringContaining('32 KiB')])
  })
})

describe('why an agent cannot write briefs', () => {
  it('is that git ignores the skills or the briefs, once runs use a worktree', async () => {
    const root = project({ '.gitignore': '.carbon/\n' })
    git(root, 'init', '-q', '-b', 'main')
    await add(root)
    // Without commits, a run copies the whole folder.
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
    commitAll(root)
    expect((await checkSkills(root)).askRefusal).toContain(`Git ignores ${INITIALIZE}, `)

    put(root, '.gitignore', '.carbon/briefs/\n')
    expect((await checkSkills(root)).askRefusal).toContain('Git ignores .carbon/briefs,')
    put(root, '.gitignore', '.claude/\n')
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
  })

  it('is that a needed file is missing and Carbonide may not add it', async () => {
    const root = project()
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
    await add(root)
    putVersion(root, SKILLS_VERSION + 1)
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
    unlinkSync(join(root, INITIALIZE))
    const { askRefusal } = await checkSkills(root)
    expect(askRefusal).toContain(`An agent needs ${INITIALIZE} to`)
    expect(askRefusal).toContain('newer Carbonide')
  })

  it.skipIf(process.platform === 'win32')('is that git could not tell what the copy would have', async () => {
    const root = project({ '.gitignore': '.carbon/\n' })
    await add(root)
    commitAll(root)
    for (const pattern of ['*"check-ignore -z"*', '*show-prefix*']) {
      interruptGit(pattern, 1, 'kill -9 $$')
      expect((await checkSkills(root)).askRefusal).toContain('Git could not tell')
      expect((await checkSkills(root)).askRefusal).toContain('Git ignores')
    }
  })

  it.skipIf(!LINKS)('is that AGENTS.md is a link to a skill that is not there', async () => {
    const root = project()
    symlinkSync(UPDATE, join(root, AGENTS))
    expect((await checkSkills(root)).askRefusal).toContain('Change the link first.')
  })

  it.skipIf(!LINKS)('is that a link leads to skills outside of what a run copies', async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-mono-')))
    folders.push(top)
    const root = join(top, 'packages/web')
    put(root, 'package.json', '{}')
    await add(root)
    renameSync(join(root, '.carbon/skills'), join(top, 'skills'))
    symlinkSync('../../../skills', join(root, '.carbon/skills'))
    const refusal = expect.stringContaining(`An agent needs ${INITIALIZE}, ${UPDATE}, ${SCRIPT} to write briefs, but a link`)
    // Without a repository, a run copies only the project.
    expect((await checkSkills(root)).askRefusal).toEqual(refusal)
    commitAll(top)
    // A worktree has the other folder too.
    expect((await checkSkills(root)).askRefusal).toBeUndefined()

    const shared = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-shared-')))
    folders.push(shared)
    renameSync(join(top, 'skills'), join(shared, 'skills'))
    unlinkSync(join(root, '.carbon/skills'))
    symlinkSync(join(shared, 'skills'), join(root, '.carbon/skills'))
    put(root, '.gitignore', '.claude/\n')
    git(top, 'rm', '-q', '--cached', 'packages/web/' + RULE_FILE)
    const state = await checkSkills(root)
    expect(state.askRefusal).toEqual(refusal)
    expect(state.notices).toContainEqual(expect.stringContaining(`Git ignores ${RULE_FILE},`))
  })

  it.skipIf(!LINKS)('is that git ignores the link to the skills, or where it leads', async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-mono-')))
    folders.push(top)
    const root = join(top, 'packages/web')
    put(root, 'package.json', '{}')
    await add(root)
    put(top, '.gitignore', 'vendor/\n')
    mkdirSync(join(root, 'vendor'))
    renameSync(join(root, '.carbon/skills'), join(root, 'vendor/skills'))
    symlinkSync('../vendor/skills', join(root, '.carbon/skills'))
    // Without a repository, a run copies the ignored folder too.
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
    commitAll(top)
    expect((await checkSkills(root)).askRefusal).toContain('Git ignores vendor/skills/initialize/SKILL.md, ')

    renameSync(join(root, 'vendor/skills'), join(top, 'skills'))
    unlinkSync(join(root, '.carbon/skills'))
    symlinkSync('../../../skills', join(root, '.carbon/skills'))
    commitAll(top)
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
    // The rule does not count for a link that is committed.
    put(root, '.gitignore', '.carbon/skills\n')
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
    git(top, 'rm', '-q', '--cached', 'packages/web/.carbon/skills')
    expect((await checkSkills(root)).askRefusal).toContain('Git ignores .carbon/skills, so')
  })

  it.skipIf(!LINKS)('is that the skills are behind another link that the copy does not have', async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-mono-')))
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-shared-')))
    folders.push(top, outside)
    const root = join(top, 'packages/web')
    const link = join(root, '.carbon/skills')
    const refusalFor = async (target: string, committed: boolean): Promise<string | undefined> => {
      symlinkSync(target, link)
      if (committed) {
        commitAll(top)
      }
      const runs = createAgentRunHost({ runsDir: mkdtempSync(join(outside, 'runs-')) })
      const started = runs.start(root)
      if (!started.ok) {
        throw new Error(started.error)
      }
      const inCopy = [INITIALIZE, UPDATE, SCRIPT].every((path) => existsSync(join(started.run.cwd, path)))
      runs.discard(started.run.id)
      const refusal = (await checkSkills(root)).askRefusal
      unlinkSync(link)
      expect(refusal === undefined).toBe(inCopy)
      return refusal
    }
    /** The answer must be the same for a new link and for a committed one. */
    const askRefusal = async (target: string): Promise<string | undefined> => {
      commitAll(top)
      const refusal = await refusalFor(target, false)
      expect(await refusalFor(target, true)).toBe(refusal)
      return refusal
    }
    put(root, 'package.json', '{}')
    await add(root)
    put(top, '.gitignore', 'node_modules\n')
    renameSync(link, join(top, 'packages/skills'))
    // Workspaces make such links.
    mkdirSync(join(top, 'node_modules/@acme'), { recursive: true })
    symlinkSync('../../packages/skills', join(top, 'node_modules/@acme/skills'))
    symlinkSync('packages/skills', join(top, 'shared'))
    symlinkSync(join(top, 'packages/skills'), join(outside, 'skills'))

    // A run makes the link in the project lead right to the real folder, whatever is in between.
    expect(await askRefusal('../../../node_modules/@acme/skills')).toBeUndefined()
    expect(await askRefusal('../../../shared')).toBeUndefined()
    expect(await askRefusal(join(top, 'node_modules/@acme/skills'))).toBeUndefined()
    expect(await askRefusal(relative(join(root, '.carbon'), join(outside, 'skills')))).toBeUndefined()

    // A committed link outside of the opened project stays as it is.
    renameSync(join(top, 'packages/skills/update'), join(top, 'packages/update'))
    symlinkSync('../../packages/update', join(top, 'node_modules/@acme/update'))
    symlinkSync('../../node_modules/@acme/update', join(top, 'packages/skills/update'))
    expect(await askRefusal('../../../packages/skills')).toContain('into a folder that belongs to a tool, ')
  })

  it.skipIf(!LINKS)('is that a link leads into a tool folder, with commits and without', async () => {
    const root = project()
    await add(root)
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true })
    renameSync(join(root, '.carbon/skills'), join(root, 'node_modules/@acme/skills'))
    symlinkSync('../node_modules/@acme/skills', join(root, '.carbon/skills'))
    const inCopy = (): boolean => {
      const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
      folders.push(runsDir)
      const started = createAgentRunHost({ runsDir }).start(root)
      if (!started.ok) {
        throw new Error(started.error)
      }
      return existsSync(join(started.run.cwd, UPDATE))
    }
    const refusal = expect.stringContaining('into a folder that belongs to a tool, such as node_modules,')
    expect((await checkSkills(root)).askRefusal).toEqual(refusal)
    expect(inCopy()).toBe(false)
    git(root, 'init', '-q', '-b', 'main')
    // Without commits, a run still copies the whole folder.
    expect((await checkSkills(root)).askRefusal).toEqual(refusal)
    git(root, 'add', '.carbon', 'package.json')
    git(root, 'commit', '-q', '-m', 'Without the tool folder')
    // Git does not ignore the folder, but a worktree does not get it either.
    expect((await checkSkills(root)).askRefusal).toEqual(refusal)
    expect(inCopy()).toBe(false)
    commitAll(root)
    // Also refused when it is committed, because a run would not get later changes in it.
    expect((await checkSkills(root)).askRefusal).toEqual(refusal)

    // A link in the tool folder does not matter when the files are really in the project.
    renameSync(join(root, 'node_modules/@acme/skills'), join(root, 'skills'))
    symlinkSync('../../skills', join(root, 'node_modules/@acme/skills'))
    expect((await checkSkills(root)).askRefusal).toBeUndefined()
    expect(inCopy()).toBe(true)
  })
})

describe('an AGENTS.md that is almost too large to read', () => {
  const LIMIT = 1024 * 1024
  const ADDED = `\n${POINTER_BLOCK}\n`.length

  it('gets the block up to the limit, and it can be removed again', async () => {
    const root = project({ [AGENTS]: `${'x'.repeat(LIMIT - ADDED - 1)}\n` })
    const before = tree(root)
    expect(await add(root)).toEqual({ ok: true, changed: ALL })
    expect(statSync(join(root, AGENTS)).size).toBe(LIMIT)
    expect(await remove(root)).toEqual({ ok: true, changed: REMOVED })
    expect(tree(root)).toEqual(before)
  })

  it('is refused by Add when the block would make it too large', async () => {
    const root = project({ [AGENTS]: '# Mine\n' })
    const { changes } = await checkSkills(root)
    writeFileSync(join(root, AGENTS), `${'x'.repeat(LIMIT - ADDED)}\n`)
    const before = tree(root)
    const error = expect.stringContaining('AGENTS.md would be larger than 1 MiB')
    expect(await checkSkills(root)).toMatchObject({ offer: 'none', changes: [], paste: null, notices: [error] })
    for (const approved of [[], changes]) {
      expect(skills.addSkills(root, approved, null)).toEqual({ ok: false, changed: [], error })
    }
    expect(tree(root)).toEqual(before)
  })

  it('still lets Remove take out an older block that Add cannot replace', async () => {
    const root = project()
    const older = withVersion(POINTER_BLOCK, SKILLS_VERSION - 1).replace(/\n## [\s\S]*\n/, '\n')
    const rest = LIMIT - older.length - 3
    put(root, AGENTS, `${'x'.repeat(rest)}\n\n${older}\n`)
    const error = expect.stringContaining('would be larger than 1 MiB')
    expect(await checkSkills(root)).toMatchObject({ offer: 'none', removals: [{ path: AGENTS }], notices: [error] })
    expect(await add(root)).toEqual({ ok: false, changed: [], error })
    expect(await remove(root)).toEqual({ ok: true, changed: [AGENTS] })
    expect(read(root, AGENTS)).toBe(`${'x'.repeat(rest)}\n`)
  })
})

it('adds and removes nothing while git cannot be read, and works again once it answers', async () => {
  const root = project({ [AGENTS]: '# Mine\n' })
  const error = expect.stringContaining('could not read git')
  const breakGit = (): void => {
    rmSync(join(root, '.git'), { recursive: true, force: true })
    // As in a worktree whose main folder cannot be reached from here.
    put(root, '.git', 'gitdir: /carbonide/nowhere\n')
  }
  const repairGit = (): void => {
    rmSync(join(root, '.git'))
    git(root, 'init', '-q')
  }
  const expectRefused = async (seen: Awaited<ReturnType<typeof checkSkills>>): Promise<void> => {
    const before = tree(root)
    const link = await skills.agentsLinkInGit(root)
    expect(link).toBe('unknown')
    const nothing = { offer: 'none', changes: [], paste: null, removals: [] }
    expect(await checkSkills(root)).toMatchObject({ ...nothing, notices: [error], gitError: error })
    expect(skills.addSkills(root, seen.changes, link)).toEqual({ ok: false, changed: [], error })
    expect(skills.removeSkills(root, seen.removals, link)).toEqual({ ok: false, changed: [], error })
    expect(tree(root)).toEqual(before)
  }

  const missing = await checkSkills(root)
  expect(missing.changes).toHaveLength(ALL.length)
  breakGit()
  await expectRefused(missing)
  repairGit()
  expect(await add(root)).toEqual({ ok: true, changed: ALL })

  const there = await checkSkills(root)
  expect(there.removals).toHaveLength(ALL.length)
  breakGit()
  await expectRefused(there)
  repairGit()
  expect(await remove(root)).toEqual({ ok: true, changed: REMOVED })
  expect(read(root, AGENTS)).toBe('# Mine\n')
})

describe('versions', () => {
  it('replaces older files only when asked, and keeps the text around the block', async () => {
    const root = project()
    putVersion(root, SKILLS_VERSION - 1)
    const before = tree(root)
    const state = await checkSkills(root)
    expect(tree(root)).toEqual(before)
    expect(state.offer).toBe('update')
    expect(state.changes).toEqual(
      ALL.map((path) => ({
        path,
        action: path === AGENTS ? 'edit' : 'overwrite',
        hash: hashOf(root, path),
        older: true,
        text: expect.any(String)
      }))
    )
    await add(root)
    expect(read(root, AGENTS)).toBe(`# Mine\n\n${POINTER_BLOCK}\n`)
    expect(read(root, SCRIPT)).not.toContain('other script')
    expect(await checkSkills(root)).toMatchObject({ offer: 'none', changes: [] })
  })

  it('counts skills without a version as older', async () => {
    const root = project()
    await add(root)
    put(root, UPDATE, '---\nname: update\n---\n')
    const state = await checkSkills(root)
    expect(state).toMatchObject({ offer: 'update', changes: [{ path: SCRIPT }, { path: UPDATE }] })
  })

  it('leaves an edited script alone when only the initialize skill is older', async () => {
    const root = project()
    await add(root)
    put(root, SCRIPT, '// edited script\n')
    const { text } = OWNED_FILES.find(({ path }) => path === INITIALIZE) ?? { text: '' }
    put(root, INITIALIZE, withVersion(text, SKILLS_VERSION - 1))
    expect((await checkSkills(root)).changes.map(({ path }) => path)).toEqual([INITIALIZE])
    await add(root)
    expect(read(root, SCRIPT)).toBe('// edited script\n')
  })

  it.each<[string, string[]]>([
    ['alone', []],
    ['next to the other files', [INITIALIZE, RULE_FILE]]
  ])('lists a different script without the update skill, %s, and never removes it', async (_name, others) => {
    const root = project({ [SCRIPT]: '// other script\n' })
    for (const { path, text } of OWNED_FILES.filter(({ path }) => others.includes(path))) {
      put(root, path, text)
    }
    const before = tree(root)
    const state = await checkSkills(root)
    const text = OWNED_FILES.find(({ path }) => path === SCRIPT)?.text ?? ''
    expect(state).toMatchObject({ offer: 'add', removals: [...others].reverse().map((path) => ({ path })) })
    expect(state.changes[0]).toEqual({ path: SCRIPT, action: 'overwrite', hash: hashOf(root, SCRIPT), older: false, text })
    const seen = state.changes.filter(({ path }) => path !== SCRIPT)
    expect(skills.addSkills(root, seen, null)).toMatchObject({ ok: false, changed: [] })
    expect(tree(root)).toEqual(before)

    expect(await add(root)).toMatchObject({ ok: true })
    expect(readFileSync(join(root, SCRIPT), 'utf8')).toBe(text)
    expect(await checkSkills(root)).toMatchObject({ offer: 'none', changes: [], removals: REMOVABLE })

    put(root, SCRIPT, '// other script\n')
    rmSync(join(root, UPDATE))
    expect((await remove(root)).ok).toBe(true)
    expect(read(root, SCRIPT)).toBe('// other script\n')
  })

  const refusedSkills: Array<[string, (root: string) => void]> = [
    ['is too large', (root) => put(root, UPDATE, 'x'.repeat(8 * 1024 * 1024))]
  ]
  if (LINKS) {
    refusedSkills.push(['is a link', (root) => {
      put(root, 'own.md', OWNED_FILES.find(({ path }) => path === UPDATE)?.text ?? '')
      mkdirSync(join(root, '.carbon/skills/update'), { recursive: true })
      symlinkSync('../../../own.md', join(root, UPDATE))
    }])
  }
  it.each(refusedSkills)('never removes a different script when the update skill %s', async (_name, putSkill) => {
    const root = project({ [SCRIPT]: '// other script\n' })
    putSkill(root)
    const before = tree(root)
    const state = await checkSkills(root)
    expect(state).toMatchObject({ offer: 'none', removals: [], notices: [expect.stringContaining(`leaves ${UPDATE} alone`)] })
    expect(await remove(root)).toEqual({ ok: true, changed: [] })
    expect(tree(root)).toEqual(before)
  })

  it('never removes a different script when the update skill names no version', async () => {
    const root = project({ [SCRIPT]: '// other script\n', [UPDATE]: '---\nname: update\n---\n' })
    const state = await checkSkills(root)
    expect(state.removals).toMatchObject([{ path: UPDATE }])
    expect(state.changes[0]).toMatchObject({ path: SCRIPT, action: 'overwrite' })
    expect(await remove(root)).toEqual({ ok: true, changed: [UPDATE] })
    expect(read(root, SCRIPT)).toBe('// other script\n')
  })

  it('knows its own script without the update skill, also with Windows line endings', async () => {
    const text = OWNED_FILES.find(({ path }) => path === SCRIPT)?.text ?? ''
    const root = project({ [SCRIPT]: text.replaceAll('\n', '\r\n') })
    const state = await checkSkills(root)
    expect(state.removals).toMatchObject([{ path: SCRIPT }])
    expect(state.changes.map(({ path }) => path)).toEqual(ALL.filter((path) => path !== SCRIPT))
  })

  it('never replaces or removes newer files, or adds older ones next to them', async () => {
    const root = project()
    putVersion(root, SKILLS_VERSION + 1)
    rmSync(join(root, RULE_FILE))
    const before = tree(root)
    const state = await checkSkills(root)
    const error = expect.stringContaining('newer Carbonide')
    expect(state).toMatchObject({ offer: 'none', changes: [], removals: [], notices: [error] })
    expect(await add(root)).toEqual({ ok: false, changed: [], error })
    expect(await remove(root)).toEqual({ ok: false, changed: [], error })
    // Nor with a list from before the project was updated.
    const approved = [{ path: UPDATE, action: 'delete' as const, hash: hashOf(root, UPDATE) }]
    expect(skills.removeSkills(root, approved, null)).toEqual({ ok: false, changed: [], error })
    expect(tree(root)).toEqual(before)
  })

  it('leaves everything alone when only the block in AGENTS.md is newer', async () => {
    const root = project()
    await add(root)
    put(root, AGENTS, `${withVersion(POINTER_BLOCK, SKILLS_VERSION + 1)}\n`)
    const before = tree(root)
    expect((await checkSkills(root)).removals).toEqual([])
    expect(await remove(root)).toMatchObject({ ok: false, error: expect.stringContaining('newer Carbonide') })
    expect(tree(root)).toEqual(before)
  })

  it('leaves equal versions alone, also when someone edited them', async () => {
    const root = project()
    putVersion(root, SKILLS_VERSION)
    const before = tree(root)
    expect(await add(root)).toEqual({ ok: true, changed: [] })
    expect(tree(root)).toEqual(before)
  })
})

describe('a failed write', () => {
  it.each(['writeFileSync', 'renameSync'])('in %s leaves no partial file and says what was added', async (failing) => {
    for (const [index, path] of ALL.entries()) {
      const root = project({ [AGENTS]: '# Mine\n' })
      const before = tree(root)
      disk.before = (changed, operation) => {
        if (operation === failing && changed.startsWith(join(root, path))) {
          throw new Error(`ENOSPC: no space left on device, open '${changed}'`)
        }
      }
      const result = await add(root)
      disk.before = null
      const done = ALL.slice(0, index)
      expect(result).toEqual({
        ok: false,
        changed: done,
        error: `${path} could not be written: ENOSPC: no space left on device. ${
          done.length > 0 ? `These were added: ${done.join(', ')}.` : 'Nothing was added.'
        }`
      })
      const files = Object.keys(tree(root)).filter((name) => lstatSync(join(root, name)).isFile())
      const expected = [...Object.keys(before).filter((name) => lstatSync(join(root, name)).isFile()), ...done]
      expect(files.sort()).toEqual(expected.sort())
      expect(read(root, AGENTS)).toBe('# Mine\n')

      expect(await add(root)).toMatchObject({ ok: true, changed: ALL.slice(index) })
      expect((await remove(root)).ok).toBe(true)
      expect(tree(root)).toEqual(before)
    }
  })

  it('says that the project is gone, and never looks above it', async () => {
    const root = project()
    const { changes } = await checkSkills(root)
    rmSync(root, { recursive: true })
    // On Windows the drive can be gone too, and then the search for a folder that exists would never end.
    disk.resolve = (path) => {
      if (path !== root && !path.startsWith(join(root, '/'))) {
        throw new Error(`Looked at ${path}`)
      }
      return path
    }
    expect(skills.addSkills(root, changes, null)).toEqual({
      ok: false,
      changed: [],
      error: `${SCRIPT} could not be written: ENOENT: no such file or directory. Nothing was added.`
    })
    disk.resolve = null
    expect(existsSync(root)).toBe(false)
  })

  it.each(['Add', 'Remove'])('does not bring back a project that is gone just before %s writes AGENTS.md', async (name) => {
    const root = project({ [AGENTS]: '# Mine\n' })
    const adds = name === 'Add'
    if (!adds) {
      await add(root)
    }
    const { changes, removals } = await checkSkills(root)
    // The override is the last file that is looked at before the first change.
    let started = false
    let gone = false
    disk.resolve = (path) => {
      started ||= path === join(root, 'AGENTS.override.md')
      if (started && !gone && path === join(root, AGENTS)) {
        gone = true
        rmSync(root, { recursive: true, force: true })
      }
      return path
    }
    const result = adds ? skills.addSkills(root, changes, null) : skills.removeSkills(root, removals, null)
    disk.resolve = null
    const changed = adds ? ALL.slice(0, -1) : []
    const done = adds ? `These were added: ${changed.join(', ')}.` : 'Nothing was removed.'
    const error = `${AGENTS} could not be ${adds ? 'written' : 'removed'}: ENOENT: no such file or directory. ${done}`
    expect(result).toEqual({ ok: false, changed, error })
    expect(existsSync(root)).toBe(false)
  })

  // Root may write to every file.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('leaves a write-protected AGENTS.md as it is', async () => {
    const root = project({ [AGENTS]: '# Mine\n' })
    chmodSync(join(root, AGENTS), 0o444)
    const before = tree(root)[AGENTS]
    expect(await add(root)).toMatchObject({
      ok: false,
      changed: ALL.slice(0, -1),
      error: expect.stringContaining(`${AGENTS} could not be written: EACCES`)
    })
    expect(tree(root)[AGENTS]).toBe(before)

    chmodSync(join(root, AGENTS), 0o644)
    expect(await add(root)).toMatchObject({ ok: true })
    chmodSync(join(root, AGENTS), 0o444)
    const withBlock = tree(root)[AGENTS]
    expect(await remove(root)).toMatchObject({
      ok: false,
      changed: [],
      error: expect.stringContaining(`${AGENTS} could not be removed: EACCES`)
    })
    expect(tree(root)[AGENTS]).toBe(withBlock)
  })

  it('removes the folders it made for the file', async () => {
    const root = project()
    const before = tree(root)
    disk.before = (_path, operation) => {
      if (operation === 'writeFileSync') {
        throw new Error('EIO: i/o error')
      }
    }
    expect(await add(root)).toMatchObject({ ok: false, changed: [] })
    expect(tree(root)).toEqual(before)
  })

  it('removes only the folders it made when a folder cannot be made', async () => {
    const root = project()
    mkdirSync(join(root, '.carbon'))
    const before = tree(root)
    let made = 0
    disk.before = (_path, operation) => {
      if (operation === 'mkdirSync' && ++made === 3) {
        throw new Error('ENOSPC: no space left on device')
      }
    }
    expect(await add(root)).toMatchObject({ ok: false, changed: [], error: expect.stringContaining('Nothing was added.') })
    expect(made).toBe(3)
    expect(tree(root)).toEqual(before)
  })

  // Windows keeps only whether a file can be written.
  it.skipIf(process.platform === 'win32')('never lets others read the temporary copy of a private AGENTS.md', async () => {
    const root = project({ [AGENTS]: '# Mine\n' })
    chmodSync(join(root, AGENTS), 0o600)
    const modes: number[] = []
    disk.before = (path, operation) => {
      // The copy already has its content here, and still the mode that it was created with.
      if (operation === 'chmodSync') {
        modes.push(statSync(path).mode & 0o777)
      }
    }
    expect(await add(root)).toMatchObject({ ok: true })
    expect(await remove(root)).toMatchObject({ ok: true })
    expect(modes).toEqual([0o600, 0o600])
    expect(statSync(join(root, AGENTS)).mode & 0o777).toBe(0o600)
  })

  it('still adds, updates and removes on a disk that refuses the mode', async () => {
    const root = project({ [AGENTS]: '# Mine\n' })
    let refusals = 0
    disk.before = (_path, operation) => {
      if (operation === 'chmodSync') {
        refusals += 1
        throw new Error('EPERM: operation not permitted')
      }
    }
    expect(await add(root)).toEqual({ ok: true, changed: ALL })
    expect(refusals).toBe(1)
    expect(read(root, AGENTS)).toBe(`# Mine\n\n${POINTER_BLOCK}\n`)

    putVersion(root, SKILLS_VERSION - 1)
    expect(await add(root)).toEqual({ ok: true, changed: ALL })
    expect(read(root, UPDATE)).toContain(`version: "${SKILLS_VERSION}"`)

    expect(await remove(root)).toEqual({ ok: true, changed: REMOVED })
    expect(read(root, AGENTS)).toBe('# Mine\n')
  })

  it('can remove the script again after that failed, because the update skill is still there', async () => {
    const root = project()
    const before = tree(root)
    await add(root)
    // Without the update skill, nothing would tell that a script with another text is Carbonide's own.
    put(root, SCRIPT, '// older script\n')
    disk.before = (path, operation) => {
      if (operation === 'rmSync' && path.endsWith('briefs.mjs')) {
        throw new Error('EACCES: permission denied')
      }
    }
    expect(await remove(root)).toMatchObject({ ok: false, changed: REMOVED.slice(0, -2) })
    disk.before = null
    expect(await remove(root)).toEqual({ ok: true, changed: [SCRIPT, UPDATE] })
    expect(tree(root)).toEqual(before)
  })

  it('says what was removed when a removal fails', async () => {
    const root = project()
    await add(root)
    disk.before = (path, operation) => {
      if (operation === 'rmSync' && path.endsWith(INITIALIZE)) {
        throw new Error('EPERM: operation not permitted')
      }
    }
    expect(await remove(root)).toEqual({
      ok: false,
      changed: [AGENTS, RULE_FILE],
      error: `${INITIALIZE} could not be removed: EPERM: operation not permitted. These were removed: ${AGENTS}, ${RULE_FILE}.`
    })
  })
})

describe('files that changed after the user saw them', () => {
  const refused = (what: string): SkillsResult => ({
    ok: false,
    changed: [],
    error: `The files changed in the meantime, so nothing was ${what}. Look at them again.`
  })

  it.skipIf(!LINKS)('are not written when AGENTS.md became a link to another file', async () => {
    const root = project()
    const { changes } = await checkSkills(root)
    put(root, 'docs/agents.md', '# Shared\n')
    symlinkSync('docs/agents.md', join(root, AGENTS))
    const before = tree(root)
    expect(skills.addSkills(root, changes, null)).toEqual(refused('added'))
    expect(tree(root)).toEqual(before)
  })

  it('are not written when a file is in the place of a new one', async () => {
    const root = project()
    const { changes } = await checkSkills(root)
    expect(changes[0]).toMatchObject({ path: SCRIPT, action: 'create', hash: null })
    put(root, SCRIPT, '// other script\n')
    const before = tree(root)
    expect(skills.addSkills(root, changes, null)).toEqual(refused('added'))
    expect(tree(root)).toEqual(before)
    expect((await checkSkills(root)).changes[0]).toMatchObject({ path: SCRIPT, action: 'overwrite' })
    expect(await add(root)).toEqual({ ok: true, changed: ALL })
  })

  it.each([
    ['another text', SCRIPT, '// newer script\n'],
    // Both are the same text once they are read as UTF-8.
    ['another byte that is not UTF-8', SCRIPT, '// \xe9\n'],
    ['text around the block', AGENTS, `# Other\n\n${withVersion(POINTER_BLOCK, SKILLS_VERSION - 1)}\n`]
  ])('are not written or removed when one has %s', async (_name, path, text) => {
    const root = project()
    putVersion(root, SKILLS_VERSION - 1)
    writeFileSync(join(root, SCRIPT), '// \xe8\n', 'latin1')
    const { changes, removals } = await checkSkills(root)
    writeFileSync(join(root, path), text, 'latin1')
    const before = tree(root)
    expect(skills.addSkills(root, changes, null)).toEqual(refused('added'))
    expect(skills.removeSkills(root, removals, null)).toEqual(refused('removed'))
    expect(tree(root)).toEqual(before)
  })

  it('are not removed when one more file is there', async () => {
    const root = project()
    await add(root)
    const rule = read(root, RULE_FILE)
    rmSync(join(root, RULE_FILE))
    const { removals } = await checkSkills(root)
    put(root, RULE_FILE, rule)
    const before = tree(root)
    expect(skills.removeSkills(root, removals, null)).toEqual(refused('removed'))
    expect(skills.removeSkills(root, [], null)).toEqual(refused('removed'))
    expect(tree(root)).toEqual(before)
  })

  const DURING = 'it changed in the meantime, so it and the files after it were left alone'

  it.each<[string, string, boolean, string | null]>([
    ['is edited', UPDATE, true, '// edited\n'],
    ['has other text and is edited', AGENTS, true, '# Edited\n'],
    ['is deleted', INITIALIZE, true, null],
    ['is created', INITIALIZE, false, '// created\n']
  ])('stop Add at a file that %s right before its own write', async (_name, path, there, text) => {
    const root = project()
    putVersion(root, SKILLS_VERSION - 1)
    if (!there) {
      rmSync(join(root, path))
    }
    const { changes } = await checkSkills(root)
    const later = ALL.slice(ALL.indexOf(path) + 1)
    const before = later.map((file) => read(root, file))
    disk.before = (changed, operation) => {
      // The host is about to write the new text next to the old file, and swaps them after that.
      if (operation === 'writeFileSync' && changed.startsWith(join(root, path))) {
        if (text === null) {
          rmSync(join(root, path))
        } else {
          writeFileSync(join(root, path), text)
        }
      }
    }
    const result = skills.addSkills(root, changes, null)
    disk.before = null
    const done = ALL.slice(0, ALL.indexOf(path))
    const error = `${path} could not be written: ${DURING}. These were added: ${done.join(', ')}.`
    expect(result).toEqual({ ok: false, changed: done, error })
    expect(existsSync(join(root, path)) ? read(root, path) : null).toBe(text)
    expect(later.map((file) => read(root, file))).toEqual(before)
    expect(Object.keys(tree(root)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it.skipIf(!LINKS)('stop Add when a link to nothing took the place of a new file', async () => {
    const root = project()
    const { changes } = await checkSkills(root)
    disk.before = (changed, operation) => {
      if (operation === 'writeFileSync' && changed.startsWith(join(root, AGENTS))) {
        symlinkSync('missing.md', join(root, AGENTS))
      }
    }
    expect(skills.addSkills(root, changes, null)).toMatchObject({ ok: false, changed: ALL.slice(0, -1) })
    expect(readlinkSync(join(root, AGENTS))).toBe('missing.md')
  })

  it('stop Remove at a file that is edited during the work', async () => {
    const root = project({ [AGENTS]: '# Mine\n' })
    await add(root)
    const { removals } = await checkSkills(root)
    disk.before = (changed, operation) => {
      if (operation === 'rmSync' && changed === join(root, RULE_FILE)) {
        writeFileSync(join(root, INITIALIZE), '// edited\n')
      }
    }
    const done = [AGENTS, RULE_FILE]
    const error = `${INITIALIZE} could not be removed: ${DURING}. These were removed: ${done.join(', ')}.`
    expect(skills.removeSkills(root, removals, null)).toEqual({ ok: false, changed: done, error })
    disk.before = null
    expect(read(root, INITIALIZE)).toBe('// edited\n')
    expect([SCRIPT, UPDATE].filter((path) => !existsSync(join(root, path)))).toEqual([])
  })

  it('stop Remove when AGENTS.md is edited right before the block is taken out', async () => {
    const root = project({ [AGENTS]: '# Mine\n' })
    await add(root)
    const { removals } = await checkSkills(root)
    disk.before = (_changed, operation) => {
      if (operation === 'writeFileSync') {
        writeFileSync(join(root, AGENTS), '# Edited\n')
      }
    }
    const error = `${AGENTS} could not be removed: ${DURING}. Nothing was removed.`
    expect(skills.removeSkills(root, removals, null)).toEqual({ ok: false, changed: [], error })
    expect(read(root, AGENTS)).toBe('# Edited\n')
  })

  it('names what a removal does to each file, and its hash', async () => {
    const root = project()
    await add(root)
    const all = REMOVED.map((path) => ({ path, action: 'delete', hash: hashOf(root, path), differs: false }))
    expect((await checkSkills(root)).removals).toEqual(all)
    writeFileSync(join(root, AGENTS), `# Mine\n\n${POINTER_BLOCK}\n`)
    const [first] = (await checkSkills(root)).removals
    expect(first).toEqual({ path: AGENTS, action: 'edit', hash: hashOf(root, AGENTS), differs: false })
  })

  it('marks each file that a removal deletes although it differs from Carbonide\'s own', async () => {
    const root = project()
    await add(root)
    const differing = async (): Promise<string[]> =>
      (await checkSkills(root)).removals.filter(({ differs }) => differs).map(({ path }) => path)
    for (const path of ALL) {
      writeFileSync(join(root, path), read(root, path).replaceAll('\n', '\r\n'), 'latin1')
    }
    expect(await differing()).toEqual([])
    writeFileSync(join(root, SCRIPT), '// edited\n')
    writeFileSync(join(root, INITIALIZE), `${read(root, INITIALIZE)}More.\n`, 'latin1')
    writeFileSync(join(root, AGENTS), read(root, AGENTS).replace('## Carbonide briefs', '## Briefs'), 'latin1')
    expect(await differing()).toEqual([AGENTS, INITIALIZE, SCRIPT])
  })
})
