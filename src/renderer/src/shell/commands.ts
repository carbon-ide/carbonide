import type { CommandItem, Menu } from '../ui'

export const MENUS = ['File', 'Edit', 'View', 'Run', 'Help'] as const

/**
 * One thing that the user can do. The menus, the palette and the shortcuts all come from the same list, so they cannot
 * differ. Only the Edit commands are not in the palette. `shortcut` is written as `Mod+Shift+B`, where Mod is Cmd on
 * macOS and Ctrl elsewhere. Ctrl is that key on every system.
 */
export type Command = CommandItem & {
  menu?: (typeof MENUS)[number]
  /** It cannot be used now. The menu shows it in gray, and the palette leaves it out. */
  disabled?: boolean
  /** Something else already listens to the shortcut, so it is only shown. */
  handled?: boolean
  run: () => void
}

type Keys = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'> & { code?: string }

/** Opens the palette from anywhere in the window, also over a dialog. */
export const PALETTE_SHORTCUT = 'Mod+K'

export function matchesShortcut(event: Keys, shortcut: string, mac: boolean): boolean {
  const parts = shortcut.split('+')
  const key = parts.at(-1)?.toLowerCase()
  const mod = parts.includes('Mod')
  return (
    // On many keyboards the key under Escape types an accent, but it is the same key.
    (event.key.toLowerCase() === key || (key === '`' && event.code === 'Backquote')) &&
    event.ctrlKey === (parts.includes('Ctrl') || (mod && !mac)) &&
    event.metaKey === (mod && mac) &&
    event.shiftKey === parts.includes('Shift') &&
    event.altKey === parts.includes('Alt')
  )
}

export function shortcutText(shortcut: string, mac: boolean): string {
  if (!mac) {
    return shortcut.replace('Mod', 'Ctrl')
  }
  const signs: Record<string, string> = { Mod: '⌘', Cmd: '⌘', Ctrl: '⌃', Shift: '⇧', Alt: '⌥' }
  const parts = shortcut.split('+')
  return [...parts.slice(0, -1).reverse(), parts.at(-1) ?? ''].map((part) => signs[part] ?? part).join('')
}

/** The same shortcut in the words of `aria-keyshortcuts`. */
function spokenShortcut(shortcut: string, mac: boolean): string {
  return shortcut
    .replace('Mod', mac ? 'Meta' : 'Control')
    .replace('Ctrl', 'Control')
    .replace('Cmd', 'Meta')
    .replace('Esc', 'Escape')
}

export function menusOf(commands: Command[], mac: boolean): Menu[] {
  return MENUS.map((label) => ({
    label,
    items: commands
      .filter((command) => command.menu === label)
      .map(({ id, title, group, shortcut, disabled }, index, all) => ({
        id,
        title,
        disabled,
        shortcut: shortcut && shortcutText(shortcut, mac),
        keys: shortcut && spokenShortcut(shortcut, mac),
        separated: index > 0 && all[index - 1]?.group !== group
      }))
  }))
}

/** The Edit commands need the focus and the selection of the page, and the search field of the palette takes both. */
export function paletteItems(commands: Command[], mac: boolean): CommandItem[] {
  return commands
    .filter((command) => !command.disabled && command.menu !== 'Edit')
    .map(({ id, title, subtitle, shortcut, group, keywords }) => ({
      id,
      title,
      subtitle,
      group,
      keywords,
      shortcut: shortcut && shortcutText(shortcut, mac)
    }))
}
