import { describe, expect, it } from 'vitest'
import {
  APP_NAME,
  isAllowedRendererUrl,
  launchTokenMatches,
  rendererLaunchProbeUrl,
  resolveDevRendererUrl,
  resolvePreloadPath,
  shouldQuitOnAllWindowsClosed
} from './shell'

describe('shell constants', () => {
  it('exposes the Carbonide app name', () => {
    expect(APP_NAME).toBe('Carbonide')
  })
})

describe('shouldQuitOnAllWindowsClosed', () => {
  it('quits on Windows and Linux', () => {
    expect(shouldQuitOnAllWindowsClosed('win32')).toBe(true)
    expect(shouldQuitOnAllWindowsClosed('linux')).toBe(true)
  })

  it('keeps the app alive on macOS', () => {
    expect(shouldQuitOnAllWindowsClosed('darwin')).toBe(false)
  })

  it('quits for unknown platforms', () => {
    expect(shouldQuitOnAllWindowsClosed('')).toBe(true)
    expect(shouldQuitOnAllWindowsClosed('freebsd')).toBe(true)
  })
})

describe('resolvePreloadPath', () => {
  it('returns a trimmed preload path', () => {
    expect(resolvePreloadPath('  /tmp/preload.js  ')).toBe('/tmp/preload.js')
  })

  it('rejects an empty preload path', () => {
    expect(() => resolvePreloadPath('')).toThrow('Preload path is required')
    expect(() => resolvePreloadPath('   ')).toThrow('Preload path is required')
  })
})

describe('launch token probe', () => {
  it('builds the local probe URL and accepts only the matching token', () => {
    expect(rendererLaunchProbeUrl('http://localhost:5173/')).toBe(
      'http://localhost:5173/__carbonide-launch'
    )
    expect(launchTokenMatches('abc', 'abc\n')).toBe(true)
    expect(launchTokenMatches('abc', 'other')).toBe(false)
    expect(launchTokenMatches(undefined, 'abc')).toBe(false)
  })
})

describe('resolveDevRendererUrl', () => {
  it('returns a local Vite URL during unpackaged development', () => {
    expect(resolveDevRendererUrl('http://localhost:5173', false)).toBe('http://localhost:5173')
    expect(resolveDevRendererUrl('http://127.0.0.1:5173/', false)).toBe('http://127.0.0.1:5173/')
  })

  it('ignores the override in packaged builds', () => {
    expect(resolveDevRendererUrl('http://localhost:5173', true)).toBeUndefined()
  })

  it('rejects remote, empty, and malformed overrides', () => {
    expect(resolveDevRendererUrl('https://example.com', false)).toBeUndefined()
    expect(resolveDevRendererUrl('file:///tmp/index.html', false)).toBeUndefined()
    expect(resolveDevRendererUrl('not a url', false)).toBeUndefined()
    expect(resolveDevRendererUrl('', false)).toBeUndefined()
    expect(resolveDevRendererUrl(undefined, false)).toBeUndefined()
  })
})

describe('isAllowedRendererUrl', () => {
  it('allows only the bundled renderer file URL', () => {
    const bundled = 'file:///app/out/renderer/index.html'

    expect(isAllowedRendererUrl(bundled, undefined, bundled)).toBe(true)
    expect(isAllowedRendererUrl(`${bundled}#section`, undefined, bundled)).toBe(true)
    expect(
      isAllowedRendererUrl('file:///app/out/renderer/other.html', undefined, bundled)
    ).toBe(false)
    expect(isAllowedRendererUrl(bundled)).toBe(false)
  })

  it('allows the Vite dev server origin', () => {
    expect(
      isAllowedRendererUrl('http://localhost:5173/index.html', 'http://localhost:5173')
    ).toBe(true)
  })

  it('blocks unexpected origins and malformed URLs', () => {
    expect(isAllowedRendererUrl('https://example.com', 'http://localhost:5173')).toBe(false)
    expect(isAllowedRendererUrl('http://localhost:5173')).toBe(false)
    expect(isAllowedRendererUrl('not a url', 'http://localhost:5173')).toBe(false)
  })

  it('blocks a cross-origin redirect away from the Vite server', () => {
    expect(isAllowedRendererUrl('https://evil.example/phish', 'http://localhost:5173')).toBe(
      false
    )
  })
})
