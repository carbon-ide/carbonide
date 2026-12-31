import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { joinPaths, leaveAppImage, readShellPath, takeShellPath } from './app-environment'
import type { Shell } from './terminal-shell'

describe('leaveAppImage', () => {
  it('takes out only what the AppImage added', () => {
    const env: NodeJS.ProcessEnv = {
      APPDIR: '/tmp/.mount_Carbon1',
      APPIMAGE: '/home/me/Carbonide.AppImage',
      ARGV0: './Carbonide.AppImage',
      OWD: '/home/me',
      PATH: '/tmp/.mount_Carbon1:/tmp/.mount_Carbon1/usr/sbin:/usr/bin:/tmp/.mount_Carbon12/bin',
      LD_LIBRARY_PATH: '/tmp/.mount_Carbon1/usr/lib',
      XDG_DATA_DIRS: '/tmp/.mount_Carbon1/usr/share/:/usr/share/',
      HOME: '/home/me'
    }
    expect(leaveAppImage(env)).toBe('/home/me/Carbonide.AppImage')
    expect(env).toEqual({
      PATH: '/usr/bin:/tmp/.mount_Carbon12/bin',
      XDG_DATA_DIRS: '/usr/share/',
      HOME: '/home/me'
    })
  })

  it('changes nothing for any other app', () => {
    const env = { PATH: '/usr/bin', LD_LIBRARY_PATH: '/opt/lib' }
    expect(leaveAppImage(env)).toBeNull()
    expect(env).toEqual({ PATH: '/usr/bin', LD_LIBRARY_PATH: '/opt/lib' })
  })
})

describe.skipIf(process.platform === 'win32')('the PATH of the shell', () => {
  const folders: string[] = []

  afterEach(() => {
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  /** A shell that runs these lines before the command, as it would run the files of the person. */
  function shellWith(lines: string): Shell {
    const folder = mkdtempSync(join(tmpdir(), 'carbonide-shell-'))
    folders.push(folder)
    const file = join(folder, 'shell')
    writeFileSync(file, `#!/bin/sh\n${lines}\neval "$4"\n`)
    chmodSync(file, 0o755)
    return { file, args: [], names: ['shell'] }
  }

  it('is found behind other output', async () => {
    const shell = shellWith('echo "Welcome PATH=/wrong"\nexport PATH="/home/me/.nvm/bin:$PATH"')
    expect(await readShellPath({ PATH: '/usr/bin:/bin' }, { shell })).toBe('/home/me/.nvm/bin:/usr/bin:/bin')
  })

  it('does not wait for a program that the files of the shell started', async () => {
    const shell = shellWith('sleep 30 &')
    const startedAt = Date.now()
    expect(await readShellPath({ PATH: '/usr/bin:/bin' }, { shell })).toBe('/usr/bin:/bin')
    expect(Date.now() - startedAt).toBeLessThan(4000)
  })

  it('is given up when the shell hangs, fails or does not exist', async () => {
    const env = { PATH: '/usr/bin:/bin' }
    expect(await readShellPath(env, { shell: shellWith('sleep 30'), timeoutMs: 200 })).toBeNull()
    expect(await readShellPath(env, { shell: shellWith('exit 1') })).toBeNull()
    expect(await readShellPath(env, { shell: { file: '/nowhere/zsh', args: [], names: [] } })).toBeNull()
  })

  it('comes first and keeps the folders that only the app has', async () => {
    expect(joinPaths('/opt/homebrew/bin:/usr/bin', '/usr/bin:/snap/bin:.:')).toBe('/opt/homebrew/bin:/usr/bin:/snap/bin')
    const env = { PATH: '/usr/bin:/bin' }
    await takeShellPath(env, 'darwin', async () => '/opt/homebrew/bin:/usr/bin')
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin')
    await takeShellPath(env, 'darwin', async () => null)
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin')
  })

  it('is not read on Windows, where every app has it', async () => {
    const read = vi.fn(async () => '/other')
    const env = { PATH: 'C:\\Windows' }
    await takeShellPath(env, 'win32', read)
    expect(read).not.toHaveBeenCalled()
    expect(env.PATH).toBe('C:\\Windows')
  })
})
