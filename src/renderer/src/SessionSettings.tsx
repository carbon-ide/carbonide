import { useEffect, useState, type ReactElement } from 'react'
import type { ChatSkill } from '../../shared/chat'
import type { CarbonideApi } from '../../shared/ipc'
import type { McpResult, McpServerInput, SavedMcpServer } from '../../shared/mcp'
import { Button, Checkbox, Field, Select, Toggle } from './ui'

type SecretRow = { name: string; value: string; /** The value is saved, so it can stay empty here. */ saved: boolean }

type Draft = {
  previous?: string
  name: string
  type: SavedMcpServer['type']
  command: string
  args: string
  url: string
  secrets: SecretRow[]
}

const EMPTY_DRAFT: Draft = { name: '', type: 'stdio', command: '', args: '', url: '', secrets: [] }

function draftOf(server: SavedMcpServer): Draft {
  return {
    ...EMPTY_DRAFT,
    previous: server.name,
    name: server.name,
    type: server.type,
    ...(server.type === 'stdio' ? { command: server.command, args: server.args.join('\n') } : { url: server.url }),
    secrets: server.secrets.map((name) => ({ name, value: '', saved: true }))
  }
}

function inputOf({ previous, name, type, command, args, url, secrets }: Draft): McpServerInput {
  const named = secrets.map((row) => ({ ...row, name: row.name.trim() })).filter((row) => row.name)
  return {
    ...(previous === undefined ? {} : { previous }),
    name: name.trim(),
    secrets: named.map((row) => row.name),
    values: Object.fromEntries(named.filter((row) => row.value).map((row) => [row.name, row.value])),
    ...(type === 'stdio'
      ? { type, command: command.trim(), args: args.split('\n').filter((line) => line.trim()) }
      : { type, url: url.trim() })
  }
}

