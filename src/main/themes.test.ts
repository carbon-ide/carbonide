import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canCreateSymlink } from '../host/agent-runs.fixtures'
import {
  BUILT_IN_THEMES,
  CARBONIDE_DARK,
  parseThemeSettings,
  type ThemeMode,
  type ThemeState
} from '../shared/themes'
import { readSettings, settingsPath, updateSettings } from './persist'
import { MAX_THEME_BYTES } from './theme-files'
import { createThemeReader, createThemes, themesFolder, type SystemTheme, type Themes } from './themes'

vi.mock('../host/contained-file', async (original) => {
  const real = await original<typeof import('../host/contained-file')>()
  return {
    ...real,
    readContainedFile: (...args: Parameters<typeof real.readContainedFile>) => {
      if (args[1].endsWith('fails.json')) {
        throw new Error('EIO')
      }
      return real.readContainedFile(...args)
    }
  }
})

const KELP = { name: 'Kelp', type: 'dark', colors: { text: '#E2EFEA' } }

const open: Themes[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((themes) => themes.close()))
})

function userFolder(files: Record<string, unknown> = {}): { dir: string; save: (name: string, value: unknown) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'carbonide-themes-'))
  mkdirSync(themesFolder(dir))
  const save = (name: string, value: unknown): void =>
    writeFileSync(join(themesFolder(dir), name), typeof value === 'string' ? value : JSON.stringify(value))
  for (const [name, value] of Object.entries(files)) {
    save(name, value)
  }
  return { dir, save }
}

/** Behaves like Electron's `nativeTheme`: a fixed source wins over the computer. */
class FakeSystem implements SystemTheme {
  private source: ThemeMode = 'system'
  private listeners: Array<() => void> = []
  constructor(private computerIsDark: boolean) {}
  get themeSource(): ThemeMode {
    return this.source
  }
  set themeSource(source: ThemeMode) {
    this.source = source
    this.listeners.forEach((listener) => listener())
  }
  get shouldUseDarkColors(): boolean {
    return this.source === 'system' ? this.computerIsDark : this.source === 'dark'
  }
  on(_event: 'updated', listener: () => void): void {
    this.listeners.push(listener)
  }
  changeComputer(dark: boolean): void {
    this.computerIsDark = dark
    this.listeners.forEach((listener) => listener())
  }
}

function start(dir: string, system = new FakeSystem(true)): {
  themes: Themes
  system: FakeSystem
  onChange: ReturnType<typeof vi.fn<(state: ThemeState) => void>>
} {
  const onChange = vi.fn<(state: ThemeState) => void>()
  const themes = createThemes({ userDataDir: dir, system, onChange })
  open.push(themes)
  return { themes, system, onChange }
}

