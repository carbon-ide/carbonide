import { useEffect, useState, type ReactElement } from 'react'
import { defaultTheme, THEME_COLORS, type ThemeApi, type ThemeImport, type VsCodeTheme } from '../../../shared/themes'
import { Button, Dialog, SearchField } from '../ui'

const TOTAL = THEME_COLORS.length

/** What became of an added theme, in plain words. */
export function importText({ name, type, matched }: ThemeImport): string {
  const missing = TOTAL - matched
  const rest =
    missing === 0
      ? ''
      : ` The other ${missing} ${missing === 1 ? 'comes' : 'come'} from ${defaultTheme(type).name}.`
  return `${name} was added. ${matched} of ${TOTAL} colors were matched.${rest}`
}

/** Adds a theme of an installed VS Code extension, or from a file. The extensions are read when this opens. */
export function AddVsCodeTheme({
  api,
  onClose
}: {
  api: Pick<ThemeApi, 'listVsCode' | 'addVsCode'>
  onClose: () => void
}): ReactElement {
  const [listed, setListed] = useState<VsCodeTheme[] | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [added, setAdded] = useState<ThemeImport | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let current = true
    api.listVsCode().then(
      (themes) => current && setListed(themes),
      () => {
        if (current) {
          setListed([])
          setError('The extensions of VS Code could not be read.')
        }
      }
    )
    return () => {
      current = false
    }
  }, [api])

  const add = async (key?: string): Promise<void> => {
    setBusy(true)
    setError(null)
    setAdded(null)
    const result = await api.addVsCode(key).catch(() => ({ ok: false, error: 'The theme could not be added.' }) as const)
    setBusy(false)
    if (!result.ok) {
      setError(result.error)
    } else {
      setAdded(result.theme)
    }
  }

  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = (listed ?? []).filter(({ name, extension, type }) => {
    const text = `${name} ${extension} ${type}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
  return (
    <Dialog
      open
      kind="form"
      className="vscode-themes"
      title="Add from VS Code"
      description="Choose a theme of an installed extension, or a theme file. Carbonide only reads its colors."
      confirmLabel="Done"
      cancelLabel={null}
      onOpenChange={onClose}
    >
      <div className="vscode-themes__bar">
        <SearchField
          label="Find a VS Code theme"
          placeholder="Find a theme"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button kind="secondary" disabled={busy} onClick={() => void add()}>
          Choose a file
        </Button>
      </div>
      {shown.length > 0 ? (
        <ul className="vscode-themes__list" aria-label="Installed VS Code themes">
          {shown.map(({ key, name, extension, type }) => (
            <li key={key}>
              <button type="button" disabled={busy} onClick={() => void add(key)}>
                <span>{name}</span>
                <span className="vscode-themes__source">
                  {extension}, {type}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="ui-dialog__description">
          {listed === null
            ? 'Looking for themes.'
            : listed.length === 0
              ? 'No themes of VS Code extensions were found on this computer.'
              : 'No theme has these words.'}
        </p>
      )}
      <div role="status">
        {added ? <p className="vscode-themes__result">{importText(added)}</p> : null}
        {added?.notes.map((note) => (
          <p key={note} className="ui-dialog__description">
            {note}
          </p>
        ))}
      </div>
      {error ? (
        <p className="product-shell__error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  )
}
