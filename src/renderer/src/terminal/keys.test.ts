import { describe, expect, it } from 'vitest'
import { keyOwner } from './keys'

function owner(keys: string, platform = 'linux', selected = false): ReturnType<typeof keyOwner> {
  const parts = keys.split('+')
  const key = parts.at(-1) ?? ''
  const has = (name: string): boolean => parts.slice(0, -1).includes(name)
  return keyOwner(
    {
      key: key === 'Dead' ? 'Dead' : key,
      code: key === 'Dead' ? 'Backquote' : '',
      ctrlKey: has('Ctrl'),
      metaKey: has('Cmd'),
      shiftKey: has('Shift'),
      altKey: has('Alt')
    },
    { platform, selected }
  )
}

describe('keys in a terminal', () => {
  it.each(['linux', 'win32', 'darwin'])('leaves the keys of the shell alone on %s', (platform) => {
    const shell = ['a', 'Enter', 'Escape', 'Tab', 'Shift+Tab', 'ArrowUp', 'F6', 'Alt+b', 'Alt+ArrowUp', 'Ctrl+c']
    const letters = ['b', 'd', 'f', 'j', 'k', 'n', 'o', 'r', 'w', 'z', '1'].map((key) => `Ctrl+${key}`)
    expect([...shell, ...letters].filter((keys) => owner(keys, platform) !== 'shell')).toEqual([])
  })

  it.each(['linux', 'win32', 'darwin'])('gives the key that hides the terminal to the app on %s', (platform) => {
    expect(owner('Ctrl+`', platform)).toBe('app')
    // On many keyboards that key types an accent.
    expect(owner('Ctrl+Dead', platform)).toBe('app')
    expect(owner('`', platform)).toBe('shell')
  })

  it('has the keys that other terminals have', () => {
    expect(owner('Ctrl+Shift+C')).toBe('copy')
    expect(owner('Ctrl+Shift+V')).toBe('paste')
    expect(owner('Shift+Insert')).toBe('paste')
    expect(owner('Ctrl+Shift+F')).toBe('find')
    expect(owner('Ctrl+Shift+B')).toBe('app')
    expect(owner('Ctrl+Tab')).toBe('app')
    expect(owner('Ctrl+c', 'linux', true)).toBe('shell')
    expect(owner('Ctrl+v')).toBe('shell')
  })

  it('copies a selection with Ctrl C on Windows, and stops the program without one', () => {
    expect(owner('Ctrl+c', 'win32', true)).toBe('copy')
    expect(owner('Ctrl+c', 'win32', false)).toBe('shell')
    expect(owner('Ctrl+v', 'win32')).toBe('paste')
  })

  it('leaves everything with Cmd to macOS and the app', () => {
    expect(owner('Cmd+f', 'darwin')).toBe('find')
    expect(owner('Cmd+c', 'darwin')).toBe('app')
    expect(owner('Cmd+k', 'darwin')).toBe('app')
    expect(owner('Ctrl+Shift+c', 'darwin')).toBe('shell')
  })
})
