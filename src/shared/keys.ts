/** Everything in the chat that a shortcut can do. Chat takes no voice input, so there is no shortcut for it. */
export const CHAT_KEY_LABELS = {
  send: 'Send',
  'follow-up': 'Steer instead of queue, or queue instead of steer',
  stop: 'Stop the turn',
  find: 'Find in chat',
  model: 'Choose the model',
  permissions: 'Choose the permissions',
  cite: 'Cite the selected text',
  'new-thread': 'New thread',
  'next-thread': 'Next thread',
  'previous-thread': 'Previous thread',
  'thread-1': 'Go to thread 1',
  'thread-2': 'Go to thread 2',
  'thread-3': 'Go to thread 3',
  'thread-4': 'Go to thread 4',
  'thread-5': 'Go to thread 5',
  'thread-6': 'Go to thread 6',
  'thread-7': 'Go to thread 7',
  'thread-8': 'Go to thread 8',
  'thread-9': 'Go to thread 9'
} as const

export type ChatKeyAction = keyof typeof CHAT_KEY_LABELS

export const CHAT_KEY_ACTIONS = Object.keys(CHAT_KEY_LABELS) as ChatKeyAction[]

/** The shortcuts that the user changed. Null means that the action has none. */
export type ChatKeyChanges = Partial<Record<ChatKeyAction, string | null>>

export type ChatKeys = Record<ChatKeyAction, string | null>

/** `Mod` stands for both Ctrl and Cmd. The key for Send depends on another setting. */
const DEFAULT_KEYS: Omit<ChatKeys, 'send'> = {
  'follow-up': 'Mod+Shift+Enter',
  stop: 'Escape',
  find: 'Mod+F',
  model: 'Mod+Shift+M',
  permissions: 'Mod+Shift+P',
  cite: 'Mod+Shift+E',
  'new-thread': 'Mod+Shift+O',
  'next-thread': 'Ctrl+Tab',
  'previous-thread': 'Ctrl+Shift+Tab',
  'thread-1': 'Mod+1',
  'thread-2': 'Mod+2',
  'thread-3': 'Mod+3',
  'thread-4': 'Mod+4',
  'thread-5': 'Mod+5',
  'thread-6': 'Mod+6',
  'thread-7': 'Mod+7',
  'thread-8': 'Mod+8',
  'thread-9': 'Mod+9'
}

export function chatKeys({ sendKey, keys }: { sendKey: 'enter' | 'mod-enter'; keys?: ChatKeyChanges }): ChatKeys {
  return { send: sendKey === 'enter' ? 'Enter' : 'Mod+Enter', ...DEFAULT_KEYS, ...keys }
}

/** The part of a keyboard event that a shortcut depends on. */
export type KeyPress = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }

/** The name of what is pressed, or null while only modifiers are. */
export function pressedKeys({ key: pressed, ctrlKey, metaKey, altKey, shiftKey }: KeyPress): string | null {
  const key = pressed === ' ' ? 'Space' : pressed.length === 1 ? pressed.toUpperCase() : pressed
  if (['Control', 'Meta', 'Alt', 'AltGraph', 'Shift', 'Dead', 'Process', 'Unidentified'].includes(key)) {
    return null
  }
  return [ctrlKey && 'Ctrl', metaKey && 'Cmd', altKey && 'Alt', shiftKey && 'Shift', key].filter(Boolean).join('+')
}

/** The combinations that a shortcut stands for. */
function spellings(shortcut: string): string[] {
  return shortcut.startsWith('Mod+') ? ['Ctrl', 'Cmd'].map((name) => shortcut.replace('Mod', name)) : [shortcut]
}

export function isPressed(event: KeyPress, shortcut: string | null | undefined): boolean {
  const pressed = shortcut ? pressedKeys(event) : null
  return pressed !== null && spellings(shortcut ?? '').includes(pressed)
}

export function overlaps(a: string, b: string): boolean {
  return spellings(a).some((name) => spellings(b).includes(name))
}

/** What the window itself does with a key. With Shift, most of these keys are still free. */
export const WINDOW_KEY_LABELS: Record<string, string> = {
  'Mod+O': 'Open project',
  'Mod+,': 'Settings',
  'Mod+N': 'New thread',
  'Mod+B': 'Show or hide the sidebar',
  'Mod+J': 'Show or hide the bottom panel',
  'Ctrl+`': 'Show or hide the terminal',
  'Mod+Shift+B': 'Show or hide the chat'
}

/** Editing keys and the command palette. */
const RESERVED = ['A', 'C', 'K', 'V', 'X', 'Y', 'Z']

/** Whether the action can have this shortcut. A key that types something, or that the window needs, is refused. */
export function canBind(action: ChatKeyAction, shortcut: string): boolean {
  const [, modifiers = '', key = ''] = /^((?:(?:Mod|Ctrl|Cmd|Alt|Shift)\+)*)(.{1,20})$/.exec(shortcut) ?? []
  if (!key || key === 'F6') {
    return false
  }
  if (key === 'Enter') {
    return action === 'send' ? modifiers !== 'Shift+' : action === 'follow-up' && /Mod|Ctrl|Cmd|Alt/.test(modifiers)
  }
  if (/^F\d{1,2}$/.test(key)) {
    return true
  }
  if (!/Mod|Ctrl|Cmd|Alt/.test(modifiers)) {
    return action === 'stop' && shortcut === 'Escape'
  }
  // Alt with these arrows moves through the turns of a thread.
  return modifiers.includes('Alt') ? key !== 'ArrowUp' && key !== 'ArrowDown' : !RESERVED.includes(key)
}

/** Keeps the actions and shortcuts that exist, so an edited file cannot store anything else. */
export function parseChatKeys(value: unknown): ChatKeyChanges {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return Object.fromEntries(
    CHAT_KEY_ACTIONS.flatMap((action) => {
      const shortcut = Object.hasOwn(raw, action) ? raw[action] : undefined
      const valid = typeof shortcut === 'string' ? canBind(action, shortcut) : shortcut === null && action !== 'send'
      return valid ? [[action, shortcut]] : []
    })
  )
}
