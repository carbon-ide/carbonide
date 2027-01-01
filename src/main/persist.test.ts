import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CHAT_SETTINGS, type CarbonideSettings } from '../shared/ipc'
import { DEFAULT_PANELS } from '../shared/panels'
import { DEFAULT_CHAT_PREFERENCES } from '../shared/threads'
import { readSettings, rememberOpenedProject, updateSettings, writeSettings } from './persist'

describe('persist', () => {
  it('returns defaults when the settings file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    expect(readSettings(dir)).toEqual({
      theme: { mode: 'system', light: 'monochrome-light', dark: 'monochrome-dark' },
      appearance: { font: 'Spline Sans Mono', textSize: 12 },
      composer: DEFAULT_CHAT_SETTINGS,
      lastProjectPath: null,
      recentProjects: [],
      projectsOpenedAt: {},
      newProjectsFolder: null,
      windowBounds: null,
      chat: DEFAULT_CHAT_PREFERENCES,
      chatView: { toolDisplay: 'all', announceMessages: false, announceSteps: false, titleStatus: false },
      terminal: { screenReader: false },
      diffView: { layout: 'unified', hideWhitespace: false, colorblind: false, collapsed: false },
      permissionModes: {},
      delegateApprovals: {},
      panels: {},
      mcpServers: [],
      hiddenSkills: {}
    })
  })

  it('round-trips window bounds, theme, last project path, and chat preferences', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    const settings: CarbonideSettings = {
      theme: { mode: 'light', light: 'docs', dark: 'kelp' },
      appearance: { font: 'Hack', textSize: 14 },
      composer: DEFAULT_CHAT_SETTINGS,
      lastProjectPath: '/tmp/mini-next',
      recentProjects: ['/tmp/mini-next'],
      projectsOpenedAt: { '/tmp/mini-next': 1_700_000_000_000 },
      newProjectsFolder: '/tmp/work',
      windowBounds: { x: 12, y: 24, width: 1400, height: 900 },
      chat: { ...DEFAULT_CHAT_PREFERENCES, onLimit: 'snooze' },
      chatView: { toolDisplay: 'zen', announceMessages: true, announceSteps: false, titleStatus: true },
      terminal: { screenReader: true },
      diffView: { layout: 'split', hideWhitespace: true, colorblind: true, collapsed: true },
      permissionModes: { '/tmp/mini-next': { mode: 'accept-edits', folder: { ino: '1', birthtime: null } } },
      delegateApprovals: { '/tmp/mini-next': { ino: '1', birthtime: null } },
      panels: { '/tmp/mini-next': { ...DEFAULT_PANELS, bottom: { size: 300, open: false } } },
      mcpServers: [{ name: 'web', type: 'http', url: 'https://example.com/mcp', enabled: false, secrets: ['X-Key'] }],
      hiddenSkills: { '/tmp/mini-next': ['deploy'] }
    }
    writeSettings(dir, settings)

    expect(readSettings(dir)).toEqual(settings)
    expect(updateSettings(dir, { theme: { dark: 'graphite' } }).chat).toEqual(settings.chat)
  })

  it('keeps valid chat preferences next to wrong ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    writeFileSync(
      join(dir, 'carbonide-state.json'),
      // Older versions saved the width of the thread list here. It is a panel now.
      JSON.stringify({ chat: { listWidth: 300, onLimit: 'later', titles: { model: 'small', endpoint: 3 } } })
    )
    expect(readSettings(dir).chat).toEqual({
      ...DEFAULT_CHAT_PREFERENCES,
      titles: { ...DEFAULT_CHAT_PREFERENCES.titles, model: 'small' }
    })
  })

  it('ignores a corrupt settings file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    writeFileSync(join(dir, 'carbonide-state.json'), '{nope')
    expect(readSettings(dir).theme.mode).toBe('system')
  })

  it('remembers a successful project at the front of recents', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    rememberOpenedProject(dir, '/tmp/one')
    const next = rememberOpenedProject(dir, '/tmp/two')
    expect(next.lastProjectPath).toBe('/tmp/two')
    expect(next.recentProjects).toEqual(['/tmp/two', '/tmp/one'])
  })

  it('updates only the patched chat setting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    updateSettings(dir, { composer: { followUp: 'steer' } })
    updateSettings(dir, { composer: { liveMarkdown: false } })
    updateSettings(dir, { chat: { ...DEFAULT_CHAT_PREFERENCES, lastChoice: { provider: 'codex' } } })
    expect(readSettings(dir).composer).toEqual({ ...DEFAULT_CHAT_SETTINGS, followUp: 'steer', liveMarkdown: false })
  })

  it('keeps the chat preferences when something else is saved, and drops damaged ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    const lastChoice = { provider: 'codex' as const, model: 'gpt', effort: 'high' }
    const custom = { provider: 'claude' as const, id: 'claude-next', label: 'Next' }
    updateSettings(dir, {
      chat: {
        ...DEFAULT_CHAT_PREFERENCES,
        lastChoice,
        projectChoices: { '/tmp/one': { provider: 'claude' }, '/tmp/two': { provider: 'gone' as 'claude' } },
        customModels: [custom, { ...custom, id: '' }]
      }
    })
    rememberOpenedProject(dir, '/tmp/one')
    expect(updateSettings(dir, { theme: { light: 'docs' } }).chat).toEqual({
      ...DEFAULT_CHAT_PREFERENCES,
      lastChoice,
      projectChoices: { '/tmp/one': { provider: 'claude' } },
      customModels: [custom]
    })
  })

  it('updates only the patched theme', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    rememberOpenedProject(dir, '/tmp/one')
    updateSettings(dir, { theme: { mode: 'dark' } })
    const next = updateSettings(dir, { theme: { light: 'docs' } })
    expect(next.theme).toEqual({ mode: 'dark', light: 'docs', dark: 'monochrome-dark' })
    expect(next.lastProjectPath).toBe('/tmp/one')
  })
})