/** Adds, changes and removes the MCP servers that every agent session gets. A saved secret is never shown again. */
export function McpServerFields({
  api,
  servers,
  onChange
}: {
  api: CarbonideApi['mcp']
  servers: SavedMcpServer[]
  onChange: (servers: SavedMcpServer[]) => void
}): ReactElement {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [signingIn, setSigningIn] = useState<string | null>(null)

  const run = async (work: Promise<McpResult>): Promise<boolean> => {
    const result = await work.catch((): McpResult => ({ ok: false, error: 'The MCP servers could not be changed.' }))
    setError(result.ok ? null : result.error)
    if (result.ok) {
      onChange(result.servers)
    }
    return result.ok
  }

  const signIn = async (name: string): Promise<void> => {
    setSigningIn(name)
    await run(api.signIn(name))
    setSigningIn(null)
  }

  const save = async (edited: Draft): Promise<void> => {
    if (await run(api.save(inputOf(edited)))) {
      setDraft(null)
    }
  }

  const setSecret = (index: number, change: Partial<SecretRow>): void =>
    setDraft(
      (current) =>
        current && {
          ...current,
          secrets: current.secrets.map((row, position) => (position === index ? { ...row, ...change } : row))
        }
    )

  const secretKind = draft?.type === 'stdio' ? 'Environment variable' : 'Header'
  return (
    <section className="session-settings" aria-label="MCP servers">
      <h3>MCP servers</h3>
      <p className="ui-dialog__description">
        Every agent session gets these from its next message on. The configuration files of the agents stay as they are.
      </p>
      <ul className="session-settings__list">
        {servers.map((server) => (
          <li key={server.name}>
            <Toggle
              checked={server.enabled}
              onCheckedChange={(enabled) => void run(api.enable(server.name, enabled))}
            >
              {server.name}
            </Toggle>
            <span className="chat-rail__weak">{server.type === 'stdio' ? server.command : server.url}</span>
            {server.type === 'stdio' ? null : (
              <Button
                kind="ghost"
                aria-label={`Sign in to ${server.name}`}
                disabled={signingIn !== null}
                onClick={() => void signIn(server.name)}
              >
                {signingIn === server.name ? 'Waiting for the browser' : server.signedIn ? 'Sign in again' : 'Sign in'}
              </Button>
            )}
            <Button kind="ghost" aria-label={`Edit ${server.name}`} onClick={() => setDraft(draftOf(server))}>
              Edit
            </Button>
            <Button kind="ghost" aria-label={`Remove ${server.name}`} onClick={() => void run(api.remove(server.name))}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
      {error ? <p role="alert">{error}</p> : null}
      {draft ? (
        <div className="session-settings__form" role="group" aria-label="MCP server">
          <Field label="Name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          <Select
            label="Connection"
            value={draft.type}
            options={[
              { value: 'stdio', label: 'A program on this computer' },
              { value: 'http', label: 'A URL (HTTP)' },
              { value: 'sse', label: 'A URL (SSE)' }
            ]}
            onValueChange={(type) =>
              setDraft({ ...draft, type: type === 'http' || type === 'sse' ? type : 'stdio' })
            }
          />
          {draft.type === 'stdio' ? (
            <>
              <Field
                label="Command"
                value={draft.command}
                onChange={(event) => setDraft({ ...draft, command: event.target.value })}
              />
              <label className="ui-field">
                <span className="ui-field__label">Arguments, one per line. Do not put secrets here.</span>
                <textarea
                  className="ui-field__input"
                  rows={3}
                  value={draft.args}
                  onChange={(event) => setDraft({ ...draft, args: event.target.value })}
                />
              </label>
            </>
          ) : (
            <Field
              label="URL"
              value={draft.url}
              placeholder="https://example.com/mcp"
              onChange={(event) => setDraft({ ...draft, url: event.target.value })}
            />
          )}
          {draft.secrets.map((row, index) => (
            // The rows have no id of their own, and only their text changes.
            <div key={index} className="session-settings__secret">
              <Field
                label={secretKind}
                value={row.name}
                onChange={(event) => setSecret(index, { name: event.target.value, saved: false })}
              />
              <Field
                label={`Value of ${row.name || 'the new entry'}`}
                type="password"
                autoComplete="off"
                placeholder={row.saved ? 'Saved. Leave empty to keep it.' : ''}
                value={row.value}
                onChange={(event) => setSecret(index, { value: event.target.value })}
              />
              <Button
                kind="ghost"
                aria-label={`Remove ${row.name || 'the new entry'}`}
                onClick={() => setDraft({ ...draft, secrets: draft.secrets.filter((_, position) => position !== index) })}
              >
                Remove
              </Button>
            </div>
          ))}
          <div className="session-settings__actions">
            <Button
              kind="secondary"
              onClick={() => setDraft({ ...draft, secrets: [...draft.secrets, { name: '', value: '', saved: false }] })}
            >
              Add {secretKind.toLowerCase()}
            </Button>
            <Button kind="secondary" onClick={() => setDraft(null)}>
              Discard changes
            </Button>
            <Button onClick={() => void save(draft)}>Save server</Button>
          </div>
        </div>
      ) : (
        <Button kind="secondary" onClick={() => setDraft(EMPTY_DRAFT)}>
          Add MCP server
        </Button>
      )}
    </section>
  )
}

/** Hides skills from the agents that work in one project. */
export function SkillFields({
  catalog,
  root,
  hidden,
  visible = true,
  readToken = 0,
  onChange
}: {
  catalog: CarbonideApi['chat']['catalog']
  root: string
  hidden: string[]
  /** The list is read each time this becomes true, because the files of the project can change in between. */
  visible?: boolean
  /** A new number reads the list again. */
  readToken?: number
  onChange: (names: string[]) => void
}): ReactElement | null {
  const [skills, setSkills] = useState<ChatSkill[]>([])

  useEffect(() => {
    if (!visible) {
      return
    }
    let current = true
    catalog(root).then(
      (read) => {
        if (current) {
          const all = [...read.skills, ...(read.hidden ?? [])]
          setSkills(all.sort((left, right) => left.name.localeCompare(right.name)))
        }
      },
      // The rest of the settings works without the list.
      () => undefined
    )
    return () => {
      current = false
    }
  }, [catalog, root, visible, readToken])

  if (skills.length === 0) {
    return null
  }
  return (
    <section className="session-settings" aria-label="Skills">
      <h3>Skills in this project</h3>
      <p className="ui-dialog__description">
        An agent does not get a skill that you turn off here. This counts from its next message on.
      </p>
      {skills.map(({ name }) => (
        <Checkbox
          key={name}
          checked={!hidden.includes(name)}
          onChange={(event) =>
            onChange(event.target.checked ? hidden.filter((entry) => entry !== name) : [...hidden, name])
          }
        >
          {name}
        </Checkbox>
      ))}
    </section>
  )
}
