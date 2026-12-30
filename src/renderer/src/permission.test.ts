import { describe, expect, it } from 'vitest'
import type { PermissionSubject } from '../../shared/adapters'
import { permissionEffect, permissionKey, permissionTitle, type PermissionAsk } from './permission'

const ask = (change: Partial<PermissionAsk> = {}): PermissionAsk => ({
  type: 'permission',
  sessionId: 's',
  requestId: 'r',
  tool: 'Bash',
  detail: 'ls',
  ...change
})
const about = (kind: PermissionSubject['kind'], text: string): PermissionAsk => ask({ subject: { kind, text, rest: '' } })

describe('what a request changes', () => {
  it.each([
    'npm install date-fns',
    'npm i -D vitest @types/node@22',
    'pnpm add react@^19.0.0',
    'yarn remove left-pad',
    'bun add --exact zod'
  ])('is package.json and the packages for "%s"', (command) => {
    expect(permissionEffect(about('command', command))).toBe(
      'Changes package.json and the installed packages, and can run their scripts'
    )
  })

  it.each([
    'npm install',
    'npm test',
    'npm install -g vercel',
    'npm install --prefix ../other zod',
    'npm install zod && rm -rf /',
    'npm install zod; ls',
    'npm install zod\nrm a.ts',
    'npm install $(cat list)',
    'npm install someone/repo',
    'npm install zod@someone/repo',
    'npm install @types/node/other',
    'sudo npm install zod'
  ])('is not known for "%s"', (command) => {
    expect(permissionEffect(about('command', command))).toBe('Carbonide cannot tell what this command changes')
  })

  it('names the file, or how many there are', () => {
    expect(permissionEffect(about('edit', '/runs/1/app/page.tsx'))).toBe('Changes page.tsx')
    expect(permissionEffect(about('edit', 'a.ts\nb.ts'))).toBe('Changes 2 files')
    expect(permissionEffect(about('delete', 'a.ts'))).toBe('Deletes a.ts')
    expect(permissionEffect(about('read', '/etc/hosts'))).toBe('Changes no files')
    expect(permissionEffect(ask())).toBe('Carbonide cannot tell what this changes')
  })
})

describe('the title and the key of a request', () => {
  it('names what is allowed', () => {
    expect(permissionTitle(about('command', 'ls'))).toBe('Allow this command?')
    expect(permissionTitle(about('edit', 'a.ts'))).toBe('Allow this edit?')
    expect(permissionTitle(ask({ delegate: true }))).toBe('Allow a child thread?')
    expect(permissionTitle(ask())).toBe('Allow this request?')
  })

  it('covers only the very same request, and none that does not say what it is for', () => {
    const { subject } = about('command', 'ls')
    const key = permissionKey(ask({ subject }))
    expect(key).toBe(permissionKey(ask({ subject, requestId: 'other' })))
    expect(key).not.toBe(permissionKey(ask({ subject, detail: 'ls\nrun_in_background: true' })))
    expect(key).not.toBe(permissionKey(ask({ subject, tool: 'Shell' })))
    const withSubject = (change: Partial<PermissionSubject>) =>
      permissionKey(ask({ subject: { kind: 'command', text: 'ls', rest: '', ...change } }))
    expect(withSubject({})).toBe(key)
    expect(withSubject({ grant: '{"network":true}' })).not.toBe(key)
    expect(withSubject({ text: 'ls\nin /w' })).not.toBe(key)
    expect(withSubject({ folder: '/w' })).toBe(withSubject({ folder: '/w' }))
    expect(withSubject({ folder: '/w' })).not.toBe(withSubject({ folder: '/w\nnested' }))
    expect(permissionKey(ask({ detail: 'Change files' }))).toBeNull()
    expect(permissionKey(ask({ subject, app: 'use a tool' }))).toBeNull()
    expect(permissionKey(ask({ subject, delegate: true }))).toBeNull()
    expect(permissionKey(ask({ subject: { kind: 'delete', text: 'a.lock', rest: 'x', cut: true } }))).toBeNull()
  })
})