describe('createThemeReader', () => {
  it('finds the themes of the folder next to the built-in ones', () => {
    const { dir } = userFolder({ 'kelp.json': KELP, 'notes.txt': 'no theme', '.hidden.json': '{' })
    const { themes, problems } = createThemeReader(themesFolder(dir))()
    expect(problems).toEqual([])
    expect(themes.map(({ id }) => id)).toEqual([...BUILT_IN_THEMES.map(({ id }) => id), 'kelp'])
    expect(themes.at(-1)?.colors).toEqual({ ...CARBONIDE_DARK.colors, text: '#e2efea' })
  })

  it('keeps the last working colors of a broken file, and names the file and the value', () => {
    const { dir, save } = userFolder({ 'kelp.json': KELP })
    const read = createThemeReader(themesFolder(dir))
    const working = read().themes.at(-1)
    for (const [broken, words] of [
      [{ ...KELP, colors: { text: 'url(x)' } }, 'kelp.json: "text" must be a hex color such as "#1F4A3B", not "url(x)".'],
      ['{ "name"', 'kelp.json: this is not valid JSON'],
      [{ ...KELP, extends: 'gone' }, 'kelp.json: "extends" names "gone"'],
      ['x'.repeat(MAX_THEME_BYTES + 1), 'kelp.json: the file is larger than 64 KB.']
    ] as const) {
      save('kelp.json', broken)
      const { themes, problems } = read()
      expect(themes.at(-1)).toEqual(working)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain(words)
      expect(problems[0]).toContain('The last working colors stay.')
    }
    save('kelp.json', { ...KELP, name: 'Kelp 2' })
    expect(read()).toMatchObject({ problems: [] })
    rmSync(join(themesFolder(dir), 'kelp.json'))
    expect(read().themes).toEqual(BUILT_IN_THEMES)
  })

  describe('with a theme that extends another file', () => {
    const DEEP = { name: 'Deep', type: 'dark', extends: 'kelp', colors: { border: '#111111' } }

    it.each([
      ['a wrong "extends"', { ...KELP, extends: 'carbonide-drak' }, 'kelp.json: "extends" names "carbonide-drak"'],
      ['a circle', { ...KELP, extends: 'kelp' }, 'kelp.json: "extends" leads back to "kelp"'],
      ['a wrong color', { ...KELP, colors: { text: 'red' } }, 'kelp.json: "text" must be a hex color']
    ])('keeps it up to date while its base has %s, and names only the base', (_what, broken, words) => {
      const { dir, save } = userFolder({ 'kelp.json': KELP, 'deep.json': DEEP })
      const read = createThemeReader(themesFolder(dir))
      const colors = (id: string): unknown => read().themes.find((theme) => theme.id === id)?.colors
      read()
      save('kelp.json', broken)
      expect(read().problems).toEqual([expect.stringContaining(words)])
      save('deep.json', { ...DEEP, colors: { border: '#222222' } })
      expect(colors('deep')).toMatchObject({ border: '#222222', text: '#e2efea' })
      expect(colors('kelp')).toMatchObject({ text: '#e2efea' })
      save('kelp.json', { ...KELP, colors: { text: '#333333' } })
      expect(read().problems).toEqual([])
      expect(colors('deep')).toMatchObject({ border: '#222222', text: '#333333' })
    })

    it.each([
      ['invalid', { ...DEEP, colors: { border: 'red' } }],
      ['too large', 'x'.repeat(MAX_THEME_BYTES + 1)],
      ['unreadable', null]
    ])('keeps the colors it last showed while it is %s, also when its base changes', (_what, broken) => {
      const { dir, save } = userFolder({ 'kelp.json': KELP, 'deep.json': DEEP })
      const read = createThemeReader(themesFolder(dir))
      const deep = (): unknown => read().themes.find(({ id }) => id === 'deep')
      const working = deep()
      const path = join(themesFolder(dir), 'deep.json')
      if (broken === null) {
        // A folder in the place of the file cannot be read as one.
        rmSync(path)
        mkdirSync(path)
      } else {
        save('deep.json', broken)
      }
      expect(deep()).toEqual(working)
      for (const text of ['#333333', '#444444']) {
        save('kelp.json', { ...KELP, colors: { text } })
        expect(deep()).toEqual(working)
      }
      expect(read().problems).toEqual([expect.stringMatching(/^deep\.json: .* The last working colors stay\.$/)])

      rmSync(path, { recursive: true })
      save('deep.json', DEEP)
      expect(deep()).toMatchObject({ colors: { border: '#111111', text: '#444444' } })
    })

    it('keeps its last colors when the base is deleted, and names it', () => {
      const { dir } = userFolder({ 'kelp.json': KELP, 'deep.json': DEEP })
      const read = createThemeReader(themesFolder(dir))
      const working = read().themes.filter(({ id }) => id !== 'kelp')
      rmSync(join(themesFolder(dir), 'kelp.json'))
      expect(read()).toEqual({
        themes: working,
        problems: [
          'deep.json: "extends" names "kelp", but there is no working theme with that name. The last working colors stay.'
        ]
      })
    })

    it('names every file of a circle, but not one that only leads into it', () => {
      const top = { ...DEEP, extends: 'deep' }
      const { dir, save } = userFolder({ 'kelp.json': KELP, 'deep.json': DEEP, 'top.json': top })
      const read = createThemeReader(themesFolder(dir))
      const working = read().themes
      save('kelp.json', { ...KELP, extends: 'deep' })
      const { themes, problems } = read()
      expect(themes).toEqual(working)
      expect(problems).toEqual([
        expect.stringMatching(/^deep\.json: "extends" leads back to "deep"/),
        expect.stringMatching(/^kelp\.json: "extends" leads back to "kelp"/)
      ])
    })

    it('names both files when the base never worked', () => {
      const { dir } = userFolder({ 'kelp.json': { ...KELP, extends: 'gone' }, 'deep.json': DEEP })
      expect(createThemeReader(themesFolder(dir))()).toEqual({
        themes: BUILT_IN_THEMES,
        problems: [
          'kelp.json: "extends" names "gone", but there is no working theme with that name.',
          'deep.json: "extends" names "kelp", but there is no working theme with that name.'
        ]
      })
    })
  })

  it('leaves out a file that never worked, and one with the name of a built-in theme', () => {
    const { dir } = userFolder({ 'bad.json': '[]', 'Graphite.json': KELP })
    const { themes, problems } = createThemeReader(themesFolder(dir))()
    expect(themes).toEqual(BUILT_IN_THEMES)
    expect(problems).toEqual([
      'Graphite.json: a theme of Carbonide already has this name. Rename the file.',
      'bad.json: a theme must be a JSON object in { }.'
    ])
  })

  it('offers only themes that can be saved as the choice, and names the other files', () => {
    const { dir } = userFolder({
      'a\u200Db.json': KELP,
      [`${'x'.repeat(101)}.json`]: KELP,
      [`${'y'.repeat(100)}.json`]: KELP,
      'Größe 1.json': KELP
    })
    const { themes, problems } = createThemeReader(themesFolder(dir))()
    const ids = themes.slice(BUILT_IN_THEMES.length).map(({ id }) => id)
    expect(ids).toEqual(['Größe 1', 'y'.repeat(100)])
    for (const id of ids) {
      expect(parseThemeSettings({ dark: id })).toEqual({ dark: id })
    }
    expect(problems).toEqual([
      expect.stringMatching(/^"a\uFFFDb\.json": the file name must have 1 to 100 characters/),
      expect.stringMatching(/^"x{59}…: the file name must have 1 to 100 characters/)
    ])
  })

  it.each([
    ['name', (nested: string) => `{"name":${nested},"type":"dark"}`],
    ['colors', (nested: string) => `{"name":"Deep","type":"dark","colors":${nested}}`],
    ['text', (nested: string) => `{"name":"Deep","type":"dark","colors":{"text":${nested}}}`]
  ])('starts with thousands of nested brackets in "%s", and reads the other files', (value, textWith) => {
    const { dir } = userFolder({
      'deep.json': textWith('['.repeat(30_000) + ']'.repeat(30_000)),
      'kelp.json': KELP
    })
    const state = start(dir).themes.state()
    expect(state.themes.at(-1)?.id).toBe('kelp')
    expect(state.problems).toEqual([
      expect.stringMatching(new RegExp(`^deep\\.json: "${value}" must be .*, not a value that is nested too deeply\\.$`))
    ])
  })

  it('reports a file that fails in an unexpected way, and reads the other files', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { dir } = userFolder({ 'fails.json': KELP, 'kelp.json': KELP })
    const { themes, problems } = createThemeReader(themesFolder(dir))()
    expect(themes.at(-1)?.id).toBe('kelp')
    expect(problems).toEqual(['fails.json: the file cannot be read.'])
    expect(logged).toHaveBeenCalledOnce()
    logged.mockRestore()
  })

  it('has only the built-in themes without a folder', () => {
    expect(createThemeReader('/does/not/exist')()).toEqual({ themes: BUILT_IN_THEMES, problems: [] })
  })

  it.runIf(canCreateSymlink())('does not follow a link out of the folder', () => {
    const { dir } = userFolder({ 'kelp.json': KELP })
    writeFileSync(join(dir, 'outside.json'), JSON.stringify(KELP))
    symlinkSync(join(dir, 'outside.json'), join(themesFolder(dir), 'out.json'))
    symlinkSync(join(themesFolder(dir), 'kelp.json'), join(themesFolder(dir), 'same.json'))
    const { themes, problems } = createThemeReader(themesFolder(dir))()
    expect(themes.slice(BUILT_IN_THEMES.length).map(({ id }) => id)).toEqual(['kelp', 'same'])
    expect(problems).toEqual([
      'out.json: the file cannot be read, or it is a link that leads out of the themes folder.'
    ])
  })
})

