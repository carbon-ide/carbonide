import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import {
  defaultTheme,
  parseThemeFile,
  ratioText,
  READABLE_CONTRAST,
  setThemeColor,
  TEXT_PAIRS,
  THEME_SECTIONS,
  weakPairs,
  type Theme,
  type ThemeApi,
  type ThemeColor,
  type ThemeSection,
  type ThemeState,
  type WeakPair
} from '../../../shared/themes'
import { Breadcrumbs, Button } from '../ui'
import { WarningCircleIcon } from '../ui/icons/Icon'
import { ColorPicker } from './ColorPicker'
import { createEditedThemeFile } from './themeFile'

const SECTION_TITLES: Record<ThemeSection, string> = { colors: 'App', code: 'Code', changes: 'Changes' }

function weakText(pairs: WeakPair[]): string {
  const [worst] = pairs
  const more = pairs.length > 1 ? `, and on ${pairs.length - 1} more` : ''
  return worst ? `Hard to read on ${worst.back}: ${ratioText(worst.ratio)}${more}` : ''
}

/** What the picker says about the color that it changes. */
function readsOf(name: ThemeColor, weak: WeakPair[]): { well: boolean; text: string } | null {
  if (!TEXT_PAIRS.some((pair) => pair.includes(name))) {
    return null
  }
  return weak.some(({ front, back }) => front === name || back === name)
    ? { well: false, text: 'hard to read' }
    : { well: true, text: 'reads well' }
}

/** Colors the names and the values of JSON. A text that is not finished keeps its other characters as they are. */
export function highlightJson(line: string): ReactNode[] {
  const parts = line.split(/("(?:[^"\\]|\\.)*"?)/)
  return parts.map((part, index) => {
    if (index % 2 === 0) {
      return part
    }
    const isName = /^\s*:/.test(parts[index + 1] ?? '')
    return (
      <span key={index} className={isName ? 'json-text__name' : 'json-text__value'}>
        {part}
      </span>
    )
  })
}

/** The file as text. The colored copy lies behind the field, which shows only the cursor and the selection. */
function JsonField({
  label,
  text,
  describedBy,
  invalid,
  onChange
}: {
  label: string
  text: string
  describedBy: string
  invalid: boolean
  onChange: (text: string) => void
}): ReactElement {
  const lines = text.split('\n')
  return (
    <div className="json-text">
      <div className="json-text__numbers" aria-hidden="true">
        {lines.map((_line, index) => (
          <span key={index}>{index + 1}</span>
        ))}
      </div>
      <div className="json-text__field">
        <pre aria-hidden="true">
          {lines.map((line, index) => (
            <div key={index}>{line ? highlightJson(line) : '\n'}</div>
          ))}
        </pre>
        <textarea
          aria-label={label}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          wrap="off"
          value={text}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
    </div>
  )
}

