import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agentSetup, loadsProjectServers, projectSetup } from './agent-setup'
import { initGitProject } from './agent-runs.fixtures'

const folder = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'carbonide-setup-')))

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

const CONFIG = '.codex/config.toml'
const server = (command: string): string => `[mcp_servers.docs]\ncommand = "${command}"\n`
const trusted = (root: string, level = 'trusted'): string => 
  `[projects.${JSON.stringify(root)}]\ntrust_level = "${level}"\n`

function onPlatform<T>(value: NodeJS.Platform, run: () => T): T {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
  Object.defineProperty(process, 'platform', { ...platform, value })
  try {
    return run()
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
}

describe('projectSetup', () => {
  it('changes with an MCP server of Codex, also behind a link out of the project, and with nothing else there', () => {
    const root = folder()
    const shared = join(folder(), 'config.toml')
    const empty = projectSetup(root)
    writeFileSync(shared, 'model = "gpt"')
    mkdirSync(join(root, '.codex'))
    symlinkSync(shared, join(root, CONFIG))
    expect(projectSetup(root)).toEqual(empty)
    writeFileSync(shared, server('server-a'))
    expect(projectSetup(root).servers).not.toBe(empty.servers)
    expect(projectSetup(root).skills).toBe(empty.skills)
  })

  it.skipIf(process.platform === 'win32')('reads no device, pipe, or huge file', () => {
    const empty = projectSetup(folder())
    const withConfig = (create: (path: string) => void): string => {
      const root = folder()
      mkdirSync(join(root, '.codex'))
      create(join(root, CONFIG))
      return root
    }
    const device = withConfig((path) => symlinkSync('/dev/zero', path))
    expect(projectSetup(device).servers).toBe(empty.servers)
    const pipe = withConfig((path) => execFileSync('mkfifo', [path]))
    expect(projectSetup(pipe).servers).toBe(empty.servers)
    const huge = withConfig((path) => {
      writeFileSync(path, server('server-a'))
      truncateSync(path, 33 * 1024 * 1024)
    })
    expect(projectSetup(huge).servers).toBe(empty.servers)
  })
})

describe('loadsProjectServers', () => {
  it('is true only for Codex in a project that it trusts', () => {
    const [root, home] = [folder(), folder()]
    expect(loadsProjectServers('codex', root, home)).toBe(false)
    write(home, CONFIG, trusted(root))
    expect(loadsProjectServers('codex', root, home)).toBe(true)
    expect(loadsProjectServers('claude', root, home)).toBe(false)
    expect(loadsProjectServers('cursor', root, home)).toBe(false)
    write(home, CONFIG, trusted(root, 'untrusted'))
    expect(loadsProjectServers('codex', root, home)).toBe(false)
  })

  it('ignores the case of a trusted path on Windows only', () => {
    const [root, home] = [join(folder(), 'App'), folder()]
    mkdirSync(root)
    write(home, CONFIG, trusted(root.toLowerCase()))
    expect(onPlatform('win32', () => loadsProjectServers('codex', root, home))).toBe(true)
    expect(onPlatform('linux', () => loadsProjectServers('codex', root, home))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('takes the trust of the main checkout for a git worktree', () => {
    const [root, home, tree] = [realpathSync(initGitProject('trust')), folder(), join(folder(), 'tree')]
    execFileSync('git', ['worktree', 'add', '--detach', tree], { cwd: root, stdio: 'ignore' })
    write(home, CONFIG, trusted(root))
    expect(loadsProjectServers('codex', tree, home)).toBe(true)
  })

  it('takes the trust of the project on Windows, but only for a git worktree of a main checkout', () => {
    const [root, home, trees] = [realpathSync(initGitProject('trust')), folder(), folder()]
    const [tree, other] = [join(trees, 'tree'), join(trees, 'other')]
    for (const path of [tree, other]) {
      execFileSync('git', ['worktree', 'add', '--detach', path], { cwd: root, stdio: 'ignore' })
    }
    onPlatform('win32', () => {
      write(home, CONFIG, trusted(root))
      expect(loadsProjectServers('codex', tree, home, root)).toBe(true)
      expect(loadsProjectServers('claude', tree, home, root)).toBe(false)
      // Codex does not know a plain copy.
      expect(loadsProjectServers('codex', folder(), home, root)).toBe(false)
      write(home, CONFIG, trusted(root, 'untrusted'))
      expect(loadsProjectServers('codex', tree, home, root)).toBe(false)
      // Codex asks for the trust of the main checkout, which is not looked up here.
      write(home, CONFIG, trusted(other))
      expect(loadsProjectServers('codex', tree, home, other)).toBe(false)
    })
  })
})

describe('agentSetup', () => {
  it.each([
    ['a skill of Claude', '.claude/skills/a/SKILL.md', 'x', ['claude']],
    ['a skill for several agents', '.agents/skills/a/SKILL.md', 'x', ['codex']],
    ['a plugin of Claude', '.claude/plugins/installed_plugins.json', '{"a":1}', ['claude']],
    ['an MCP server of Claude', '.claude.json', '{"mcpServers":{"docs":{}}}', ['claude']],
    ['an MCP server of Codex', CONFIG, server('server-a'), ['codex']],
    ['an MCP server of Cursor', '.cursor/mcp.json', '{"mcpServers":{"docs":{}}}', []]
  ])('changes with %s of the user only for the agent that loads it', (_name, path, text, loadedBy) => {
    const [cwd, home] = [folder(), folder()]
    write(home, '.claude.json', '{}')
    const setups = () => (['claude', 'codex', 'cursor'] as const).map((provider) => agentSetup(provider, cwd, home))
    const before = setups()
    write(home, path, text)
    const after = setups()
    expect(['claude', 'codex', 'cursor'].filter((_, index) => before[index] !== after[index])).toEqual(loadedBy)
  })

  it('changes with the brief skills of the project for every agent, and with its MCP servers only for Codex', () => {
    const [cwd, home] = [folder(), folder()]
    write(home, CONFIG, trusted(cwd))
    const setups = () => (['claude', 'codex', 'cursor'] as const).map((provider) => agentSetup(provider, cwd, home))
    const empty = setups()
    write(cwd, '.mcp.json', '{"mcpServers":{"docs":{}}}')
    write(cwd, '.cursor/mcp.json', '{"mcpServers":{"docs":{}}}')
    write(cwd, '.claude/skills/a/SKILL.md', 'x')
    expect(setups()).toEqual(empty)
    write(cwd, CONFIG, server('server-a'))
    const servers = setups()
    expect(servers.map((setup, index) => setup !== empty[index])).toEqual([false, true, false])
    write(cwd, '.carbon/skills/update/SKILL.md', 'x')
    expect(setups().map((setup, index) => setup !== servers[index])).toEqual([true, true, true])
  })

  it('changes with the MCP servers of a git worktree on Windows only when it is given the trusted project', () => {
    const [root, home, tree] = [realpathSync(initGitProject('trust')), folder(), join(folder(), 'tree')]
    execFileSync('git', ['worktree', 'add', '--detach', tree], { cwd: root, stdio: 'ignore' })
    write(home, CONFIG, trusted(root))
    onPlatform('win32', () => {
      const setups = (): string[] => [agentSetup('codex', tree, home, root), agentSetup('codex', tree, home)]
      const before = setups()
      write(tree, CONFIG, server('server-a'))
      const after = setups()
      expect(after[0]).not.toBe(before[0])
      expect(after[1]).toBe(before[1])
    })
  })

  it('does not change with a counter in the same file', () => {
    const [cwd, home] = [folder(), folder()]
    write(home, '.claude.json', '{"numStartups":1}')
    const before = agentSetup('claude', cwd, home)
    write(home, '.claude.json', '{"numStartups":2}')
    expect(agentSetup('claude', cwd, home)).toBe(before)
  })

  it.each([
    ['a table', '[mcp_servers.docs]\ncommand = "server-a"'],
    ['a quoted table', '["mcp_servers".docs]\ncommand = "server-a"'],
    ['a dotted key', 'mcp_servers.docs.command = "server-a"'],
    ['an inline table', 'mcp_servers = { docs = { command = "server-a" } }']
  ])('changes with an MCP server of Codex in %s, but not with another setting', (_name, table) => {
    const [cwd, home] = [folder(), folder()]
    const setupOf = (toml: string): string => {
      write(home, CONFIG, toml)
      return agentSetup('codex', cwd, home)
    }
    const before = setupOf(`model = "gpt"\n${table}`)
    expect(setupOf(`model = "other"\n${table}\n[projects."/tmp/one"]\ntrust_level = "trusted"`)).toBe(before)
    expect(setupOf(`model = "gpt"\n${table.replace('server-a', 'server-b')}`)).not.toBe(before)
  })
})
