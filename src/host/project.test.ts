import { describe, expect, it } from 'vitest'
import { isBriefsWatchPath, isSkippedWatchPath } from './project'

describe('isSkippedWatchPath', () => {
  it('follows only the briefs folder at the project root', () => {
    const root = '/tmp/mini-next'
    for (const path of ['.carbon', '.carbon/briefs', '.carbon/briefs/files/app/out/page.tsx.json']) {
      expect(isSkippedWatchPath(root, `${root}/${path}`)).toBe(false)
      expect(isBriefsWatchPath(root, `${root}/${path}`)).toBe(true)
    }
    for (const path of [
      '.carbon/skills/run.mjs',
      '.carbon/briefs/files/a.ts.json.12.tmp',
      'packages/web/.carbon',
      'packages/web/.carbon/briefs/files/a.ts.json',
      '.carbon/briefs/files/web/.carbon/a.json'
    ]) {
      expect(isSkippedWatchPath(root, `${root}/${path}`)).toBe(true)
    }
    expect(isBriefsWatchPath(root, `${root}/app/page.tsx`)).toBe(false)
  })

  it('skips parked inventory directories and keeps source files', () => {
    const root = '/tmp/mini-next'
    expect(isSkippedWatchPath(root, '/tmp/mini-next/app/page.tsx')).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/node_modules/next/index.js')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/.next/server.js')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/.amplify/artifacts/index.mjs')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/amplify/backend.ts')).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/.git/HEAD')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/out/bundle.js')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/app/out/page.tsx')).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/app/coverage/page.tsx')).toBe(false)
  })

  it('does not skip the selected root because an ancestor matches a skipped name', () => {
    const root = '/tmp/out/mini-next'
    expect(isSkippedWatchPath(root, root)).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/out/mini-next/app/page.tsx')).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/out/mini-next/out/bundle.js')).toBe(true)
  })
})
