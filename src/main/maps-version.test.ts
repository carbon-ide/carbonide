import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mapsVersion } from './maps-version'

it('is the version of a download, and also counts the built code during development', () => {
  const host = join(mkdtempSync(join(tmpdir(), 'carbonide-maps-version-')), 'host.js')
  writeFileSync(host, 'first')
  expect(mapsVersion('1.2.3', true, host)).toBe('1.2.3')

  const first = mapsVersion('1.2.3', false, host)
  expect(first).toMatch(/^1\.2\.3\+/)
  expect(mapsVersion('1.2.3', false, host)).toBe(first)
  writeFileSync(host, 'second')
  expect(mapsVersion('1.2.3', false, host)).not.toBe(first)
})
