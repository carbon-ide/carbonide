import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canCreateSymlink } from '../host/agent-runs.fixtures'
import { CARBONIDE_DARK, parseThemeFile, writeThemeFile } from '../shared/themes'
import { chosenVsCodeTheme, convertVsCodeTheme, createVsCodeThemes, extensionFolders, type Converted } from './vscode-themes'

function folderWith(files: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-vscode-'))
  for (const [name, value] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), typeof value === 'string' ? value : JSON.stringify(value))
  }
  return root
}

function convert(files: Record<string, unknown>, name = 'theme.json'): Converted {
  const root = folderWith(files)
  return convertVsCodeTheme({ root, path: join(root, name) })
}

function converted(files: Record<string, unknown>, name?: string): Converted & { ok: true } {
  const result = convert(files, name)
  if (!result.ok) {
    throw new Error(result.error)
  }
  return result
}

describe('convertVsCodeTheme', () => {
  it('reads comments and commas at the end, and matches colors and code', () => {
    const { theme, matched, notes } = converted({
      'theme.json': `{
        // The name
        "name": "Nord", /* more */
        "type": "dark",
        "colors": { "editor.background": "#2E3440", "editor.foreground": "#d8dee9", "unknown.color": "#fff", },
        "tokenColors": [
          { "settings": { "foreground": "#000000" } },
          { "scope": "keyword, storage.type", "settings": { "foreground": "#81A1C1" } },
          { "scope": ["string"], "settings": { "foreground": "#A3BE8C" } },
          { "scope": ["entity.name.function"], "settings": { "foreground": "#88C0D0" } },
          { "scope": "source.js string", "settings": { "foreground": "#ffffff" } },
        ],
      }`
    })
    expect(notes).toEqual([])
    expect(theme).toEqual({
      name: 'Nord',
      type: 'dark',
      extends: 'carbonide-dark',
      source: 'vscode',
      colors: {
        'panel.background': '#2e3440',
        'map.background': '#2e3440',
        'card.background': '#2e3440',
        text: '#d8dee9',
        keyword: '#81a1c1',
        string: '#a3be8c',
        function: '#88c0d0'
      }
    })
    expect(matched).toBe(7)
    expect(parseThemeFile(writeThemeFile(theme), 'nord.json')).toMatchObject({ ok: true, notes: [] })
  })

  it('reads an included file first, so the own values win', () => {
    const { theme } = converted(
      {
        'themes/main.json': {
          include: '../base/dark.json',
          colors: { 'editor.foreground': '#111111' },
          tokenColors: [{ scope: 'keyword', settings: { foreground: '#222222' } }]
        },
        'base/dark.json': {
          type: 'light',
          colors: { 'editor.foreground': '#999999', 'editor.background': '#fafafa' },
          tokenColors: [{ scope: ['keyword', 'string'], settings: { foreground: '#888888' } }]
        }
      },
      'themes/main.json'
    )
    expect(theme).toMatchObject({
      type: 'light',
      extends: 'carbonide-light',
      colors: { text: '#111111', 'panel.background': '#fafafa', keyword: '#222222', string: '#888888' }
    })
  })

  it.each([
    ['../outside.json', 'outside.json is outside the folder of the theme'],
    ['/etc/hostname', 'hostname is outside the folder of the theme'],
    ['./gone.json', 'gone.json was not found.'],
    ['./broken.json', 'broken.json: this is not valid JSON, see line 2.'],
    ['./main.json', 'main.json includes itself.']
  ])('leaves out the include %s, and says why', (include, note) => {
    const root = folderWith({
      'outside.json': { colors: { 'editor.foreground': '#ff0000' } },
      'extension/broken.json': '{\n"colors": oops }',
      'extension/main.json': { include, colors: { 'editor.background': '#101010' } }
    })
    const source = { root: join(root, 'extension'), path: join(root, 'extension', 'main.json') }
    const result = convertVsCodeTheme(source)
    expect(result).toMatchObject({ ok: true, notes: [expect.stringContaining(note)] })
    expect(result.ok && result.theme.colors.text).toBeUndefined()
  })

  it.each([
    ['a list', [{ scope: 'keyword', settings: { foreground: '#81A1C1' } }]],
    ['an object', { tokenColors: [{ scope: 'keyword', settings: { foreground: '#81A1C1' } }] }]
  ])('reads the colors of code from another file with %s', (_what, tokens) => {
    const { theme, notes } = converted(
      {
        'themes/main.json': { tokenColors: '../code/tokens.json', colors: { 'editor.background': '#101010' } },
        'code/tokens.json': tokens
      },
      'themes/main.json'
    )
    expect(theme.colors.keyword).toBe('#81a1c1')
    expect(notes).toEqual([])
  })

  it.each([
    ['../outside.json', 'outside.json is outside the folder of the theme'],
    ['./gone.json', 'gone.json was not found.'],
    ['./code.tmTheme', 'code.tmTheme has another format than JSON, so its colors were not read.']
  ])('leaves out the colors of code in %s, and says why', (tokenColors, note) => {
    const rules = [{ scope: 'keyword', settings: { foreground: '#ff0000' } }]
    const root = folderWith({
      'outside.json': rules,
      'extension/code.tmTheme': rules,
      'extension/main.json': { tokenColors, colors: { 'editor.background': '#101010' } }
    })
    const result = convertVsCodeTheme({ root: join(root, 'extension'), path: join(root, 'extension', 'main.json') })
    expect(result).toMatchObject({ ok: true, notes: [expect.stringContaining(note)] })
    expect(result.ok && result.theme.colors.keyword).toBeUndefined()
  })

  it.runIf(canCreateSymlink())('does not follow a link out of the folder', () => {
    const root = folderWith({
      'outside.json': { colors: { 'editor.foreground': '#ff0000' } },
      'extension/main.json': { include: './link.json', colors: { 'editor.background': '#101010' } }
    })
    symlinkSync(join(root, 'outside.json'), join(root, 'extension', 'link.json'))
    const result = convertVsCodeTheme({ root: join(root, 'extension'), path: join(root, 'extension', 'main.json') })
    expect(result).toMatchObject({ ok: true, matched: 3, notes: [expect.stringContaining('leads out of the folder')] })
  })

  it('takes the next name for a missing or invisible color, and mixes a see-through one', () => {
    const { theme } = converted({
      'theme.json': {
        colors: {
          'editor.background': '#000',
          'panel.border': '#ffffff00',
          'sideBar.border': '#ffffff80',
          'editorIndentGuide.background1': 'default',
          'editorIndentGuide.background': '#333'
        }
      }
    })
    expect(theme.colors).toMatchObject({ border: '#808080', 'map.grid': '#333333' })
    expect(theme.name).toBe('theme')
  })

  it('mixes a see-through editor background only once', () => {
    const { theme } = converted({ 'theme.json': { type: 'dark', colors: { 'editor.background': '#00000080' } } })
    expect(theme.colors).toEqual({
      'panel.background': '#0c0f14',
      'map.background': '#0c0f14',
      'card.background': '#0c0f14'
    })
  })

  it.each([
    ['broken JSON', '{ "colors": ', 'this is not valid JSON'],
    ['a list', '[]', 'is not a VS Code theme'],
    ['no colors', '{"name":"x"}', 'has no colors of a VS Code theme'],
    ['wrong values', '{"colors":{"editor.background":7},"tokenColors":[null,{"scope":3}]}', 'has no colors'],
    ['deep nesting', '['.repeat(50_000), 'this is not valid JSON']
  ])('refuses %s in plain words', (_what, text, words) => {
    expect(convert({ 'theme.json': text })).toEqual({ ok: false, error: expect.stringContaining(words) })
  })
})

