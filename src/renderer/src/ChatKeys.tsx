import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ChatSettings } from '../../shared/ipc'
import {
  CHAT_KEY_ACTIONS,
  CHAT_KEY_LABELS,
  WINDOW_KEY_LABELS,
  canBind,
  chatKeys,
  isPressed,
  overlaps,
  pressedKeys,
  type ChatKeyAction,
  type ChatKeyChanges,
  type ChatKeys
} from '../../shared/keys'
import type { ChatPreferences } from '../../shared/threads'
import { Button, Field } from './ui'
import { getFocusable } from './ui/overlay'

/** The attribute of a part of the window whose fields record shortcuts. */
export const RECORDS_KEYS = 'data-records-keys'

/**
 * A dialog or a field that records shortcuts has the focus, so a shortcut for what is behind or beside it would be a
 * surprise.
 */
export function isBehindDialog(): boolean {
  return (
    document.querySelector('[aria-modal="true"]') !== null ||
    Boolean(document.activeElement?.closest(`[${RECORDS_KEYS}] input`))
  )
}

/** Runs the actions of the shortcuts. The composer handles the ones that send, and Stop and Find have their own rules. */
export function useChatKeys(keys: ChatKeys, actions: Partial<Record<ChatKeyAction, () => void>>): void {
  const latest = useRef({ keys, actions })
  latest.current = { keys, actions }
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || isBehindDialog()) {
        return
      }
      const { keys, actions } = latest.current
      const action = CHAT_KEY_ACTIONS.find((name) => actions[name] && isPressed(event, keys[name]))
      if (action) {
        event.preventDefault()
        if (!event.repeat) {
          actions[action]?.()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

/** The attribute of each part of the window that F6 goes to: the thread list, and the parts of the chat. */
export const REGION = 'data-region'

function focusRegion(region: HTMLElement): void {
  const target =
    region.tabIndex >= 0 || region.hasAttribute('tabindex')
      ? region
      : (region.querySelector<HTMLElement>('textarea:not(:disabled), [aria-current="true"]') ?? getFocusable(region)[0])
  target?.focus()
}

/** F6 goes to the next part on screen, and Shift+F6 to the one before. */
export function useRegionKeys(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const { key, shiftKey, ctrlKey, metaKey, altKey } = event
      if (key !== 'F6' || ctrlKey || metaKey || altKey || event.defaultPrevented || isBehindDialog()) {
        return
      }
      const regions = [...document.querySelectorAll<HTMLElement>(`[${REGION}]`)].filter(
        // A closed panel is hidden, and a composer that cannot be used has nothing to go to.
        (region) =>
          !region.closest('[hidden]') && (region.hasAttribute('tabindex') || getFocusable(region).length > 0)
      )
      if (regions.length === 0) {
        return
      }
      event.preventDefault()
      const at = regions.findLastIndex((region) => region.contains(document.activeElement))
      const next = shiftKey ? (at < 0 ? regions.length : at) - 1 : at + 1
      const region = regions[(next + regions.length) % regions.length]
      if (region) {
        focusRegion(region)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

/** What already uses the shortcut, or null. */
export function usedBy(
  shortcut: string,
  keys: ChatKeys,
  effortKeys: ChatPreferences['effortKeys'],
  except?: ChatKeyAction
): string | null {
  const taken: Array<[string, string | null | undefined]> = [
    ...CHAT_KEY_ACTIONS.filter((action) => action !== except).map(
      (action): [string, string | null] => [CHAT_KEY_LABELS[action], keys[action]]
    ),
    ['Increase effort', effortKeys?.increase],
    ['Decrease effort', effortKeys?.decrease],
    ...Object.entries(WINDOW_KEY_LABELS).map(([key, label]): [string, string] => [label, key])
  ]
  return taken.find(([, other]) => other && overlaps(shortcut, other))?.[0] ?? null
}

/** Why Send cannot go back to the key of this setting, or null. The user can have given that key to another action. */
export function sendKeyProblem(
  settings: ChatSettings,
  sendKey: ChatSettings['sendKey'],
  effortKeys: ChatPreferences['effortKeys']
): string | null {
  const { send: _own, ...others } = settings.keys ?? {}
  const keys = chatKeys({ sendKey, keys: others })
  const user = keys.send && usedBy(keys.send, keys, effortKeys, 'send')
  return user ? `${keys.send} is already the shortcut for "${user}". Change that one first.` : null
}

/** Records the shortcuts of the chat. */
export function ChatKeyFields({
  settings,
  effortKeys,
  onChange
}: {
  settings: ChatSettings
  effortKeys: ChatPreferences['effortKeys']
  onChange: (keys: ChatKeyChanges) => void
}): ReactElement {
  const [problem, setProblem] = useState<string | null>(null)
  const keys = chatKeys(settings)
  const change = (action: ChatKeyAction, shortcut: string | null): void => {
    setProblem(null)
    if (action === 'send' && shortcut === null) {
      // There must be a key that sends, so this goes back to the one of the setting.
      const taken = sendKeyProblem(settings, settings.sendKey, effortKeys)
      const { send: _own, ...rest } = settings.keys ?? {}
      if (taken) {
        setProblem(taken)
      } else {
        onChange(rest)
      }
    } else {
      onChange({ ...settings.keys, [action]: shortcut })
    }
  }
  return (
    <details className="chat-rail__more">
      <summary>Chat shortcuts</summary>
      <div className="product-shell__preferences">
        <p className="ui-dialog__description">
          Choose a field and press the new keys. Mod is Ctrl or Cmd. F6 and Shift+F6 move between the parts of the chat.
        </p>
        {problem ? (
          <p className="chat-rail__hint" role="alert">
            {problem}
          </p>
        ) : null}
        {CHAT_KEY_ACTIONS.map((action) => (
          <Field
            key={action}
            label={`${CHAT_KEY_LABELS[action]} shortcut`}
            readOnly
            placeholder="None"
            value={keys[action] ?? ''}
            onKeyDown={(event) => {
              const pressed = pressedKeys(event)
              if (pressed === 'Backspace' || pressed === 'Delete') {
                event.preventDefault()
                change(action, null)
              } else if (pressed && canBind(action, pressed)) {
                event.preventDefault()
                event.stopPropagation()
                const user = usedBy(pressed, keys, effortKeys, action)
                if (user) {
                  setProblem(`${pressed} is already the shortcut for "${user}".`)
                } else {
                  change(action, pressed)
                }
              }
            }}
          />
        ))}
        <div>
          <Button
            size="small"
            kind="secondary"
            onClick={() => {
              setProblem(null)
              onChange({})
            }}
          >
            Reset chat shortcuts
          </Button>
        </div>
      </div>
    </details>
  )
}