describe('createThemes', () => {
  it('follows the computer while the app is open', () => {
    const { dir } = userFolder()
    const { themes, system, onChange } = start(dir, new FakeSystem(false))
    expect(themes.state().active.id).toBe('monochrome-light')
    system.changeComputer(true)
    expect(themes.state().active.id).toBe('monochrome-dark')
    expect(onChange).toHaveBeenCalledOnce()
    expect(onChange.mock.lastCall?.[0].active.id).toBe('monochrome-dark')
    system.changeComputer(true)
    expect(onChange).toHaveBeenCalledOnce()
  })

  it('shows the saved choice, whatever the computer says', () => {
    const { dir } = userFolder({ 'kelp.json': KELP })
    const { themes, system, onChange } = start(dir, new FakeSystem(false))
    updateSettings(dir, { theme: { mode: 'dark', dark: 'kelp' } })
    themes.settingsChanged()
    expect(system.themeSource).toBe('dark')
    expect(themes.state().active.name).toBe('Kelp')
    expect(onChange.mock.lastCall?.[0].active.name).toBe('Kelp')
    system.changeComputer(true)
    system.changeComputer(false)
    expect(themes.state().active.name).toBe('Kelp')
    updateSettings(dir, { theme: { mode: 'system' } })
    themes.settingsChanged()
    expect(themes.state().active.id).toBe('monochrome-light')
  })

  it('starts with the right mode, so the window opens in its color', () => {
    const { dir } = userFolder()
    updateSettings(dir, { theme: { mode: 'light', light: 'docs' } })
    const { themes, system } = start(dir, new FakeSystem(true))
    expect(system.themeSource).toBe('light')
    expect(themes.state().active.id).toBe('docs')
  })

  it('shows the default theme when the chosen one is gone or has the other type', () => {
    const { dir } = userFolder({ 'kelp.json': KELP })
    updateSettings(dir, { theme: { mode: 'light', light: 'kelp' } })
    const { themes } = start(dir)
    expect(themes.state().active.id).toBe('monochrome-light')
    expect(themes.state().problems).toEqual([
      'There is no working light theme "kelp", so Monochrome Light is shown.'
    ])
  })

  it.each(['graphite', 'docs'])('turns the older saved value %s into System with the default themes', (theme) => {
    const { dir } = userFolder()
    writeFileSync(settingsPath(dir), JSON.stringify({ theme, lastProjectPath: '/tmp/one' }))
    expect(readSettings(dir)).toMatchObject({
      theme: { mode: 'system', light: 'monochrome-light', dark: 'monochrome-dark' },
      lastProjectPath: '/tmp/one'
    })
    expect(start(dir, new FakeSystem(false)).themes.state().active.id).toBe('monochrome-light')
  })

  it('updates the open app when a theme file is saved, broken, replaced and deleted', async () => {
    const { dir, save } = userFolder()
    updateSettings(dir, { theme: { dark: 'kelp' } })
    const { themes, onChange } = start(dir)
    await themes.watching
    const text = (): string | undefined => onChange.mock.lastCall?.[0].active.colors.text
    const wait = { timeout: 5000 }

    save('kelp.json', KELP)
    await vi.waitFor(() => expect(text()).toBe('#e2efea'), wait)
    save('kelp.json', { ...KELP, colors: { text: '#ABCDEF' } })
    await vi.waitFor(() => expect(text()).toBe('#abcdef'), wait)

    save('kelp.json', { ...KELP, colors: { text: 'red' } })
    await vi.waitFor(() => expect(themes.state().problems[0]).toContain('not "red"'), wait)
    expect(text()).toBe('#abcdef')

    // Many editors save by replacing the file.
    writeFileSync(join(dir, 'new'), JSON.stringify({ ...KELP, colors: { text: '#123456' } }))
    renameSync(join(dir, 'new'), join(themesFolder(dir), 'kelp.json'))
    await vi.waitFor(() => expect(text()).toBe('#123456'), wait)

    rmSync(join(themesFolder(dir), 'kelp.json'))
    await vi.waitFor(() => expect(themes.state().active.id).toBe('monochrome-dark'), wait)
  })

  it('says that the folder is watched also when its first watch was replaced before it was ready', async () => {
    const { dir, save } = userFolder()
    const { themes } = start(dir)
    themes.restoreFolder()
    await themes.watching
    save('kelp.json', KELP)
    await vi.waitFor(() => expect(themes.state().themes.map(({ name }) => name)).toContain('Kelp'), { timeout: 5000 })
  })

  it.each([
    ['at once', false],
    ['later', true]
  ])('sees the files of a themes folder that something else deleted and made again %s', async (_, later) => {
    const { dir, save } = userFolder({ 'old.json': { ...KELP, name: 'Old' } })
    const { themes } = start(dir)
    await themes.watching
    const names = (): string[] => themes.state().themes.map(({ name }) => name)
    const wait = { timeout: 5000 }

    rmSync(themesFolder(dir), { recursive: true })
    if (later) {
      await vi.waitFor(() => expect(names()).not.toContain('Old'), wait)
    }
    mkdirSync(themesFolder(dir))
    save('kelp.json', KELP)
    await vi.waitFor(() => expect(names()).toContain('Kelp'), wait)
    save('kelp.json', { ...KELP, name: 'Kelp two' })
    await vi.waitFor(() => expect(names()).toContain('Kelp two'), wait)
  })
})
