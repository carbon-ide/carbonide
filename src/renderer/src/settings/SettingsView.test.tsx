/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type CarbonideApi } from '../../../shared/ipc'
import { ADDED, stubAgentsApi } from '../agents.fixtures'
import { stubChatApi } from '../chat.fixtures'
import { KELP, stubThemeApi, themeState } from '../theme.fixtures'
import { SettingsView, type SettingsViewProps } from './SettingsView'

function show(changes: Partial<SettingsViewProps> = {}) {
  const theme = stubThemeApi().api
  const mcp = { save: vi.fn(), enable: vi.fn(), remove: vi.fn(), signIn: vi.fn() }
  const props: SettingsViewProps = {
    api: { theme, mcp, chat: stubChatApi().api } as unknown as CarbonideApi,
    settings: DEFAULT_SETTINGS,
    themes: themeState({ themes: [...themeState().themes, KELP] }),
    project: null,
    agent: null,
    defaultMode: 'supervised',
    delegatesAllowed: false,
    visible: true,
    focusToken: 1,
    onAllowDelegates: vi.fn(),
    onSave: vi.fn(async () => undefined),
    onSavePreferences: vi.fn(),
    onServers: vi.fn(),
    onResetPanels: vi.fn(),
    onEditTheme: vi.fn(),
    onAddVsCode: vi.fn(),
    ...changes
  }
  const { rerender } = render(<SettingsView {...props} />)
  const update = (next: Partial<SettingsViewProps>): void => rerender(<SettingsView {...props} {...next} />)
  const sections = (): Array<string | null> =>
    within(screen.getByRole('navigation', { name: 'Settings sections' }))
      .getAllByRole('button')
      .map((button) => button.textContent)
  return { props, theme, sections, update, user: userEvent.setup() }
}

