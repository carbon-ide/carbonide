import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canCreateSymlink } from '../agent-runs.fixtures'
import { commitAll, git } from '../briefs/testkit'
import { inventory } from './discover'
import { ignoredFolders } from './ignored'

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

  describe('with a submodule', () => {
    /** `libs/ui` is a submodule with its own submodule `icons`. Both ignore `.built`, and the project does not. */
    function withSubmodules(): string {
      const own = ['app/page.tsx', '.built/a.js']
      const root = project([...own, 'libs/ui/b.ts', 'libs/ui/.built/b.js', 'libs/ui/icons/c.ts', 'libs/ui/icons/.built/c.js'], '')
      for (const path of ['libs/ui/icons', 'libs/ui']) {
        writeFileSync(join(root, path, '.gitignore'), '.built/\n')
        commitAll(join(root, path))
      }
      git(root, 'add', 'libs/ui')
      return root
    }

    it('applies the rules of each submodule only inside it', () => {
      const root = withSubmodules()
      expect(ignoredFolders(root)).toEqual(new Set(['libs/ui/.built', 'libs/ui/icons/.built']))
      const { files } = inventory(root)
      expect(files).toEqual(expect.arrayContaining(['.built/a.js', 'libs/ui/b.ts', 'libs/ui/icons/c.ts']))
      expect(files.filter((path) => path.startsWith('libs/') && path.includes('.built'))).toEqual([])
    })

    it('skips a submodule that is not checked out', () => {
      const root = withSubmodules()
      rmSync(join(root, 'libs/ui'), { recursive: true })
      mkdirSync(join(root, 'libs/ui'))
      expect(ignoredFolders(root)).toEqual(new Set())
    })

    it.runIf(canCreateSymlink())('does not follow a link in the place of a submodule', () => {
      const root = withSubmodules()
      rmSync(join(root, 'libs/ui'), { recursive: true })
      symlinkSync(root, join(root, 'libs/ui'), 'dir')
      expect(ignoredFolders(root)).toEqual(new Set())
    })
  })

  it('reads everything without git', () => {
    expect(inventory(project(['app/page.tsx', '.built/a.js'])).files).toEqual(['.built/a.js', 'app/page.tsx'])
  })
})
