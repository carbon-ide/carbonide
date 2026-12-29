import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { canCreateSymlink } from '../host/agent-runs.fixtures'
import { CARBONIDE_DARK, CARBONIDE_LIGHT, writeThemeFile } from '../shared/themes'
import { createThemeFiles, MAX_THEME_BYTES, MAX_THEME_FILES, type ThemeFiles } from './theme-files'
import { createThemeReader } from './themes'

const KELP = '{\n  "author": "me",\n  "name": "Kelp",\n  "type": "dark",\n  "colors": { "text": "#E2EFEA" }\n}\n'

function setup(texts: Record<string, string> = {}): {
  files: ThemeFiles
  folder: string
  changed: ReturnType<typeof vi.fn>
  text: (name: string) => string
} {
  const folder = join(mkdtempSync(join(tmpdir(), 'carbonide-theme-files-')), 'themes')
  mkdirSync(folder)
  for (const [name, text] of Object.entries(texts)) {
    writeFileSync(join(folder, name), text)
  }
  const read = createThemeReader(folder)
  const changed = vi.fn()
  return {
    folder,
    changed,
    files: createThemeFiles({ folder, themes: () => read().themes, changed }),
    text: (name) => readFileSync(join(folder, name), 'utf8')
  }
}

describe('new themes', () => {
  it('copies all colors of the theme and extends it', () => {
    const { files, changed, text } = setup()
    expect(files.create(CARBONIDE_DARK)).toEqual({ ok: true, id: 'carbonide-dark-copy' })
    expect(files.create(CARBONIDE_DARK)).toEqual({ ok: true, id: 'carbonide-dark-copy-2' })
    expect(changed).toHaveBeenCalledTimes(2)
    expect(text('carbonide-dark-copy-2.json')).toBe(
      writeThemeFile({ ...CARBONIDE_DARK, name: 'Carbonide Dark copy 2', extends: 'carbonide-dark' })
    )
  })

  it('makes a copy of an own theme that works without the original', () => {
    const { files, folder } = setup({ 'kelp.json': KELP })
    const kelp = createThemeReader(folder)().themes.find(({ id }) => id === 'kelp')!
    expect(files.create(kelp)).toEqual({ ok: true, id: 'kelp-copy' })
    rmSync(join(folder, 'kelp.json'))
    // A new reader has no last colors, like the app after a restart.
    const { themes, problems } = createThemeReader(folder)()
    expect(problems).toEqual([])
    expect(themes.find(({ id }) => id === 'kelp-copy')?.colors).toEqual(kelp.colors)
  })

  it('copies and shares the terminal colors, also those of the base', () => {
    const base = '{"name":"Base","type":"dark","colors":{},"terminal":{"ansiRed":"#FF0000","ansiBlue":"#0000FF"}}'
    const deep = '{"name":"Deep","type":"dark","extends":"base","colors":{},"terminal":{"ansiBlue":"#1111FF"}}'
    const { files, folder, text } = setup({ 'base.json': base, 'deep.json': deep })
    const terminal = { ansiRed: '#FF0000', ansiBlue: '#1111FF' }
    const theme = createThemeReader(folder)().themes.find(({ id }) => id === 'deep')!
    expect(files.create(theme)).toEqual({ ok: true, id: 'deep-copy' })
    expect(JSON.parse(text('deep-copy.json'))).toMatchObject({ extends: 'carbonide-dark', terminal })
    const shared = files.shared('deep')
    expect(shared.ok && JSON.parse(shared.text)).toMatchObject({ extends: 'carbonide-dark', terminal })
  })

  it.each([
    ['../../evil', 'evil.json'],
    ['CON', 'con-theme.json'],
    ['Größe 1!', 'größe-1.json'],
    ['✨', 'my-theme.json'],
    ['Graphite', 'graphite-2.json'],
    ['KELP', 'kelp-2.json']
  ])('names the file of "%s" safely', (name, fileName) => {
    const { files, folder } = setup({ 'Kelp.json': KELP })
    expect(files.add({ name, type: 'dark', extends: 'carbonide-dark', colors: {} }).ok).toBe(true)
    expect(readdirSync(folder)).toContain(fileName)
  })

  it('does not cut a character of a long name in half', () => {
    const { files } = setup()
    const name = `${'a'.repeat(59)}\u{10428}b`
    const made = files.add({ name, type: 'dark', extends: 'carbonide-dark', colors: {} })
    expect(made).toEqual({ ok: true, id: `${'a'.repeat(59)}\u{10428}` })
    expect(made.ok && files.read(made.id)).toMatchObject({ ok: true })
  })

  it('stops at the number of files that are read', () => {
    const many = Object.fromEntries(Array.from({ length: MAX_THEME_FILES }, (_, index) => [`t${index}.json`, KELP]))
    expect(setup(many).files.create(CARBONIDE_LIGHT)).toMatchObject({ ok: false })
  })
})

