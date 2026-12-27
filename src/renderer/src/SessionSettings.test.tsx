import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { McpApi, McpServerInput, SavedMcpServer } from '../../shared/mcp'
import { McpServerFields, SkillFields } from './SessionSettings'

const DOCS: SavedMcpServer = {
  name: 'docs',
  type: 'stdio',
  command: 'docs-mcp',
  args: ['--fast'],
  enabled: true,
  secrets: ['TOKEN']
}
const WEB: SavedMcpServer = { name: 'web', type: 'http', url: 'https://example.com/mcp', enabled: true, secrets: [] }

function setup(initial: SavedMcpServer[]) {
  const api = {
    save: vi.fn<McpApi['save']>(async ({ name }) => ({ ok: true, servers: [...initial, { ...DOCS, name }] })),
    enable: vi.fn<McpApi['enable']>(async (name, enabled) => ({
      ok: true,
      servers: initial.map((server) => (server.name === name ? { ...server, enabled } : server))
    })),
    remove: vi.fn<McpApi['remove']>(async (name) => ({
      ok: true,
      servers: initial.filter((server) => server.name !== name)
    })),
    signIn: vi.fn<McpApi['signIn']>(async () => ({ ok: false, error: 'The server refused the sign-in.' }))
  }
  function Fields(): ReactElement {
    const [servers, setServers] = useState(initial)
    return <McpServerFields api={api} servers={servers} onChange={setServers} />
  }
  render(<Fields />)
  return { api, user: userEvent.setup() }
}

describe('McpServerFields', () => {
  it('adds a server with a secret', async () => {
    const { api, user } = setup([])
    await user.click(screen.getByRole('button', { name: 'Add MCP server' }))
    await user.type(screen.getByLabelText('Name'), 'docs')
    await user.type(screen.getByLabelText('Command'), 'docs-mcp')
    await user.type(screen.getByLabelText(/^Arguments/), '--root{Enter}/tmp/my docs')
    await user.click(screen.getByRole('button', { name: 'Add environment variable' }))
    await user.type(screen.getByLabelText('Environment variable'), 'TOKEN')
    const value = screen.getByLabelText('Value of TOKEN')
    expect(value).toHaveAttribute('type', 'password')
    await user.type(value, 'x1')
    await user.click(screen.getByRole('button', { name: 'Save server' }))
    expect(api.save).toHaveBeenCalledExactlyOnceWith({
      name: 'docs',
      type: 'stdio',
      command: 'docs-mcp',
      args: ['--root', '/tmp/my docs'],
      secrets: ['TOKEN'],
      values: { TOKEN: 'x1' }
    } satisfies McpServerInput)
    await waitFor(() => expect(screen.getByRole('switch', { name: 'docs' })).toBeChecked())
  })

  it('disables, edits, and removes a server without the value of its secret', async () => {
    const { api, user } = setup([DOCS])
    await user.click(screen.getByRole('switch', { name: 'docs' }))
    expect(api.enable).toHaveBeenCalledWith('docs', false)
    await waitFor(() => expect(screen.getByRole('switch', { name: 'docs' })).not.toBeChecked())

    await user.click(screen.getByRole('button', { name: 'Edit docs' }))
    expect(screen.getByLabelText('Value of TOKEN')).toHaveValue('')
    await user.click(screen.getByRole('button', { name: 'Save server' }))
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ previous: 'docs', secrets: ['TOKEN'], values: {} }))
  })

  it('signs in to a server with a URL, and shows why it did not work', async () => {
    const { api, user } = setup([DOCS, WEB])
    expect(screen.queryByRole('button', { name: 'Sign in to docs' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Sign in to web' }))
    expect(api.signIn).toHaveBeenCalledWith('web')
    expect(await screen.findByRole('alert')).toHaveTextContent('The server refused the sign-in.')
    await user.click(screen.getByRole('button', { name: 'Remove web' }))
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'web' })).not.toBeInTheDocument())
  })
})

describe('SkillFields', () => {
  it('hides a skill and shows it again', async () => {
    const skill = (name: string) => ({ name, description: '', path: `.claude/skills/${name}/SKILL.md` })
    const catalog = vi.fn(async () => ({ files: [], skills: [skill('review')], hidden: [skill('deploy')] }))
    const onChange = vi.fn()
    render(<SkillFields catalog={catalog} root="/tmp/mini-next" hidden={['deploy']} onChange={onChange} />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: 'review' }))
    expect(onChange).toHaveBeenLastCalledWith(['deploy', 'review'])
    expect(screen.getByRole('checkbox', { name: 'deploy' })).not.toBeChecked()
    await user.click(screen.getByRole('checkbox', { name: 'deploy' }))
    expect(onChange).toHaveBeenLastCalledWith([])
  })
})
