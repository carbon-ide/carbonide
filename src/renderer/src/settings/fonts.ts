import { CODE_FONTS, DEFAULT_APPEARANCE, type CodeFont } from '../../../shared/appearance'

/**
 * The fonts of the list that this computer has. A page cannot ask for them, but text in a font that is missing is as wide
 * as in the one that stands in for it.
 */
export function installedFonts(): CodeFont[] {
  const probe = document.createElement('span')
  probe.textContent = 'mmmmmmmmmmiiiiiiiiii0123456789'
  probe.setAttribute('aria-hidden', 'true')
  Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', fontSize: '72px', whiteSpace: 'pre' })
  document.body.append(probe)
  const width = (font: string): number => {
    probe.style.fontFamily = font
    return probe.offsetWidth
  }
  const plain = width('serif')
  const found = CODE_FONTS.filter((font) => font === DEFAULT_APPEARANCE.font || width(`"${font}", serif`) !== plain)
  probe.remove()
  return found
}
