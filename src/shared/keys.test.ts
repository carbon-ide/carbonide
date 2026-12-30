import { describe, expect, it } from 'vitest'
import { parseSettings } from './ipc'
import { CHAT_KEY_ACTIONS, CHAT_KEY_LABELS, canBind, chatKeys, isPressed, parseChatKeys } from './keys'

const NONE = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }

describe('the chat shortcuts', () => {
  it('registers none for dictation, and stores none', () => {
    const voice = /dictat|voice|speech|speak|microphone|record/i
    for (const action of CHAT_KEY_ACTIONS) {
      expect(`${action} ${CHAT_KEY_LABELS[action]}`).not.toMatch(voice)
    }
    expect(parseChatKeys({ dictation: 'Ctrl+D', voice: 'Ctrl+M', find: 'Ctrl+J' })).toEqual({ find: 'Ctrl+J' })
  })

  it('gives each action a default that it can have, and none of them twice', () => {
    for (const sendKey of ['enter', 'mod-enter'] as const) {
      const keys = chatKeys({ sendKey })
      for (const action of CHAT_KEY_ACTIONS) {
        expect(canBind(action, keys[action] ?? '')).toBe(true)
      }
      expect(new Set(Object.values(keys)).size).toBe(CHAT_KEY_ACTIONS.length)
    }
  })

  it('takes Ctrl and Cmd for Mod, and nothing with another modifier', () => {
    expect(isPressed({ ...NONE, key: 'f', ctrlKey: true }, 'Mod+F')).toBe(true)
    expect(isPressed({ ...NONE, key: 'f', metaKey: true }, 'Mod+F')).toBe(true)
    expect(isPressed({ ...NONE, key: 'F', ctrlKey: true, shiftKey: true }, 'Mod+F')).toBe(false)
    expect(isPressed({ ...NONE, key: 'f', metaKey: true }, 'Ctrl+F')).toBe(false)
    expect(isPressed({ ...NONE, key: 'f' }, null)).toBe(false)
  })

  it('refuses keys that type something or that the window needs', () => {
    expect(canBind('find', 'F')).toBe(false)
    expect(canBind('find', 'Shift+F')).toBe(false)
    expect(canBind('find', 'Ctrl+V')).toBe(false)
    expect(canBind('find', 'F6')).toBe(false)
    expect(canBind('find', 'Enter')).toBe(false)
    expect(canBind('cite', 'Alt+ArrowUp')).toBe(false)
    expect(canBind('send', 'Shift+Enter')).toBe(false)
    expect(canBind('send', 'Alt+Enter')).toBe(true)
    expect(canBind('stop', 'F9')).toBe(true)
  })

  it('keeps the valid changes in the settings', () => {
    const keys = { send: null, stop: null, find: 'F', cite: 'Alt+Q', model: 7 }
    expect(parseSettings({ composer: { keys } }).composer.keys).toEqual({ stop: null, cite: 'Alt+Q' })
  })
})
