import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isVisual } from '../shared/visual'
import { buildVisual, pageText } from './visuals'

function folder() {
  const base = mkdtempSync(join(tmpdir(), 'carbonide-visual-'))
  const root = join(base, 'run')
  mkdirSync(join(root, 'my images'), { recursive: true })
  writeFileSync(join(root, 'my images/a.png'), 'PNG')
  writeFileSync(join(root, 'logo.svg'), '<svg/>')
  writeFileSync(join(base, 'secret.png'), 'SECRET')
  return { base, root }
}

const PNG = `data:image/png;base64,${Buffer.from('PNG').toString('base64')}`
const SVG = `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`

function built(html: string, root: string) {
  const result = buildVisual({ title: 'Chart', html }, root)
  if (!result.ok) {
    throw new Error(result.error)
  }
  return result
}

describe('buildVisual', () => {
  it('puts local images into the page', () => {
    const { root } = folder()
    const html = [
      '<img alt="a > b" src="my%20images/a.png">',
      `<img src='${pathToFileURL(join(root, 'logo.svg')).href}'>`,
      `<div style="background: url('logo.svg')"></div>`,
      '<style>b { background: url(logo.svg#x) }</style>'
    ].join('\n')
    const { visual, problems } = built(html, root)
    expect(visual.html).toBe(
      [
        `<img alt="a > b" src="${PNG}">`,
        `<img src="${SVG}">`,
        `<div style="background: url(${SVG})"></div>`,
        `<style>b { background: url(${SVG}) }</style>`
      ].join('\n')
    )
    expect(problems).toEqual([])
    expect(isVisual(visual)).toBe(true)
  })

  it('leaves out what it may not read, and says why', () => {
    const { base, root } = folder()
    if (process.platform !== 'win32') {
      symlinkSync(join(base, 'secret.png'), join(root, 'link.png'))
    } else {
      writeFileSync(join(root, 'link.png'), 'x'.repeat(2_100_000))
    }
    writeFileSync(join(root, 'big.png'), 'x'.repeat(2_100_000))
    writeFileSync(join(root, '.env.txt'), 'KEY=1')
    const sources = ['../secret.png', 'link.png', 'big.png', '.env.txt', 'gone.png', 'http://192.168.0.1/a.png', PNG]
    const html = sources.map((source) => `<img src="${source}">`).join('')
    const { visual, problems } = built(html, root)
    expect(visual.html).toBe(html)
    expect(visual.html).not.toContain(Buffer.from('SECRET').toString('base64'))
    expect(problems).toHaveLength(6)
    expect(problems.at(-1)).toContain('a visual has no network')
  })

  it('refuses HTML that is too long', () => {
    expect(buildVisual({ html: 'x'.repeat(500_001) }, folder().root)).toMatchObject({ ok: false })
  })

  it('saves the text that Find looks in', () => {
    const { root } = folder()
    expect(buildVisual({ title: 'Sales', html: '<p>x</p>', text: 'Up by 4%' }, root)).toMatchObject({
      visual: { title: 'Sales', text: 'Sales\nUp by 4%' }
    })
    const html = '<head><title>No</title></head><style>p{}</style><h1>Q&amp;A</h1><p>One <b>two</b></p><script>no()</script>'
    expect(pageText(html)).toBe('Q&A\nOne two')
    expect(built(html, root).visual.text).toBe('Chart\nQ&A\nOne two')
  })
})
