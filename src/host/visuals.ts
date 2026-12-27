import { extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_VISUAL_HTML, MAX_VISUAL_TEXT, MAX_VISUAL_TITLE, type Visual } from '../shared/visual'
import { readContainedFile } from './contained-file'

const MAX_HTML = 500_000
/** All images of one visual together, in bytes. */
const MAX_IMAGES = 2_000_000

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml'
}

export type VisualInput = { title?: string; html: string; text?: string }

export type BuiltVisual = { ok: true; visual: Visual; problems: string[] } | { ok: false; error: string }

/** The text of a page without its markup, scripts, and styles. */
export function pageText(html: string): string {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' }
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|template|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(?:br|\/(?:p|div|li|tr|h[1-6]|section|table))\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_whole, name: string) => entities[name] ?? '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n')
    .trim()
}

/** The path that a reference in the page leads to. Null when it is no file. */
function localPath(reference: string, root: string): string | null {
  const target = reference.trim()
  if (/^file:/i.test(target)) {
    try {
      return fileURLToPath(target)
    } catch {
      return null
    }
  }
  if (!target || target.startsWith('#') || target.startsWith('//') || /^[a-z][a-z\d+.-]+:/i.test(target)) {
    return null
  }
  const path = target.replace(/[?#].*$/, '')
  try {
    return resolve(root, decodeURIComponent(path))
  } catch {
    // A percent sign can be a part of the name.
    return resolve(root, path)
  }
}

/** Puts the images of the page into it. Only images inside `root` are read, because the agent works there. */
function withImages(html: string, root: string): { html: string; problems: string[] } {
  const problems = new Set<string>()
  let room = MAX_IMAGES
  const embed = (reference: string): string | null => {
    const path = localPath(reference, root)
    if (path === null) {
      if (/^(?:https?:)?\/\//i.test(reference.trim())) {
        problems.add(`${reference} was not loaded, because a visual has no network.`)
      }
      return null
    }
    const type = IMAGE_TYPES[extname(path).toLowerCase()]
    if (!type) {
      problems.add(`${reference} is not an image that a visual can show.`)
      return null
    }
    const read = readContainedFile(root, path, { maxBytes: room, encoding: 'latin1' })
    if (read.status !== 'ok') {
      const reason = {
        missing: 'was not found',
        'too-large': `does not fit, because the images of a visual can have ${MAX_IMAGES / 1_000_000} MB together`,
        unreadable: 'is not a readable file in your working folder'
      }[read.status]
      problems.add(`${reference} ${reason}.`)
      return null
    }
    room -= read.text.length
    return `data:${type};base64,${Buffer.from(read.text, 'latin1').toString('base64')}`
  }
  const embedded = html
    .replace(
      /(<(?:img|image|input|video)\b(?:[^>"']|"[^"]*"|'[^']*')*?\s(?:src|poster|href|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
      (whole, before: string, double?: string, single?: string) => {
        const data = embed(double ?? single ?? '')
        return data ? `${before}"${data}"` : whole
      }
    )
    .replace(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi, (whole, double?: string, single?: string, bare?: string) => {
      const data = embed(double ?? single ?? bare ?? '')
      // Without quotes, it also fits inside a style attribute.
      return data ? `url(${data})` : whole
    })
  return { html: embedded, problems: [...problems] }
}

/** Makes a page that needs nothing but itself. `root` is the folder that the agent works in. */
export function buildVisual({ title, html, text }: VisualInput, root: string): BuiltVisual {
  if (html.length > MAX_HTML) {
    return { ok: false, error: `The HTML of a visual can have ${MAX_HTML} characters. Images in files do not count.` }
  }
  const named = (title ?? 'Visual').replace(/\s+/g, ' ').slice(0, MAX_VISUAL_TITLE)
  const page = withImages(html, root)
  if (page.html.length > MAX_VISUAL_HTML) {
    return { ok: false, error: 'The visual is too large with its images. Use fewer or smaller ones.' }
  }
  const said = (text ?? pageText(html)).slice(0, MAX_VISUAL_TEXT)
  return {
    ok: true,
    visual: { title: named, html: page.html, text: said ? `${named}\n${said}` : named },
    problems: page.problems
  }
}