describe('createVsCodeThemes', () => {
  const extension = (fields: object): object => ({ name: 'nord', publisher: 'p', engines: { vscode: '*' }, ...fields })

  it('lists the themes of the installed extensions, and finds their files by key', () => {
    const extensions = folderWith({
      '.obsolete': { 'old-1.0': true },
      'old-1.0/package.json': extension({ contributes: { themes: [{ label: 'Old', path: './a.json' }] } }),
      'broken-1/package.json': '{',
      'nord-1.0/package.json': extension({ contributes: { themes: [{ label: 'Nord', path: './old.json' }] } }),
      'nord-2.0/package.json': extension({
        displayName: '%name%',
        contributes: {
          themes: [
            { label: 'Nord', uiTheme: 'vs-dark', path: './themes/nord.json' },
            { label: '%light%', uiTheme: 'vs', path: './themes/light.json' },
            { label: 'Outside', path: '../../secret.json' },
            { label: 'Other format', path: './x.tmTheme' }
          ]
        }
      }),
      'nord-2.0/package.nls.json': { name: 'Nord themes', light: { message: 'A light one' } },
      'nord-2.0/themes/nord.json': { colors: { 'editor.background': '#2E3440' } }
    })
    const themes = createVsCodeThemes([join(extensions, 'missing'), extensions])
    const list = themes.list()
    expect(list.map(({ key: _key, ...theme }) => theme)).toEqual([
      { name: 'A light one', type: 'light', extension: 'Nord themes' },
      { name: 'Nord', type: 'dark', extension: 'Nord themes' }
    ])
    const source = themes.find(list[1]?.key ?? '')
    expect(source?.path).toBe(join(extensions, 'nord-2.0', 'themes', 'nord.json'))
    expect(source && convertVsCodeTheme(source)).toMatchObject({ ok: true, theme: { name: 'Nord' } })
    expect(themes.find('nord')).toBeUndefined()
  })

  it('takes the later of two versions, also when its number has more digits', () => {
    const themes = [{ label: 'Nord', path: './nord.json' }]
    const extensions = folderWith({
      'p.nord-1.9.0/package.json': extension({ contributes: { themes } }),
      'p.nord-1.10.0/package.json': extension({ contributes: { themes } })
    })
    const found = createVsCodeThemes([extensions])
    const list = found.list()
    expect(list).toHaveLength(1)
    expect(found.find(list[0]?.key ?? '')?.root).toBe(join(extensions, 'p.nord-1.10.0'))
  })

  it('lists both themes of an extension that have the same label', () => {
    const themes = [
      { label: 'Nord', path: './nord.json' },
      { label: 'Nord', path: './soft.json' },
      { id: 'nord-bright', label: 'Nord', path: './soft.json' }
    ]
    // The later version moved the file of the theme that has an id.
    const moved = [...themes.slice(0, 2), { ...themes[2], path: './bright.json' }]
    const extensions = folderWith({
      'p.nord-1.0.0/package.json': extension({ contributes: { themes } }),
      'p.nord-2.0.0/package.json': extension({ contributes: { themes: moved } })
    })
    const found = createVsCodeThemes([extensions])
    const paths = found.list().map(({ key }) => found.find(key)?.path)
    const folder = join(extensions, 'p.nord-2.0.0')
    expect(paths.sort()).toEqual(['bright.json', 'nord.json', 'soft.json'].map((name) => join(folder, name)))
  })

  it.each([
    ['an id that is the path of another one', { id: join('themes', 'light.json') }, {}],
    ['long ids that differ only at the end', { id: `${'x'.repeat(100)}-dark` }, { id: `${'x'.repeat(100)}-light` }]
  ])('lists both themes of an extension with %s', (_name, dark, light) => {
    const themes = [
      { ...dark, label: 'Dark', path: './themes/dark.json' },
      { ...light, label: 'Light', path: './themes/light.json' }
    ]
    const extensions = folderWith({ 'p.nord-1.0.0/package.json': extension({ contributes: { themes } }) })
    const list = createVsCodeThemes([extensions]).list()
    expect(list.map(({ name }) => name)).toEqual(['Dark', 'Light'])
  })

  it('takes the later version when two editors have the same extension', () => {
    const manifest = extension({ contributes: { themes: [{ label: 'Nord', path: './nord.json' }] } })
    const later = folderWith({ 'p.nord-1.10.0/package.json': manifest })
    const older = folderWith({ 'p.nord-1.9.0/package.json': manifest })
    for (const folders of [
      [later, older],
      [older, later]
    ]) {
      const found = createVsCodeThemes(folders)
      const list = found.list()
      expect(list).toHaveLength(1)
      expect(found.find(list[0]?.key ?? '')?.root).toBe(join(later, 'p.nord-1.10.0'))
    }
  })

  it('looks in the folders of VS Code for each system', () => {
    expect(extensionFolders('linux', '/home/me', {})).toContain(join('/home/me', '.vscode', 'extensions'))
    expect(extensionFolders('darwin', '/Users/me', {}).join()).toContain('Visual Studio Code.app')
    expect(extensionFolders('win32', '/me', { ProgramFiles: '/programs' }).join()).toContain('Microsoft VS Code')
  })
})

describe('chosenVsCodeTheme', () => {
  it('may include files of its extension, but only files next to it elsewhere', () => {
    const root = folderWith({
      'package.json': { engines: { vscode: '*' }, contributes: { themes: [{ label: 'Kept', path: 'themes/a.json' }] } },
      'themes/a.json': {},
      'themes/b.json': {}
    })
    const [a, b] = ['a', 'b'].map((name) => join(root, 'themes', `${name}.json`)) as [string, string]
    expect(chosenVsCodeTheme(a)).toMatchObject({ root, path: a, name: 'Kept' })
    expect(chosenVsCodeTheme(b)).toEqual({ root, path: b })
    const alone = folderWith({ 'package.json': {}, 'x/c.json': {} })
    expect(chosenVsCodeTheme(join(alone, 'x', 'c.json')).root).toBe(join(alone, 'x'))
  })

  it('leaves the colors that are missing to the Carbonide theme', () => {
    const { theme } = converted({ 'theme.json': { colors: { 'editor.background': '#101010' } } })
    expect(theme.extends).toBe(CARBONIDE_DARK.id)
    expect(Object.keys(theme.colors)).not.toContain('text')
  })
})
