import { describe, expect, it } from 'vitest'
import {
  FAKE_CAPABILITIES,
  PERMISSION_MODES,
  capabilityAllows,
  isAdapterCapabilities,
  isAdapterDescriptor,
  isAdapterEvent,
  isAdapterProvider,
  isPermissionMode,
  widestMode
} from './adapters'
import { isAdapterHostRequest } from './ipc'

describe('adapter shared types', () => {
  it('accepts the three vendor providers and the fake adapter', () => {
    expect(isAdapterProvider('claude')).toBe(true)
    expect(isAdapterProvider('codex')).toBe(true)
    expect(isAdapterProvider('cursor')).toBe(true)
    expect(isAdapterProvider('fake')).toBe(true)
    expect(isAdapterProvider('acp')).toBe(false)
  })

  it('names only the permission modes the interface knows', () => {
    expect(isPermissionMode('supervised')).toBe(true)
    expect(isPermissionMode('full-access')).toBe(true)
    expect(isPermissionMode('bypass')).toBe(false)
    expect(capabilityAllows(FAKE_CAPABILITIES, 'supervised')).toBe(true)
    expect(
      capabilityAllows({ ...FAKE_CAPABILITIES, permissionModes: ['supervised'] }, 'full-access')
    ).toBe(false)
  })

  it('does not advertise fake steer, attachment, or rewind operations', () => {
    expect(FAKE_CAPABILITIES.steer).toBe(false)
    expect(FAKE_CAPABILITIES.attachments).toBe(false)
    expect(FAKE_CAPABILITIES.rewind).toBe(false)
    expect(FAKE_CAPABILITIES.questions).toBe(true)
    expect(FAKE_CAPABILITIES.resume).toBe(true)
  })

  it('accepts honest capability and event payloads', () => {
    expect(isAdapterCapabilities(FAKE_CAPABILITIES)).toBe(true)
    expect(
      isAdapterDescriptor({
        provider: 'claude',
        available: false,
        capabilities: { ...FAKE_CAPABILITIES, permissionModes: [], models: [] },
        login: { provider: 'claude', state: 'missing', hint: 'Sign in with the Claude vendor tool, then try again.' }
      })
    ).toBe(true)
    expect(
      isAdapterEvent({
        type: 'permission',
        sessionId: 's1',
        requestId: 'p1',
        tool: 'Write',
        detail: 'Write a file'
      })
    ).toBe(true)
    const tool = { type: 'tool', sessionId: 's1', name: 'shell', target: null }
    expect(isAdapterEvent(tool)).toBe(true)
    expect(isAdapterEvent({ ...tool, callId: 'c1' })).toBe(true)
    expect(isAdapterEvent({ ...tool, callId: '' })).toBe(false)
    expect(isAdapterEvent({ type: 'text', sessionId: 's1' })).toBe(false)
    expect(isAdapterEvent({ type: 'warning', sessionId: 's1', message: 'A file was skipped.' })).toBe(true)
    expect(isAdapterEvent({ type: 'warning', sessionId: 's1' })).toBe(false)
    const unsent = { type: 'warning', sessionId: 's1', message: 'Not sent.', unsent: 'Use pnpm', messageId: 'p1' }
    expect(isAdapterEvent(unsent)).toBe(true)
    expect(isAdapterEvent({ ...unsent, unsent: 1 })).toBe(false)
    expect(isAdapterEvent({ ...unsent, messageId: '' })).toBe(false)
    const unknown = { type: 'warning', sessionId: 's1', message: 'Not known.', messageId: 'p1', unknown: true }
    expect(isAdapterEvent(unknown)).toBe(true)
    expect(isAdapterEvent({ ...unknown, messageId: undefined })).toBe(false)
    const permission = { type: 'permission', sessionId: 's1', requestId: 'r', tool: 'Bash', detail: 'ls' }
    expect(isAdapterEvent(permission)).toBe(true)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'command', text: 'ls', rest: '' } })).toBe(true)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'command', text: '', rest: '' } })).toBe(false)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'command', text: 'ls' } })).toBe(false)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'edit', text: 'a', rest: '', cut: true } })).toBe(true)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'edit', text: 'a', rest: '', cut: 'no' } })).toBe(false)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'edit', text: 'a', rest: '', grant: '/lib' } })).toBe(true)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'edit', text: 'a', rest: '', grant: {} } })).toBe(false)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'command', text: 'a', rest: '', folder: '/w' } })).toBe(true)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'command', text: 'a', rest: '', folder: {} } })).toBe(false)
    expect(isAdapterEvent({ ...permission, subject: { kind: 'other', text: 'ls', rest: '' } })).toBe(false)
  })

  it('checks the optional parts of a start request', () => {
    const start = {
      id: '1',
      type: 'adapter.start',
      provider: 'claude',
      cwd: '/work',
      prompt: 'Go',
      permissionMode: 'supervised'
    }
    expect(isAdapterHostRequest(start)).toBe(true)
    expect(
      isAdapterHostRequest({
        ...start,
        effort: 'high',
        plan: true,
        attachments: [{ name: 'a.png', mimeType: 'image/png', data: 'AAAA' }],
        mcpServers: {
          local: { type: 'stdio', command: 'node', args: ['server.js'], env: { KEY: 'value' } },
          remote: { type: 'http', url: 'https://example.com/mcp' }
        }
      })
    ).toBe(true)
    expect(isAdapterHostRequest({ ...start, trustProject: true })).toBe(true)
    expect(isAdapterHostRequest({ ...start, trustProject: 'yes' })).toBe(false)
    expect(isAdapterHostRequest({ ...start, effort: 'extreme' })).toBe(false)
    expect(isAdapterHostRequest({ ...start, attachments: [{ name: 'a.png' }] })).toBe(false)
    expect(isAdapterHostRequest({ ...start, mcpServers: { local: { type: 'stdio' } } })).toBe(false)
    expect(isAdapterHostRequest({ ...start, mcpServers: { local: { type: 'sdk', url: 'x' } } })).toBe(false)
    // Only the host may let the tools of a server run without a question.
    const remote = { type: 'http', url: 'https://example.com/mcp' }
    expect(isAdapterHostRequest({ ...start, mcpServers: { remote: { ...remote, trusted: true } } })).toBe(false)
  })

  it('finds the most open mode that is not wider than a limit', () => {
    expect(widestMode([...PERMISSION_MODES], 'accept-edits')).toBe('accept-edits')
    expect(widestMode(['full-access', 'supervised'], 'auto')).toBe('supervised')
    expect(widestMode(['auto', 'full-access'], 'accept-edits')).toBeUndefined()
  })

  it('accepts steer, compact, and rewind requests only with their targets', () => {
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.steer', sessionId: 's', text: 'Go' })).toBe(true)
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.steer', sessionId: 's' })).toBe(false)
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.compact', sessionId: 's' })).toBe(true)
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.compact', sessionId: '' })).toBe(false)
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.rewind', sessionId: 's', checkpointId: 'c' })).toBe(true)
    expect(isAdapterHostRequest({ id: '1', type: 'adapter.rewind', sessionId: 's' })).toBe(false)
  })
})
