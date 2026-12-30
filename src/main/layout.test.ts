import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  layoutFilePath,
  readProjectLayout,
  writeJsonFile,
  writeProjectLayoutCanvas
} from './layout'

const disk = vi.hoisted(() => ({ full: false }))

vi.mock('node:fs', async (importActual) => {
  const actual = await importActual<typeof import('node:fs')>()
  return {
    ...actual,
    /** A full disk takes a part of the file before the write fails. */
    writeFileSync: (...[path, data, options]: Parameters<typeof actual.writeFileSync>): void => {
      actual.writeFileSync(path, disk.full ? String(data).slice(0, 1) : data, options)
      if (disk.full) {
        throw new Error('The disk is full.')
      }
    }
  }
})

describe('writing a file as a whole', () => {
  it('leaves no temporary file behind when the write fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-write-'))
    writeJsonFile(join(dir, 'a.json'), '1')
    disk.full = true
    try {
      expect(() => writeJsonFile(join(dir, 'a.json'), '2')).toThrow('The disk is full.')
    } finally {
      disk.full = false
    }
    expect(readdirSync(dir)).toEqual(['a.json'])
    expect(readFileSync(join(dir, 'a.json'), 'utf8')).toBe('1\n')
  })

  it('leaves no temporary file behind when the rename fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-write-'))
    // A file cannot replace a folder.
    mkdirSync(join(dir, 'a.json'))
    expect(() => writeJsonFile(join(dir, 'a.json'), '1')).toThrow()
    expect(readdirSync(dir)).toEqual(['a.json'])
  })
})

