import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mapsVersion } from './maps-version'

it('changes with the version and with the built code', () => {
  const host = join(mkdtempSync(join(tmpdir(), 'carbonide-maps-version-')), 'host.js')
  writeFileSync(host, 'first')
  const first = mapsVersion('1.2.3', host)
  expect(first).toMatch(/^1\.2\.3\+/)
  expect(mapsVersion('1.2.3', host)).toBe(first)
  expect(mapsVersion('1.2.4', host)).not.toBe(first)
  writeFileSync(host, 'second')
  expect(mapsVersion('1.2.3', host)).not.toBe(first)
})