/** The colors of a theme file on the left, and its text on the right. Both change the same file. */
export function ThemeEditor({
  api,
  id,
  themes,
  inUse,
  onUse,
  onUnsaved
}: {
  api: ThemeApi
  id: string
  themes: ThemeState
  /** The theme is the chosen one for its mode, and that mode is on. */
  inUse: boolean
  onUse: (theme: Theme) => void
  /** Tells whether closing the editor would lose something. */
  onUnsaved: (unsaved: boolean) => void
}): ReactElement {
  const ids = useId()
  const [file] = useState(() => createEditedThemeFile(api, id))
  const { text, path, problem, conflict, unsaved } = useSyncExternalStore(file.subscribe, file.state)
  const [picked, setPicked] = useState<ThemeColor | null>(null)
  const [shared, setShared] = useState<string | null>(null)
  const [colorProblem, setColorProblem] = useState<string | null>(null)
  const rows = useRef(new Map<ThemeColor, HTMLButtonElement>())

  useEffect(() => {
    void file.read()
    const stop = api.onFilesChanged(() => void file.read())
    return () => {
      stop()
      // The user agreed to lose what is not saved, or there is nothing.
      file.discard()
    }
  }, [api, file])

  const latestUnsaved = useRef(onUnsaved)
  latestUnsaved.current = onUnsaved
  useEffect(() => {
    latestUnsaved.current(unsaved)
  }, [unsaved])
  // The problem was one of the text before.
  useEffect(() => setColorProblem(null), [text])

  const fileName = `${id}.json`
  const theme = themes.themes.find((entry) => entry.id === id)
  const parsed = text === null ? null : parseThemeFile(text, fileName)
  const own = parsed?.ok ? parsed.theme : null
  // The text is ahead of the theme that the app has, for as long as a save takes.
  const colors = { ...(theme ?? defaultTheme(own?.type ?? 'dark')).colors, ...own?.colors }
  const weak = weakPairs(colors)
  const weakFronts = new Set(weak.map(({ front }) => front)).size
  const base = own && (themes.themes.find((entry) => entry.id === own.extends)?.name ?? own.extends)
  const steps = path.split(/[\\/]/)

  const setColor = (name: ThemeColor, value: string): void => {
    if (text === null) {
      return
    }
    try {
      file.change(setThemeColor(text, name, value))
    } catch (error) {
      setColorProblem(
        `The color was not changed. ${fileName}: ${error instanceof Error ? error.message : 'it cannot be read.'}`
      )
    }
  }
  const closePicker = (): void => {
    if (picked) {
      rows.current.get(picked)?.focus()
    }
    setPicked(null)
  }
  const share = async (): Promise<void> => {
    setShared(null)
    const result = await api.share(id).catch(() => ({ ok: false, error: 'The copy could not be saved.' }) as const)
    setShared(!result.ok ? result.error : result.path && `A copy was saved as ${result.path}.`)
  }

  return (
    <div className="theme-editor">
      <div className="theme-editor__bar">
        <Breadcrumbs
          label="Theme file"
          items={[
            ...(steps.length > 2 ? [{ label: steps.slice(0, -2).join('/') || '/' }] : []),
            { label: 'themes' },
            { label: fileName }
          ]}
        />
        <Button kind="secondary" disabled={text === null} onClick={() => void share()}>
          Share
        </Button>
        <Button disabled={!theme || inUse} onClick={() => theme && onUse(theme)}>
          {inUse ? 'In use' : 'Use this theme'}
        </Button>
      </div>
      {shared ? (
        <p className="theme-editor__note" role="status">
          {shared}
        </p>
      ) : null}
      {conflict ? (
        <div className="theme-editor__conflict" role="alert">
          <p>{`${fileName} was changed by another app while your changes were not saved.`}</p>
          <Button size="small" kind="secondary" onClick={file.takeTheirs}>
            Load the file
          </Button>
          <Button size="small" kind="secondary" onClick={file.keepMine}>
            Keep mine
          </Button>
        </div>
      ) : null}
      <div className="theme-editor__body">
        <section className="theme-editor__colors" aria-label="Colors">
          <div role="status">
            {weakFronts > 0 ? (
              <p className="theme-editor__weak">
                <WarningCircleIcon size={16} />
                {`${weakFronts} ${weakFronts === 1 ? 'color is' : 'colors are'} hard to read. Text needs a contrast of ${READABLE_CONTRAST} to 1.`}
              </p>
            ) : null}
          </div>
          {colorProblem ? (
            <p className="theme-editor__problem" role="alert">
              {colorProblem}
            </p>
          ) : null}
          {(Object.keys(THEME_SECTIONS) as ThemeSection[]).map((section) => (
            <div key={section}>
              <h3 id={`${ids}-${section}`}>{SECTION_TITLES[section]}</h3>
              <ul aria-labelledby={`${ids}-${section}`}>
                {THEME_SECTIONS[section].map((name: ThemeColor) => {
                  const pairs = weak.filter(({ front }) => front === name)
                  return (
                    <li key={name}>
                      <button
                        ref={(node) => {
                          if (node) {
                            rows.current.set(name, node)
                          } else {
                            rows.current.delete(name)
                          }
                        }}
                        type="button"
                        className={name === picked ? 'theme-color theme-color--picked' : 'theme-color'}
                        aria-haspopup="dialog"
                        aria-expanded={name === picked}
                        disabled={text === null}
                        // The press outside would close the picker first, and the click would open it again.
                        onPointerDown={(event) => name === picked && event.nativeEvent.stopImmediatePropagation()}
                        onClick={() => setPicked(name === picked ? null : name)}
                      >
                        <span className="theme-color__swatch" style={{ background: colors[name] }} />
                        <span className="theme-color__name">{name}</span>
                        <span className="theme-color__hex">{colors[name].toUpperCase()}</span>
                        {pairs.length > 0 ? (
                          <span className="theme-color__weak">
                            <WarningCircleIcon size={12} />
                            {weakText(pairs)}
                          </span>
                        ) : null}
                      </button>
                      {name === picked ? (
                        <ColorPicker
                          name={name}
                          value={colors[name]}
                          reads={readsOf(name, weak)}
                          onChange={(value) => setColor(name, value)}
                          onClose={closePicker}
                        />
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </section>
        <section className="theme-editor__file" aria-label="File">
          {text === null ? null : (
            <JsonField
              label={`Text of ${fileName}`}
              // A text field has only one kind of line end, so the ones of Windows come back when it changes.
              text={text.replace(/\r\n/g, '\n')}
              describedBy={`${ids}-note`}
              invalid={problem !== null}
              onChange={(next) => file.change(text.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next)}
            />
          )}
          <div id={`${ids}-note`}>
            <div role="status">
              {problem ? <p className="theme-editor__problem">{unsaved ? `Not saved. ${problem}` : problem}</p> : null}
            </div>
            <p className="theme-editor__note">
              {base ? `Colors you leave out come from ${base}. ` : ''}
              Save the file in any editor and the app updates right away.
            </p>
          </div>
        </section>
      </div>
    </div>
  )
}
