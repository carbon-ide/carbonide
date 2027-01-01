import { useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { PERMISSION_MODES, type PermissionMode } from '../../../shared/adapters'
import { CODE_FONTS, TEXT_SIZES, type CodeFont } from '../../../shared/appearance'
import type { ChatAgent } from '../../../shared/chat'
import type { FolderIdentity } from '../../../shared/folder'
import type { CarbonideApi, CarbonideSettings, SettingsPatch } from '../../../shared/ipc'
import { chatKeys } from '../../../shared/keys'
import type { SavedMcpServer } from '../../../shared/mcp'
import { isBuiltInTheme, type ThemeMode, type ThemeState } from '../../../shared/themes'
import { ON_LIMIT, type ChatPreferences, type TitlePreferences } from '../../../shared/threads'
import { AgentSettings } from '../Agents'
import { useAgentStates } from '../agentStates'
import { effectiveMode, modeCaution, permissionModeOptions } from '../chat'
import { ChatKeyFields, RECORDS_KEYS, sendKeyProblem, usedBy } from '../ChatKeys'
import { EffortKeyFields } from '../ModelPicker'
import { McpServerFields, SkillFields } from '../SessionSettings'
import { useAgentList } from '../StartScreen'
import { Button, Checkbox, Field, SearchField, Select, Toggle } from '../ui'
import { installedFonts } from './fonts'
import { ThemeCards } from './ThemeCards'

const TITLE_FIELDS: Array<{ name: keyof TitlePreferences; label: string; placeholder: string }> = [
  { name: 'endpoint', label: 'Title endpoint', placeholder: 'http://localhost:11434/v1' },
  { name: 'model', label: 'Title model', placeholder: 'A small, cheap model' },
  { name: 'keyVariable', label: 'Environment variable with your key', placeholder: 'MY_API_KEY' },
  { name: 'instructions', label: 'Title instructions', placeholder: 'Use at most five words' }
]

const MODES: Array<{ mode: ThemeMode; label: string }> = [
  { mode: 'system', label: 'System' },
  { mode: 'light', label: 'Light' },
  { mode: 'dark', label: 'Dark' }
]

type Setting = {
  title: string
  description?: string
  /** Other words that find it. */
  words?: string
  /** Stands at the right of the title. It has the title as its own label. */
  control?: ReactNode
  /** Stands below the title. */
  body?: ReactNode
  /** The body has its own heading, so the title is only for the search. */
  untitled?: boolean
}

type Section = { id: string; title: string; settings: Setting[] }

function ModeChoice({ mode, onChange }: { mode: ThemeMode; onChange: (mode: ThemeMode) => void }): ReactElement {
  const name = useId()
  return (
    <div className="segmented" role="radiogroup" aria-label="Mode">
      {MODES.map((entry) => (
        <label key={entry.mode}>
          <input
            type="radio"
            name={name}
            checked={entry.mode === mode}
            onChange={() => onChange(entry.mode)}
          />
          <span>{entry.label}</span>
        </label>
      ))}
    </div>
  )
}

export type SettingsViewProps = {
  api: CarbonideApi
  settings: CarbonideSettings
  themes: ThemeState | null
  project: { root: string; folder: FolderIdentity } | null
  agent: ChatAgent | null
  defaultMode: PermissionMode
  delegatesAllowed: boolean
  /** False while another tab covers the settings. */
  visible: boolean
  /** A new number asks for the focus in the search field. */
  focusToken: number
  onAllowDelegates: (allowed: boolean) => void
  /** Resolves when the change is saved. */
  onSave: (patch: SettingsPatch) => Promise<void>
  onSavePreferences: (change: (preferences: ChatPreferences) => ChatPreferences) => void
  onServers: (servers: SavedMcpServer[]) => void
  onResetPanels: () => void
  onEditTheme: (id: string) => void
  onAddVsCode: () => void
}

/** All settings, by section. Every change is saved at once. */
export function SettingsView({
  api,
  settings,
  themes,
  project,
  agent,
  defaultMode,
  delegatesAllowed,
  visible,
  focusToken,
  onAllowDelegates,
  onSave,
  onSavePreferences,
  onServers,
  onResetPanels,
  onEditTheme,
  onAddVsCode
}: SettingsViewProps): ReactElement {
  const search = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [current, setCurrent] = useState('appearance')
  const [fonts, setFonts] = useState<CodeFont[]>([])
  const [themeProblem, setThemeProblem] = useState<string | null>(null)
  /** Why the key that was chosen for Send was not saved. */
  const [sendProblem, setSendProblem] = useState<string | null>(null)

  useEffect(() => setFonts(installedFonts()), [])
  useEffect(() => search.current?.querySelector('input')?.focus(), [focusToken])

  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const agentsShown = visible && (words.length > 0 || current === 'agents')
  // Asking the agents starts their programs, so it waits until somebody looks.
  const agentList = useAgentList(api.agents && api.chat, agentsShown)
  const agentStates = useAgentStates(api.agents, () => {
    if (agentsShown) {
      agentList.refresh()
    }
  })
  const { theme, appearance, composer, chat, chatView, diffView } = settings
  const ownSendKey = composer.keys?.send
  const caution = project && agent ? modeCaution(agent, effectiveMode(defaultMode, agent)) : null

  const newTheme = async (): Promise<void> => {
    const made = await api.theme.create().catch(() => ({ ok: false, error: 'The theme could not be made.' }) as const)
    setThemeProblem(made.ok ? null : made.error)
    if (made.ok) {
      onEditTheme(made.id)
    }
  }
  const openThemes = async (): Promise<void> => {
    const opened = await api.theme
      .openFolder()
      .catch(() => ({ ok: false, error: 'The themes folder could not be opened.' }) as const)
    setThemeProblem(opened.ok ? null : opened.error)
  }
  // A theme that changed its type can be saved as both choices.
  const ownThemes = [...new Set([theme.light, theme.dark])].flatMap(
    (id) => themes?.themes.find((entry) => entry.id === id && !isBuiltInTheme(id)) ?? []
  )
  const view = (title: string, name: 'announceMessages' | 'announceSteps' | 'titleStatus', words: string): Setting => ({
    title,
    words,
    control: (
      <Checkbox checked={chatView[name]} onChange={(event) => void onSave({ chatView: { [name]: event.target.checked } })}>
        {title}
      </Checkbox>
    )
  })

  const diff = (title: string, name: 'colorblind' | 'collapsed', words: string): Setting => ({
    title,
    words,
    control: (
      <Checkbox checked={diffView[name]} onChange={(event) => void onSave({ diffView: { [name]: event.target.checked } })}>
        {title}
      </Checkbox>
    )
  })

  const sections: Section[] = [
    {
      id: 'appearance',
      title: 'Appearance',
      settings: [
        {
          title: 'Mode',
          description: 'System switches between your two themes with your computer.',
          words: 'theme light dark',
          control: <ModeChoice mode={theme.mode} onChange={(mode) => void onSave({ theme: { mode } })} />
        },
        ...(['light', 'dark'] as const).map((type) => ({
          title: type === 'light' ? 'Light theme' : 'Dark theme',
          words: 'colors appearance',
          body: (
            <ThemeCards
              type={type}
              themes={themes?.themes ?? []}
              chosen={theme[type]}
              onChoose={(id) => onSave({ theme: { [type]: id } })}
            />
          )
        })),
        {
          title: 'Your themes',
          untitled: true,
          words: 'new add vs code vscode open folder edit file share',
          body: (
            <>
              <div className="settings-view__actions">
                <Button onClick={() => void newTheme()}>New theme</Button>
                <Button kind="secondary" onClick={onAddVsCode}>
                  Add from VS Code
                </Button>
                <Button kind="secondary" onClick={() => void openThemes()}>
                  Open themes folder
                </Button>
                {ownThemes.map(({ id, name }) => (
                  <Button key={id} kind="secondary" onClick={() => onEditTheme(id)}>
                    Edit {name}
                  </Button>
                ))}
              </div>
              {themeProblem ? (
                <p className="settings-view__problem" role="alert">
                  {themeProblem}
                </p>
              ) : null}
              {themes?.problems.map((problem) => (
                <p key={problem} className="settings-view__problem">
                  {problem}
                </p>
              ))}
              <hr />
            </>
          )
        },
        {
          title: 'Code font',
          description: 'Used everywhere in Carbonide.',
          control: (
            <Select
              label="Code font"
              value={appearance.font}
              options={CODE_FONTS.filter((font) => fonts.includes(font) || font === appearance.font).map((font) => ({
                value: font,
                label: font
              }))}
              onValueChange={(value) => {
                const font = CODE_FONTS.find((entry) => entry === value)
                void onSave({ appearance: { font } })
              }}
            />
          )
        },
        {
          title: 'Text size',
          description: 'Changes the whole window.',
          words: 'zoom scale',
          control: (
            <Select
              label="Text size"
              value={String(appearance.textSize)}
              options={TEXT_SIZES.map((size) => ({ value: String(size), label: String(size) }))}
              onValueChange={(value) => {
                const textSize = TEXT_SIZES.find((size) => String(size) === value)
                void onSave({ appearance: { textSize } })
              }}
            />
          )
        },
        {
          title: 'Panel sizes',
          description: 'Remembered for each project.',
          words: 'reset sidebar',
          control: (
            <Button kind="secondary" aria-label="Reset the panel sizes" onClick={onResetPanels}>
              Reset
            </Button>
          )
        }
      ]
    },
    {
      id: 'chat',
      title: 'Chat',
      settings: [
        {
          title: 'Style Markdown while typing',
          words: 'message composer',
          control: (
            <Toggle
              checked={composer.liveMarkdown}
              onCheckedChange={(liveMarkdown) => void onSave({ composer: { liveMarkdown } })}
            >
              Style Markdown while typing
            </Toggle>
          )
        },
        {
          title: 'While the agent works',
          description: 'What sending a message does during a turn.',
          words: 'queue steer',
          control: (
            <Select
              label="While the agent works"
              value={composer.followUp}
              options={[
                { value: 'queue', label: 'Queue the next message' },
                { value: 'steer', label: 'Steer the running turn' }
              ]}
              onValueChange={(value) => void onSave({ composer: { followUp: value === 'steer' ? 'steer' : 'queue' } })}
            />
          )
        },
        view('Read agent messages to a screen reader', 'announceMessages', 'accessibility announce'),
        view('Read the current step to a screen reader', 'announceSteps', 'accessibility announce'),
        view('Show the chat status in the window title', 'titleStatus', 'accessibility'),
        diff('Show changes in blue and orange, for color blindness', 'colorblind', 'accessibility diff colors'),
        diff('Start with the files of a diff closed', 'collapsed', 'changes collapsed review')
      ]
    },
    {
      id: 'terminal',
      title: 'Terminal',
      settings: [
        {
          title: 'Read the terminal to a screen reader',
          words: 'accessibility announce shell',
          control: (
            <Checkbox
              checked={settings.terminal.screenReader}
              onChange={(event) => void onSave({ terminal: { screenReader: event.target.checked } })}
            >
              Read the terminal to a screen reader
            </Checkbox>
          )
        }
      ]
    },
    ...(api.agents
      ? [
          {
            id: 'agents',
            title: 'Agents',
            settings: [
              {
                title: 'Agents on this computer',
                untitled: true,
                words: 'claude codex cursor add remove repair update version sign in download',
                body: (
                  <AgentSettings
                    api={api.agents}
                    states={agentStates}
                    adapters={agentList.adapters}
                    loading={agentList.loading}
                    refresh={agentList.refresh}
                  />
                )
              }
            ]
          }
        ]
      : []),
    ...(project
      ? [
          {
            id: 'permissions',
            title: 'Permissions',
            settings: [
              ...(agent
                ? [
                    {
                      title: 'Permissions for new chats in this project',
                      description: caution ?? undefined,
                      words: 'mode supervised access',
                      control: (
                        <Select
                          label="Permissions for new chats in this project"
                          value={effectiveMode(defaultMode, agent) ?? ''}
                          placeholder="Choose a permission mode"
                          options={permissionModeOptions(agent)}
                          onValueChange={(value) => {
                            const mode = PERMISSION_MODES.find((entry) => entry === value)
                            if (mode) {
                              void onSave({ permissionMode: { ...project, mode } })
                            }
                          }}
                        />
                      )
                    }
                  ]
                : []),
              {
                title: 'Let agents start child threads in this project without asking',
                words: 'delegate allow approval',
                control: (
                  <Checkbox checked={delegatesAllowed} onChange={(event) => onAllowDelegates(event.target.checked)}>
                    Let agents start child threads in this project without asking
                  </Checkbox>
                )
              }
            ]
          }
        ]
      : []),
    {
      id: 'threads',
      title: 'Threads',
      settings: [
        {
          title: 'When a usage limit stops a thread',
          words: 'resume snooze',
          control: (
            <Select
              label="When a usage limit stops a thread"
              value={chat.onLimit}
              options={[
                { value: 'ask', label: 'Ask me' },
                { value: 'resume', label: 'Resume at reset' },
                { value: 'snooze', label: 'Snooze until reset' }
              ]}
              onValueChange={(value) =>
                onSavePreferences((saved) => ({ ...saved, onLimit: ON_LIMIT.find((entry) => entry === value) ?? 'ask' }))
              }
            />
          )
        },
        {
          title: 'Thread titles',
          description:
            'Thread titles come from the first prompt. To have a model write them, enter a local endpoint, or an https endpoint with the environment variable that holds your own key.',
          words: TITLE_FIELDS.map(({ label }) => label).join(' '),
          body: TITLE_FIELDS.map(({ name, label, placeholder }) => (
            <Field
              key={name}
              label={label}
              placeholder={placeholder}
              autoComplete="off"
              value={chat.titles[name]}
              onChange={(event) => {
                const { value } = event.target
                onSavePreferences((saved) => ({ ...saved, titles: { ...saved.titles, [name]: value } }))
              }}
            />
          ))
        }
      ]
    },
    {
      id: 'shortcuts',
      title: 'Shortcuts',
      settings: [
        {
          title: 'Send with',
          words: 'enter key message',
          control: (
            <Select
              label="Send with"
              value={ownSendKey ? 'own' : composer.sendKey}
              options={[
                { value: 'enter', label: 'Enter' },
                { value: 'mod-enter', label: 'Cmd or Ctrl + Enter' },
                ...(ownSendKey ? [{ value: 'own', label: ownSendKey }] : [])
              ]}
              onValueChange={(value) => {
                if (value === 'own') {
                  return
                }
                const sendKey = value === 'mod-enter' ? 'mod-enter' : 'enter'
                const taken = sendKeyProblem(composer, sendKey, chat.effortKeys)
                setSendProblem(taken)
                if (!taken) {
                  const { send, ...keys } = composer.keys ?? {}
                  void onSave({ composer: { sendKey, ...(send ? { keys } : {}) } })
                }
              }}
            />
          ),
          body: sendProblem ? (
            <p className="settings-view__problem" role="alert">
              {sendProblem}
            </p>
          ) : null
        },
        {
          title: 'Effort',
          description: 'Choose a field and press the new keys. Clear a shortcut with Backspace.',
          words: 'increase decrease keys',
          body: (
            <EffortKeyFields
              preferences={chat}
              savePreferences={onSavePreferences}
              isTaken={(shortcut) => usedBy(shortcut, chatKeys(composer), undefined) !== null}
            />
          )
        },
        {
          title: 'Chat shortcuts',
          untitled: true,
          words: 'keys steer stop find cite model permissions thread',
          body: (
            <ChatKeyFields
              settings={composer}
              effortKeys={chat.effortKeys}
              onChange={(keys) => {
                setSendProblem(null)
                void onSave({ composer: { keys } })
              }}
            />
          )
        }
      ]
    },
    {
      id: 'tools',
      title: 'Tools',
      settings: [
        {
          title: 'MCP servers',
          untitled: true,
          words: 'tools sign in command url',
          body: <McpServerFields api={api.mcp} servers={settings.mcpServers} onChange={onServers} />
        },
        ...(project
          ? [
              {
                title: 'Skills in this project',
                untitled: true,
                words: 'hide',
                body: (
                  <SkillFields
                    key={project.root}
                    catalog={api.chat.catalog}
                    root={project.root}
                    hidden={settings.hiddenSkills[project.root] ?? []}
                    visible={visible && (words.length > 0 || current === 'tools')}
                    readToken={focusToken}
                    onChange={(names) => void onSave({ hiddenSkills: { root: project.root, names } })}
                  />
                )
              }
            ]
          : [])
      ]
    }
  ]

  const isFound = (section: Section, { title, description = '', words: more = '' }: Setting): boolean => {
    const text = `${section.title} ${title} ${description} ${more}`.toLowerCase()
    return words.every((word) => text.includes(word))
  }
  // A project that closes takes its section with it.
  const open = sections.some(({ id }) => id === current) ? current : 'appearance'
  const found = sections.filter((section) => section.settings.some((setting) => isFound(section, setting)))
  const count = found.flatMap((section) => section.settings.filter((setting) => isFound(section, setting))).length

  return (
    <div className="settings-view">
      <div className="settings-view__side">
        <div ref={search}>
          <SearchField
            label="Find a setting"
            placeholder="Find a setting"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <nav aria-label="Settings sections">
          {found.map(({ id, title }) => (
            <button
              key={id}
              type="button"
              aria-current={words.length === 0 && id === open ? 'true' : undefined}
              onClick={() => {
                setCurrent(id)
                setQuery('')
              }}
            >
              {title}
            </button>
          ))}
        </nav>
        <p className="ui-visually-hidden" role="status">
          {words.length > 0 ? `${count} ${count === 1 ? 'setting' : 'settings'} found` : ''}
        </p>
      </div>
      <div className="settings-view__main">
        {count === 0 ? <p className="settings-view__empty">No setting has these words.</p> : null}
        {sections.map((section) => {
          const isShown = words.length > 0 ? found.includes(section) : section.id === open
          return (
            // A section that is not shown stays, so what the user has begun in it is still there.
            <section
              key={section.id}
              aria-labelledby={`settings-${section.id}`}
              hidden={!isShown}
              {...(section.id === 'shortcuts' ? { [RECORDS_KEYS]: '' } : {})}
            >
              <h2 id={`settings-${section.id}`}>{section.title}</h2>
              {section.settings.map((setting) => (
                <div key={setting.title} className="setting" hidden={!isFound(section, setting)}>
                  {setting.untitled ? null : (
                    <div className="setting__row">
                      <div className="setting__text">
                        <h3>{setting.title}</h3>
                        {setting.description ? <p>{setting.description}</p> : null}
                      </div>
                      {setting.control}
                    </div>
                  )}
                  {setting.body ? <div className="setting__body">{setting.body}</div> : null}
                </div>
              ))}
            </section>
          )
        })}
      </div>
    </div>
  )
}
