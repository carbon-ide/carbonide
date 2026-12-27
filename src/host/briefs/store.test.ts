import { readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { readSmallFile } from './store'

describe('readSmallFile', () => {
  it.skipIf(process.platform !== 'linux')('refuses a file that reports size 0 but holds more than the limit', () => {
    // The kernel makes up the text of this file while it is read, so it has no size.
    const file = '/proc/kallsyms'
    expect(statSync(file).size).toBe(0)
    expect(readFileSync(file).length).toBeGreaterThan(1024 * 1024)
    expect(readSmallFile(file)).toEqual({ ok: false, error: 'is too large' })
  })
})
