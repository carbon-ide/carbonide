import { describe, expect, it } from 'vitest'
import { isFolderName, projectFolderName, readRepositoryAddress } from './start'

describe('projectFolderName', () => {
  it.each([
    ['Build me a todo app with login and teams', 'todo-app-with-login'],
    ['A café’s menu', 'cafes-menu'],
    ['../../etc/passwd', 'etc-passwd'],
    ['new app', 'new-app'],
    ['nul', 'new-project'],
    ['做一个网站', 'new-project'],
    ['', 'new-project']
  ])('names the folder for %j', (text, name) => {
    expect(projectFolderName(text)).toBe(name)
  })

  it('always gives a name that a folder can have', () => {
    expect(isFolderName(projectFolderName('x'.repeat(5000)))).toBe(true)
  })
})

describe('isFolderName', () => {
  it.each(['..', '.', '.git', 'a/b', 'a\\b', '-x', 'con', 'NUL.txt', 'a.', '', 'x'.repeat(101), 'a\nb', null])(
    'refuses %j',
    (name) => {
      expect(isFolderName(name)).toBe(false)
    }
  )
})

describe('readRepositoryAddress', () => {
  it.each([
    ['https://github.com/vercel/next.js', 'next.js'],
    [' https://github.com/owner/shop.git ', 'shop'],
    ['https://github.com/owner/.github/', '.github'],
    ['ssh://git@github.com/owner/shop.git', 'shop'],
    ['ssh://git@example.com:2222/owner/shop', 'shop'],
    ['git@github.com:owner/shop.git', 'shop']
  ])('accepts %s', (address, name) => {
    expect(readRepositoryAddress(address)).toEqual({ ok: true, address: address.trim(), name })
  })

  it.each([
    'http://github.com/owner/shop',
    'git://github.com/owner/shop',
    'file:///etc/shop',
    '/home/me/shop',
    '../shop',
    'C:\\shop',
    'ext::sh -c touch% /tmp/pwned',
    'ext::sh',
    'https::https://github.com/owner/shop',
    'https:github.com/owner/shop',
    '--upload-pack=touch',
    '-oProxyCommand=x@github.com:owner/shop',
    'ssh://-oProxyCommand=touch/owner/shop',
    'ssh://-x@github.com/owner/shop',
    'git@-oProxyCommand=x:owner/shop',
    'git@github.com:-owner/shop',
    'git@github.com:/etc/shop/..',
    'https://github.com/owner/%0ashop',
    'https://github.com/owner/shop?x=1',
    'https://github.com/owner/shop#x',
    'https://github.com/owner/shop\nx',
    'https://github.com/',
    'https://',
    ''
  ])('refuses %j', (address) => {
    expect(readRepositoryAddress(address)).toMatchObject({ ok: false, error: expect.any(String) })
  })

  it.each(['https://ghp_secret@github.com/o/r', 'https://me:ghp_secret@github.com/o/r', 'ssh://git:pw@github.com/o/r'])(
    'refuses the secret in %s and does not repeat it',
    (address) => {
      const read = readRepositoryAddress(address)
      expect(read).toMatchObject({ ok: false, error: expect.stringContaining('sign-in that is already on this computer') })
      expect(JSON.stringify(read)).not.toContain('ghp_secret')
    }
  )
})