describe('personal layout files', () => {
  it('round-trips moved cards for one project and keeps another project separate', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const first = mkdtempSync(join(tmpdir(), 'carbonide-project-a-'))
    const second = mkdtempSync(join(tmpdir(), 'carbonide-project-b-'))
    writeProjectLayoutCanvas(userData, first, 'app', { 'cap:pages': [12, 34] })
    writeProjectLayoutCanvas(userData, second, 'app', { 'cap:api': [56, 78] })

    expect(readProjectLayout(userData, first).canvases.app?.['cap:pages']).toEqual([12, 34])
    expect(readProjectLayout(userData, first).canvases.app?.['cap:api']).toBeUndefined()
    expect(readProjectLayout(userData, second).canvases.app?.['cap:api']).toEqual([56, 78])
    expect(readFileSync(layoutFilePath(userData, first), 'utf8')).toContain('"version": 4')
  })

  it('clears one canvas on reset and keeps the other canvases', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    writeProjectLayoutCanvas(userData, root, 'app', { 'cap:pages': [12, 34] })
    writeProjectLayoutCanvas(userData, root, 'feat:pages:blog', { 'route:/blog': [9, 9] })

    const reset = writeProjectLayoutCanvas(userData, root, 'app', {})
    expect(reset.canvases.app).toBeUndefined()
    expect(reset.canvases['feat:pages:blog']?.['route:/blog']).toEqual([9, 9])
    expect(readProjectLayout(userData, root).canvases.app).toBeUndefined()
    expect(readProjectLayout(userData, root).canvases['feat:pages:blog']?.['route:/blog']).toEqual([
      9, 9
    ])
  })

  it('writes a late save to the named project after a switch', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const first = mkdtempSync(join(tmpdir(), 'carbonide-project-a-'))
    const second = mkdtempSync(join(tmpdir(), 'carbonide-project-b-'))
    writeProjectLayoutCanvas(userData, first, 'app', { 'cap:pages': [1, 2] })
    writeProjectLayoutCanvas(userData, second, 'feat:pages:blog', { 'route:/blog': [9, 9] })
    writeProjectLayoutCanvas(userData, first, 'app', { 'cap:pages': [3, 4] })

    expect(readProjectLayout(userData, first).canvases.app?.['cap:pages']).toEqual([3, 4])
    expect(readProjectLayout(userData, second).canvases['feat:pages:blog']?.['route:/blog']).toEqual([
      9, 9
    ])
  })

  it('leaves an unreadable layout file in place', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    mkdirSync(join(userData, 'layouts'))
    const path = layoutFilePath(userData, root)
    const original = `${JSON.stringify({ version: 4, canvases: { app: { 'cap:pages': [1, 2] } } }, null, 2)}\n`
    writeFileSync(path, original)
    chmodSync(path, 0)
    try {
      expect(() => readProjectLayout(userData, root)).toThrow()
      expect(existsSync(path)).toBe(true)
      expect(readdirSync(join(userData, 'layouts')).some((name) => name.endsWith('.damaged'))).toBe(
        false
      )
    } finally {
      chmodSync(path, 0o644)
    }
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(readProjectLayout(userData, root).canvases.app?.['cap:pages']).toEqual([1, 2])
  })

  it('sets a damaged file aside, names it, and shows defaults', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    mkdirSync(join(userData, 'layouts'))
    const path = layoutFilePath(userData, root)
    writeFileSync(path, '{nope')
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const loaded = readProjectLayout(userData, root)
    expect(loaded.canvases).toEqual({})
    expect(loaded.writable).toBe(true)
    expect(loaded.notices[0]).toMatch(/set aside/)
    expect(error).toHaveBeenCalled()
    expect(readdirSync(join(userData, 'layouts')).some((name) => name.endsWith('.damaged'))).toBe(true)
    writeProjectLayoutCanvas(userData, root, 'app', { 'cap:pages': [8, 8] })
    expect(readProjectLayout(userData, root).canvases.app?.['cap:pages']).toEqual([8, 8])
    error.mockRestore()
  })

  it.each([
    '[]',
    '{"version":3,"canvases":{}}',
    '{"version":4}',
    '{"version":4,"canvases":{"app":{"cap:pages":[1]}}}',
    '{"version":4,"canvases":{"app":{"cap:pages":[1.5,2]}}}'
  ])('sets aside valid JSON it cannot use: %s', (text) => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    mkdirSync(join(userData, 'layouts'))
    const path = layoutFilePath(userData, root)
    writeFileSync(path, text)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const loaded = readProjectLayout(userData, root)
    error.mockRestore()

    expect(loaded.canvases).toEqual({})
    expect(loaded.writable).toBe(true)
    expect(loaded.notices[0]).toMatch(/set aside/)
    expect(readFileSync(`${path}.damaged`, 'utf8')).toBe(text)
  })

  it('returns the damaged-file notice when a save is the first read', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    mkdirSync(join(userData, 'layouts'))
    writeFileSync(layoutFilePath(userData, root), '{nope')
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const saved = writeProjectLayoutCanvas(userData, root, 'app', { 'cap:pages': [8, 8] })
    expect(saved.notices[0]).toMatch(/set aside/)
    expect(saved.canvases.app?.['cap:pages']).toEqual([8, 8])
    error.mockRestore()
  })

  it('leaves a newer layout file untouched and refuses to save over it', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    mkdirSync(join(userData, 'layouts'))
    const path = layoutFilePath(userData, root)
    const newer = `${JSON.stringify({ version: 5, canvases: { app: { 'cap:pages': [1, 1] } } }, null, 2)}\n`
    writeFileSync(path, newer)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const loaded = readProjectLayout(userData, root)
    expect(loaded.canvases).toEqual({})
    expect(loaded.writable).toBe(false)
    expect(loaded.notices[0]).toContain(path)
    expect(loaded.notices[0]).toContain('Cards you move now will not be saved.')
    expect(() => writeProjectLayoutCanvas(userData, root, 'app', { 'cap:pages': [2, 2] })).toThrow(
      /newer format/
    )
    expect(readFileSync(path, 'utf8')).toBe(newer)
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('ignores an existing .carbonide/layout.json and leaves it byte-identical', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    mkdirSync(join(root, '.carbonide'))
    const oldPath = join(root, '.carbonide/layout.json')
    const original = `${JSON.stringify({ version: 3, canvases: { app: { 'cap:pages': [9, 9] } } }, null, 2)}\n`
    writeFileSync(oldPath, original)
    writeProjectLayoutCanvas(userData, root, 'app', { 'cap:pages': [4, 5] })
    expect(readProjectLayout(userData, root).canvases.app?.['cap:pages']).toEqual([4, 5])
    expect(readFileSync(oldPath, 'utf8')).toBe(original)
  })

  it('keeps a damaged layout read-only when it cannot be set aside', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    const layouts = join(userData, 'layouts')
    mkdirSync(layouts)
    const path = layoutFilePath(userData, root)
    writeFileSync(path, '{nope')
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    chmodSync(layouts, 0o555)
    try {
      const loaded = readProjectLayout(userData, root)
      expect(loaded.writable).toBe(false)
      expect(loaded.notices[0]).toContain('could not be set aside')
      expect(loaded.notices[0]).toContain('Cards you move now will not be saved.')
      expect(existsSync(path)).toBe(true)
    } finally {
      chmodSync(layouts, 0o755)
      error.mockRestore()
    }
  })

  it('refuses a linked personal layout file by setting it aside', () => {
    const userData = mkdtempSync(join(tmpdir(), 'carbonide-userdata-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-project-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-layout-outside-'))
    mkdirSync(join(userData, 'layouts'))
    writeFileSync(
      join(outside, 'layout.json'),
      JSON.stringify({ version: 4, canvases: { app: { 'cap:pages': [9, 9] } } })
    )
    symlinkSync(join(outside, 'layout.json'), layoutFilePath(userData, root))
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const loaded = readProjectLayout(userData, root)
    expect(loaded.canvases).toEqual({})
    expect(loaded.notices.length).toBeGreaterThan(0)
    error.mockRestore()
  })
})
