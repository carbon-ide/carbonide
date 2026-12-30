import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { isBuiltInTheme, type Theme, type ThemeColor, type ThemeType } from '../../../shared/themes'
import { wearTheme } from '../theme'
import { CheckIcon } from '../ui/icons/Icon'

/** The lines of code in the picture: how far each one is moved in, and the color and the width of its parts. */
const CODE: Array<{ inset: number; parts: Array<[ThemeColor, number]> }> = [
  { inset: 0, parts: [['keyword', 26], ['function', 34]] },
  { inset: 8, parts: [['keyword', 20], ['string', 44]] },
  { inset: 8, parts: [['text.muted', 30], ['function', 28]] },
  { inset: 8, parts: [['keyword', 18], ['string', 36]] },
  { inset: 0, parts: [['text.muted', 8]] }
]
const SIDEBAR = [22, 14, 20, 0, 20, 16]

/** The window in small, in the colors of the theme. */
function ThemePicture({ colors }: Pick<Theme, 'colors'>): ReactElement {
  return (
    <span className="theme-picture" aria-hidden="true" style={{ background: colors['app.background'] }}>
      <span className="theme-picture__side" style={{ background: colors['panel.background'] }}>
        {SIDEBAR.map((width, index) => (
          <span key={index} style={{ width, background: colors['text.muted'] }} />
        ))}
      </span>
      <span className="theme-picture__code" style={{ background: colors['panel.background'] }}>
        {CODE.map(({ inset, parts }, index) => (
          <span key={index} style={{ marginLeft: inset }}>
            {parts.map(([name, width]) => (
              <span key={name} style={{ width, background: colors[name] }} />
            ))}
          </span>
        ))}
      </span>
    </span>
  )
}

export function sourceText(theme: Theme): string {
  return isBuiltInTheme(theme.id) ? 'Built in' : theme.source ? 'From VS Code' : 'Made by you'
}

/**
 * The themes of one type as a list. The arrow keys show a theme in the whole window, Enter chooses it, and Escape goes
 * back to the chosen one.
 */
export function ThemeCards({
  type,
  themes,
  chosen,
  onChoose
}: {
  type: ThemeType
  themes: readonly Theme[]
  chosen: string
  /** Resolves when the choice is saved, so the preview does not end before that. */
  onChoose: (id: string) => Promise<void>
}): ReactElement {
  const id = useId()
  const cards = useRef(new Map<string, HTMLElement>())
  const [preview, setPreview] = useState<string | null>(null)
  const latestPreview = useRef<string | null>(null)
  /** The last choice while it is saved. */
  const saving = useRef<string | null>(null)
  const listed = themes.filter((theme) => theme.type === type)
  const active = listed.find((theme) => theme.id === (preview ?? chosen)) ?? listed[0]

  const show = (next: string | null): void => {
    latestPreview.current = next
    setPreview(next)
    wearTheme('preview', next)
  }
  // The preview ends with the settings.
  useEffect(
    () => () => {
      if (latestPreview.current !== null) {
        // A choice that is saved later must not end the preview of the next cards.
        latestPreview.current = null
        wearTheme('preview', null)
      }
    },
    []
  )

  const choose = (next: string): void => {
    // `chosen` is the old theme until the save is done, so that one has to be saved again when the user goes back to it.
    if (saving.current === null && next === chosen) {
      show(null)
      return
    }
    show(next)
    if (saving.current === next) {
      return
    }
    saving.current = next
    void onChoose(next).finally(() => {
      if (saving.current === next) {
        saving.current = null
      }
      if (latestPreview.current === next) {
        show(null)
      }
    })
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    const at = active ? listed.indexOf(active) : 0
    const moves: Record<string, number> = {
      ArrowRight: at + 1,
      ArrowDown: at + 1,
      ArrowLeft: at - 1,
      ArrowUp: at - 1,
      Home: 0,
      End: listed.length - 1
    }
    const next = listed[((moves[event.key] ?? -1) + listed.length) % listed.length]
    if (event.key in moves && next) {
      show(next.id === chosen ? null : next.id)
      cards.current.get(next.id)?.focus()
    } else if ((event.key === 'Enter' || event.key === ' ') && active) {
      choose(active.id)
    } else if (event.key === 'Escape') {
      // Escape would also stop the turn of the agent.
      show(null)
      cards.current.get(chosen)?.focus()
    } else {
      return
    }
    event.preventDefault()
  }

  return (
    <>
      <p id={`${id}-help`} className="ui-visually-hidden">
        The arrow keys preview a theme. Enter chooses it, and Escape goes back.
      </p>
      <div
        className="theme-cards"
        role="listbox"
        aria-label={type === 'light' ? 'Light theme' : 'Dark theme'}
        aria-describedby={`${id}-help`}
        aria-orientation="horizontal"
        onKeyDown={onKeyDown}
        onBlur={(event) => {
          // When the whole window loses the focus, the card stays the active element and gets the focus back later.
          const windowLeft = document.activeElement === event.target
          if (!windowLeft && !event.currentTarget.contains(event.relatedTarget)) {
            show(null)
          }
        }}
      >
        {listed.map((theme) => (
          <div
            key={theme.id}
            ref={(node) => {
              if (node) {
                cards.current.set(theme.id, node)
              } else {
                cards.current.delete(theme.id)
              }
            }}
            className={['theme-card', theme.id === chosen ? 'theme-card--chosen' : ''].filter(Boolean).join(' ')}
            role="option"
            aria-selected={theme.id === chosen}
            aria-label={`${theme.name}, ${sourceText(theme)}`}
            tabIndex={theme === active ? 0 : -1}
            // A menu or the command palette gives the focus back to the card that had it, so its preview starts again.
            onFocus={() => show(theme.id === chosen ? null : theme.id)}
            onClick={() => choose(theme.id)}
          >
            <ThemePicture colors={theme.colors} />
            <span className="theme-card__name">{theme.name}</span>
            <span className="theme-card__source">{sourceText(theme)}</span>
            {theme.id === chosen ? (
              <span className="theme-card__check" aria-hidden="true">
                <CheckIcon size={12} />
              </span>
            ) : null}
          </div>
        ))}
      </div>
    </>
  )
}
