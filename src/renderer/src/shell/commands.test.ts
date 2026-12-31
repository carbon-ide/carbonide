import { describe, expect, it, vi } from 'vitest'
import { matchesShortcut, menusOf, paletteItems, shortcutText, type Command } from './commands'

const press = (key: string, keys: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...keys
})

describe('shortcuts', () => {
  it('use Cmd on macOS and Ctrl elsewhere, with exactly the named keys', () => {
    expect(matchesShortcut(press('o', { ctrlKey: true }), 'Mod+O', false)).toBe(true)
    expect(matchesShortcut(press('o', { metaKey: true }), 'Mod+O', true)).toBe(true)
    expect(matchesShortcut(press('o', { ctrlKey: true }), 'Mod+O', true)).toBe(false)
    expect(matchesShortcut(press('o', { metaKey: true }), 'Mod+O', false)).toBe(false)
    expect(matchesShortcut(press('o'), 'Mod+O', false)).toBe(false)
    expect(matchesShortcut(press('B', { ctrlKey: true, shiftKey: true }), 'Mod+B', false)).toBe(false)
    expect(matchesShortcut(press('B', { ctrlKey: true, shiftKey: true }), 'Mod+Shift+B', false)).toBe(true)
    expect(matchesShortcut(press('b', { ctrlKey: true, altKey: true }), 'Mod+B', false)).toBe(false)
    expect(matchesShortcut(press(',', { ctrlKey: true }), 'Mod+,', false)).toBe(true)
  })

  it('can have Ctrl on every system, also with a backtick key that types an accent', () => {
    for (const mac of [true, false]) {
      expect(matchesShortcut(press('`', { ctrlKey: true }), 'Ctrl+`', mac)).toBe(true)
      expect(matchesShortcut({ ...press('Dead', { ctrlKey: true }), code: 'Backquote' }, 'Ctrl+`', mac)).toBe(true)
      expect(matchesShortcut(press('`', { metaKey: true }), 'Ctrl+`', mac)).toBe(false)
      expect(matchesShortcut(press('`'), 'Ctrl+`', mac)).toBe(false)
    }
    expect(shortcutText('Ctrl+`', true)).toBe('⌃`')
    expect(shortcutText('Ctrl+`', false)).toBe('Ctrl+`')
  })

  it('are written as the system writes them', () => {
    expect(shortcutText('Mod+Shift+B', false)).toBe('Ctrl+Shift+B')
    expect(shortcutText('Mod+Shift+B', true)).toBe('⇧⌘B')
    expect(shortcutText('Esc', true)).toBe('Esc')
  })
})

describe('menus and palette', () => {
  const run = vi.fn()
  const commands: Command[] = [
    { id: 'open', title: 'Open project', shortcut: 'Mod+O', group: 'Project', menu: 'File', run },
    { id: 'settings', title: 'Settings', group: 'App', menu: 'File', run },
    { id: 'stop', title: 'Stop turn', group: 'Threads', menu: 'Run', disabled: true, run }
  ]

  it('show the same commands with the same shortcuts', () => {
    const menus = menusOf(commands, false)
    expect(menus.map(({ label }) => label)).toEqual(['File', 'Edit', 'View', 'Run', 'Help'])
    expect(menus[0]?.items).toEqual([
      expect.objectContaining({ id: 'open', shortcut: 'Ctrl+O', keys: 'Control+O', separated: false }),
      expect.objectContaining({ id: 'settings', shortcut: undefined, separated: true })
    ])
    expect(menus[3]?.items).toEqual([expect.objectContaining({ id: 'stop', disabled: true })])
    // The palette has no gray items, so it leaves out what cannot be used now.
    expect(paletteItems(commands, false).map(({ id, shortcut }) => [id, shortcut])).toEqual([
      ['open', 'Ctrl+O'],
      ['settings', undefined]
    ])
  })
})
