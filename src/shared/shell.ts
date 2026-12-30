export const APP_NAME = 'Carbonide'

export type { CarbonideApi } from './ipc'

export const DEFAULT_WINDOW_WIDTH = 1440
export const DEFAULT_WINDOW_HEIGHT = 900
export const MIN_WINDOW_WIDTH = 960
export const MIN_WINDOW_HEIGHT = 640

export function shouldQuitOnAllWindowsClosed(platform: string): boolean {
  return platform !== 'darwin'
}

export function resolvePreloadPath(preloadPath: string): string {
  const trimmed = preloadPath.trim()
  if (trimmed.length === 0) {
    throw new Error('Preload path is required')
  }
  return trimmed
}

export const DEV_LAUNCH_PROBE_PATH = '/__carbonide-launch'

export function rendererLaunchProbeUrl(rendererDevUrl: string): string {
  return new URL(DEV_LAUNCH_PROBE_PATH, rendererDevUrl).href
}

export function launchTokenMatches(expected: string | undefined, actual: string): boolean {
  return Boolean(expected) && actual.trim() === expected
}

export function resolveDevRendererUrl(
  rendererDevUrl: string | undefined,
  isPackaged: boolean
): string | undefined {
  if (isPackaged || !rendererDevUrl) {
    return undefined
  }

  try {
    const parsed = new URL(rendererDevUrl)
    const isLocalHost =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'

    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLocalHost) {
      return rendererDevUrl
    }
  } catch {
    return undefined
  }

  return undefined
}

function isSameFileDocument(url: string, bundledRendererUrl: string): boolean {
  const candidate = new URL(url)
  const allowed = new URL(bundledRendererUrl)

  return (
    candidate.protocol === 'file:' &&
    allowed.protocol === 'file:' &&
    candidate.hostname === allowed.hostname &&
    decodeURIComponent(candidate.pathname) === decodeURIComponent(allowed.pathname)
  )
}

export function isAllowedRendererUrl(
  url: string,
  rendererDevUrl?: string,
  bundledRendererUrl?: string
): boolean {
  try {
    const parsed = new URL(url)

    if (parsed.protocol === 'file:') {
      return Boolean(bundledRendererUrl) && isSameFileDocument(url, bundledRendererUrl as string)
    }

    if (!rendererDevUrl) {
      return false
    }

    return parsed.origin === new URL(rendererDevUrl).origin
  } catch {
    return false
  }
}
