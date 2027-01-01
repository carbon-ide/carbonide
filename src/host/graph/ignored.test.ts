import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { git } from '../briefs/testkit'
import { inventory } from './discover'

function project(files: string[], ignore?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-ignored-'))
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), 'export {}\n')
  }
  if (ignore !== undefined) {
    git(root, 'init', '-q')
    writeFileSync(join(root, '.gitignore'), ignore)
  }
  return root
}

describe('inventory', () => {
  it('leaves out the folders that git ignores, at any depth, but not single files', () => {
    const root = project(
      ['app/page.tsx', '.amplify/artifacts/a/index.js', 'apps/web/.built/b.js', 'lib/made.gen.ts', 'lib/ü.ts'],
      '.amplify\n.built/\n*.gen.ts\n'
    )
    expect(inventory(root).files).toEqual(['.gitignore', 'app/page.tsx', 'lib/made.gen.ts', 'lib/ü.ts'])
  })

  it('keeps an ignored folder that has a tracked file', () => {
    const root = project(['gen/client.ts', 'gen/other.ts'], 'gen/\n')
    git(root, 'add', '-f', 'gen/client.ts')
    expect(inventory(root).files).toEqual(['.gitignore', 'gen/client.ts', 'gen/other.ts'])
  })

  it('keeps a folder in which each file is ignored on its own', () => {
    const root = project(['lib/greet.ts', 'app/page.tsx'], 'lib/greet.ts\n')
    expect(inventory(root).files).toEqual(['.gitignore', 'app/page.tsx', 'lib/greet.ts'])
  })

  it('leaves out the folders in a folder whose content is ignored', () => {
    const root = project(['.tool/releases/a.js', '.tool/state.js', 'app/page.tsx'], '.tool/*\n')
    expect(inventory(root).files).toEqual(['.gitignore', '.tool/state.js', 'app/page.tsx'])
  })

  it('reads a project in a folder that the repository around it ignores', () => {
    const files = ['sample/package.json', 'sample/app/page.tsx']
    for (const ignore of ['sample/\n', 'sample/*\n', '*\n']) {
      expect(inventory(join(project(files, ignore), 'sample')).files).toEqual(['app/page.tsx', 'package.json'])
    }
  })

  it('applies the rules of the repository around a project', () => {
    const root = project(['web/app/page.tsx', 'web/.built/a.js'], '.built\n')
    expect(inventory(join(root, 'web')).files).toEqual(['app/page.tsx'])
  })

  it('reads everything without git', () => {
    expect(inventory(project(['app/page.tsx', '.built/a.js'])).files).toEqual(['.built/a.js', 'app/page.tsx'])
  })
})