describe('changes of a theme file', () => {
  it('saves the text as it is, and leaves no other file behind', () => {
    const { files, folder, text, changed } = setup({ 'kelp.json': KELP })
    const next = KELP.replace('#E2EFEA', '#ABCDEF')
    expect(files.save('kelp', next, KELP)).toEqual({ ok: true, text: next, path: join(folder, 'kelp.json') })
    expect(text('kelp.json')).toBe(next)
    expect(readdirSync(folder)).toEqual(['kelp.json'])
    expect(changed).toHaveBeenCalledOnce()
  })

  it('saves a whole text, but not over one that another app wrote', () => {
    const { files, folder, text } = setup({ 'kelp.json': KELP })
    const mine = KELP.replace('Kelp', 'Mine')
    expect(files.save('kelp', mine, KELP)).toMatchObject({ ok: true, text: mine })
    const theirs = KELP.replace('Kelp', 'Theirs')
    writeFileSync(join(folder, 'kelp.json'), theirs)
    expect(files.save('kelp', KELP, mine)).toEqual({
      ok: false,
      error: 'kelp.json was changed by another app.',
      current: theirs
    })
    expect(text('kelp.json')).toBe(theirs)
  })

  it('does not save what is no theme, or is too large', () => {
    const { files, text } = setup({ 'kelp.json': KELP })
    expect(files.save('kelp', KELP.replace('#E2EFEA', 'red'), KELP)).toMatchObject({
      error: expect.stringContaining('"text" must be a hex color') as string
    })
    expect(files.save('kelp', KELP + ' '.repeat(MAX_THEME_BYTES), KELP)).toMatchObject({ ok: false })
    expect(text('kelp.json')).toBe(KELP)
  })

  it('does not save a theme whose base is missing or leads back to it', () => {
    const extending = (base: string): string => KELP.replace('"type"', `"extends": "${base}",\n  "type"`)
    const { files, text } = setup({ 'kelp.json': KELP, 'deep.json': extending('kelp'), 'own.json': KELP })
    expect(files.save('kelp', extending('gone'), KELP)).toMatchObject({
      error: 'kelp.json: "extends" names "gone", but there is no working theme with that name.'
    })
    expect(files.save('kelp', extending('deep'), KELP)).toMatchObject({
      error: 'kelp.json: "extends" leads back to "kelp", so the theme has no base.'
    })
    expect(text('kelp.json')).toBe(KELP)
    expect(files.save('kelp', extending('own'), KELP)).toMatchObject({ ok: true })
  })

  it('does not save a theme whose base was deleted, also when it extended that base before', () => {
    const deep = KELP.replace('"type"', '"extends": "kelp",\n  "type"')
    const { files, folder, text } = setup({ 'kelp.json': KELP, 'deep.json': deep })
    rmSync(join(folder, 'kelp.json'))
    expect(files.save('deep', deep.replace('#E2EFEA', '#ABCDEF'), deep)).toMatchObject({
      error: 'deep.json: "extends" names "kelp", but there is no working theme with that name.'
    })
    expect(text('deep.json')).toBe(deep)
  })

  it.each([
    ['a wrong color', KELP.replace('#E2EFEA', 'red')],
    ['no valid JSON', '{'],
    ['a wrong extends', KELP.replace('"type"', '"extends": "carbonide-drak",\n  "type"')],
    ['itself as its base', KELP.replace('"type"', '"extends": "kelp",\n  "type"')]
  ])('saves a theme whose base has %s', (_, broken) => {
    const deep = KELP.replace('"type"', '"extends": "kelp",\n  "type"')
    const { files, text } = setup({ 'kelp.json': broken, 'deep.json': deep })
    const recolored = deep.replace('#E2EFEA', '#ABCDEF')
    expect(files.save('deep', recolored, deep)).toMatchObject({ ok: true })
    expect(text('deep.json')).toBe(recolored)
  })

  it('refuses built-in themes, other paths and files that are gone', () => {
    const { files, folder } = setup({ 'kelp.json': KELP })
    writeFileSync(join(folder, '..', 'outside.json'), KELP)
    for (const id of ['graphite', 'Carbonide-Dark', '../outside', join(folder, 'kelp'), 'gone', '']) {
      expect(files.read(id).ok, id).toBe(false)
      expect(files.save(id, KELP, KELP).ok, id).toBe(false)
    }
    rmSync(folder, { recursive: true })
    expect(files.read('kelp')).toEqual({ ok: false, error: 'kelp.json is not in the themes folder any more.' })
  })

  it.runIf(canCreateSymlink())('does not write through a link that leads out of the folder', () => {
    const { files, folder } = setup()
    const outside = join(folder, '..', 'outside.json')
    writeFileSync(outside, KELP)
    symlinkSync(outside, join(folder, 'out.json'))
    expect(files.save('out', KELP.replace('Kelp', 'Changed'), KELP).ok).toBe(false)
    expect(readFileSync(outside, 'utf8')).toBe(KELP)
  })
})

describe('sharing', () => {
  it('gives the file as it is when it needs no other file', () => {
    expect(setup({ 'kelp.json': KELP }).files.shared('kelp')).toMatchObject({ ok: true, text: KELP })
  })

  it('fills in the colors of another file, so the copy works alone', () => {
    const deep = '{"name":"Deep","type":"dark","extends":"kelp","colors":{"border":"#111111"},"note":1}'
    const { files, text } = setup({ 'kelp.json': KELP, 'deep.json': deep })
    const shared = files.shared('deep')
    expect(shared.ok && JSON.parse(shared.text)).toMatchObject({
      extends: 'carbonide-dark',
      note: 1,
      colors: { border: '#111111', text: '#E2EFEA' }
    })
    expect(text('deep.json')).toBe(deep)
  })

  it('says why a copy cannot be made, or would be too large to read', () => {
    const start = '{"name":"Deep","type":"dark","extends":"kelp","note":'
    const { files } = setup({
      'kelp.json': KELP,
      'nested.json': `${start}${'['.repeat(101)}${']'.repeat(101)}}`,
      'large.json': `${start}"${'x'.repeat(MAX_THEME_BYTES - start.length - 3)}"}`
    })
    expect(files.shared('nested')).toMatchObject({ error: expect.stringContaining('cannot be filled in') as string })
    expect(files.shared('large')).toMatchObject({ error: expect.stringContaining('larger than 64 KB') as string })
  })
})
