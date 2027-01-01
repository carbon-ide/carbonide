/** Draws the icons of the app from the one vector file. */
import { readFileSync } from 'node:fs'
import { Resvg } from '@resvg/resvg-js'

/** What macOS needs. electron-builder makes the smaller sizes and the other formats from it. */
export const ICON_SIZE = 1024
/** The tile of an icon in the Dock is smaller than its image, or it would look larger than the ones next to it. */
const MAC_TILE = 824

function draw(svg) {
  return new Resvg(svg, { fitTo: { mode: 'width', value: ICON_SIZE } }).render().asPng()
}

export function drawIcons(svgFile) {
  const svg = readFileSync(svgFile, 'utf8').replace(/^<\?xml[^>]*\?>\s*/, '')
  const [size] = /width="\d+" height="\d+"/.exec(svg) ?? []
  if (!size) {
    throw new Error(`${svgFile} does not say its width and height.`)
  }
  const edge = (ICON_SIZE - MAC_TILE) / 2
  const tile = svg.replace(size, `x="${edge}" y="${edge}" width="${MAC_TILE}" height="${MAC_TILE}"`)
  return {
    icon: draw(svg),
    mac: draw(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 ${ICON_SIZE} ${ICON_SIZE}">${tile}</svg>`
    )
  }
}