describe('SettingsView', () => {
  it('shows one section at a time, and only sections with settings that work now', async () => {
    const { user, sections } = show()
    expect(sections()).toEqual(['Appearance', 'Chat', 'Terminal', 'Threads', 'Shortcuts', 'Tools'])
    expect(screen.getByRole('heading', { name: 'Appearance' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Threads' }))
    expect(screen.getByRole('button', { name: 'Threads' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('heading', { name: 'Threads' })).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Appearance' })).not.toBeInTheDocument()
  })

  it('asks the agents only when their section is shown', async () => {
    const chat = stubChatApi().api
    const { api: agents } = stubAgentsApi({ claude: ADDED })
    const { user } = show({ api: { theme: stubThemeApi().api, mcp: {}, chat, agents } as unknown as CarbonideApi })
    await waitFor(() => expect(agents.list).toHaveBeenCalled())
    expect(chat.options).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Agents' }))
    expect(await screen.findByRole('button', { name: 'Remove Claude Code' })).toBeInTheDocument()
    expect(chat.options).toHaveBeenCalled()
  })

  it('has the permissions of an open project', () => {
    const project = { root: '/p', folder: { ino: '1', birthtime: null } }
    expect(show({ project }).sections()).toContain('Permissions')
  })

  it('reads the skills again when they are shown again or the settings are asked for again', async () => {
    const chat = stubChatApi().api
    let names = ['review']
    chat.catalog = vi.fn(async () => ({
      files: [],
      skills: names.map((name) => ({ name, description: '', path: `.claude/skills/${name}/SKILL.md` }))
    }))
    const { user, update } = show({
      api: { theme: stubThemeApi().api, mcp: {}, chat } as unknown as CarbonideApi,
      project: { root: '/p', folder: { ino: '1', birthtime: null } }
    })
    await user.click(screen.getByRole('button', { name: 'Tools' }))
    expect(await screen.findByRole('checkbox', { name: 'review' })).toBeInTheDocument()

    names = ['review', 'deploy']
    update({ visible: false })
    update({ visible: true })
    expect(await screen.findByRole('checkbox', { name: 'deploy' })).toBeInTheDocument()

    names = ['review', 'deploy', 'test']
    update({ focusToken: 2 })
    expect(await screen.findByRole('checkbox', { name: 'test' })).toBeInTheDocument()
  })

  it('finds settings of every section by their words', async () => {
    const { user, sections } = show()
    await user.type(screen.getByLabelText('Find a setting'), 'theme dark')
    expect(sections()).toEqual(['Appearance'])
    expect(screen.queryByRole('combobox', { name: 'Text size' })).not.toBeInTheDocument()
    await user.clear(screen.getByLabelText('Find a setting'))
    await user.type(screen.getByLabelText('Find a setting'), 'screen reader')
    expect(sections()).toEqual(['Chat', 'Terminal'])
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    expect(screen.getByText('3 settings found')).toBeInTheDocument()
    await user.type(screen.getByLabelText('Find a setting'), ' nothing')
    expect(screen.getByText('No setting has these words.')).toBeInTheDocument()
  })

  it('changes the font, the text size and the panel sizes', async () => {
    const { user, props } = show({ settings: { ...DEFAULT_SETTINGS, appearance: { font: 'Hack', textSize: 12 } } })
    await user.click(screen.getByRole('combobox', { name: 'Text size' }))
    await user.click(screen.getByRole('option', { name: '14' }))
    expect(props.onSave).toHaveBeenLastCalledWith({ appearance: { textSize: 14 } })
    // A font that was chosen stays on offer when the computer does not have it any more.
    await user.click(screen.getByRole('combobox', { name: 'Code font' }))
    expect(screen.getByRole('option', { name: 'Hack' })).toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: 'Spline Sans Mono' }))
    expect(props.onSave).toHaveBeenLastCalledWith({ appearance: { font: 'Spline Sans Mono' } })
    await user.click(screen.getByRole('button', { name: 'Reset the panel sizes' }))
    expect(props.onResetPanels).toHaveBeenCalledOnce()
  })

  it('offers to edit a theme once when it is saved as both choices', () => {
    show({ settings: { ...DEFAULT_SETTINGS, theme: { ...DEFAULT_SETTINGS.theme, light: 'kelp', dark: 'kelp' } } })
    expect(screen.getAllByRole('button', { name: 'Edit Kelp' })).toHaveLength(1)
  })

  it('keeps hidden text in the part that scrolls, and lets the fields shrink', async () => {
    const styles = join(dirname(fileURLToPath(import.meta.url)), '../styles.css')
    const style = document.createElement('style')
    style.textContent = readFileSync(styles, 'utf8').replace(/@import[^;]*;/, '')
    document.head.append(style)
    try {
      const { user } = show()
      const [help] = screen.getAllByText(/^The arrow keys preview a theme/)
      expect(getComputedStyle(help!).position).toBe('absolute')
      expect(getComputedStyle(help!.closest('.settings-view__main')!).position).toBe('relative')
      await user.click(screen.getByRole('button', { name: 'Threads' }))
      const field = getComputedStyle(screen.getByLabelText('Title model').closest('.ui-field')!)
      expect([field.width, field.maxWidth]).toEqual(['100%', '320px'])
    } finally {
      style.remove()
    }
  })

  it('offers to edit only a theme of the user, and says why a theme was not made', async () => {
    const settings = { ...DEFAULT_SETTINGS, theme: { ...DEFAULT_SETTINGS.theme, dark: 'kelp' } }
    const { user, props, theme } = show({ settings })
    expect(screen.queryByRole('button', { name: 'Edit Carbonide Light' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Edit Kelp' }))
    expect(props.onEditTheme).toHaveBeenLastCalledWith('kelp')
    await user.click(screen.getByRole('button', { name: 'New theme' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('There is no such theme.')
    vi.mocked(theme.create).mockResolvedValue({ ok: true, id: 'new' })
    await user.click(screen.getByRole('button', { name: 'New theme' }))
    await waitFor(() => expect(props.onEditTheme).toHaveBeenLastCalledWith('new'))
    await user.click(screen.getByRole('button', { name: 'Open themes folder' }))
    expect(theme.openFolder).toHaveBeenCalledOnce()
  })
})
