import type { Size } from '../board'
import type { CodePart } from '../heads'

/**
 * The text of a card in the lines that it is drawn in. The layout has to know how tall a card is before the card is on
 * screen, so the lines are made here and the card draws exactly these.
 */
export type CardText = {
  name: string[]
  text: string[]
  /** What a model has, each with its type. A long one takes two lines, and then one of the two is empty. */
  rows: Array<{ name: string; type: string }>
  foot: string[]
  height: number
}

/** The code that an open card shows. `parts` is null when the file could not be read. */
export type CardCode = { firstLine: number; parts: CodePart[][] | null }

export const CARD_WIDTH = 232
/** Lines meet the side of a card down to here, so no card is less tall. */
export const MIN_CARD: Size = { width: CARD_WIDTH, height: 74 }

/** Every letter has one width. The fonts to choose from differ a little, and this is enough for all of them. */
const LETTER = 0.62
/** Without the border and the space at both sides. */
const ROOM = CARD_WIDTH - 24
/** An icon stands beside the name, with the gap before it. */
const ICON_ROOM = 26
const nameLetters = (hasIcon: boolean): number => Math.floor((ROOM - (hasIcon ? ICON_ROOM : 0)) / (12.5 * LETTER))
const TEXT_LETTERS = Math.floor(ROOM / (11 * LETTER))
/** The same as in the styles of `flow-card`. */
const NAME_LINE = 17
const TEXT_LINE = 16
const AROUND_NAME = 15
const AROUND_TEXT = 11
const BORDERS = 2
/** The same as in the styles of `flow-card__code`. */
const AROUND_CODE = 13
const CODE_ACTIONS = 30
/** More code than this scrolls inside the card. */
const MAX_CODE_LINES = 36
const MAX_CODE_LETTERS = 100
const SCROLLBAR = 12

/** Letters of Chinese, Japanese and Korean and most pictures take the place of two. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u
const widthOf = (text: string): number => [...text].reduce((width, letter) => width + (WIDE.test(letter) ? 2 : 1), 0)

/** Breaks between words. A word that is too long, such as an address, breaks after a sign in it or else anywhere. */
export function linesOf(text: string, room: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && widthOf(line) + 1 + widthOf(word) <= room) {
      line += ` ${word}`
      continue
    }
    if (line) {
      lines.push(line)
    }
    line = ''
    // The signs stay with what is before them, but a slash begins the next part of an address.
    for (const piece of word.split(/(?=\/)|(?<=[._\-,:])/)) {
      if (widthOf(line) + widthOf(piece) <= room) {
        line += piece
        continue
      }
      if (line) {
        lines.push(line)
      }
      line = ''
      for (const letter of piece) {
        if (widthOf(line) + widthOf(letter) > room) {
          lines.push(line)
          line = ''
        }
        line += letter
      }
    }
  }
  return line ? [...lines, line] : lines
}

/** As many facts on a line as fit. A fact that fits on a line is never broken. */
function footOf(facts: readonly string[]): string[] {
  const lines: string[] = []
  for (const fact of facts.filter(Boolean)) {
    const together = `${lines.at(-1)} · ${fact}`
    if (lines.length > 0 && widthOf(together) <= TEXT_LETTERS) {
      lines[lines.length - 1] = together
    } else {
      lines.push(...linesOf(fact, TEXT_LETTERS))
    }
  }
  return lines
}

export function cardText(
  name: string,
  text: string | null,
  facts: readonly string[],
  fields: ReadonlyArray<{ name: string; type: string }> = [],
  hasIcon = false
): CardText {
  const lines = {
    name: linesOf(name, nameLetters(hasIcon)),
    text: linesOf(text ?? '', TEXT_LETTERS),
    rows: fields.flatMap((field) =>
      widthOf(field.name) + 2 + widthOf(field.type) <= TEXT_LETTERS
        ? [{ name: field.name, type: field.type }]
        : [
            ...linesOf(field.name, TEXT_LETTERS).map((own) => ({ name: own, type: '' })),
            ...linesOf(field.type, TEXT_LETTERS).map((type) => ({ name: '', type }))
          ]
    ),
    foot: footOf(facts)
  }
  const height =
    BORDERS + AROUND_NAME + lines.name.length * NAME_LINE + AROUND_TEXT + (lines.text.length + lines.rows.length + lines.foot.length) * TEXT_LINE
  return { ...lines, height: Math.max(MIN_CARD.height, height) }
}

/** How much a card grows for its code. */
export function codeSize({ firstLine, parts }: CardCode): Size {
  if (!parts) {
    return { width: CARD_WIDTH, height: AROUND_CODE + TEXT_LINE * 2 + CODE_ACTIONS }
  }
  const longest = Math.max(...parts.map((line) => widthOf(line.map(({ text }) => text).join(''))))
  const letters = Math.min(longest, MAX_CODE_LETTERS) + String(firstLine + parts.length).length + 3
  return {
    width: Math.max(CARD_WIDTH, Math.ceil(letters * 11 * LETTER) + 24 + (parts.length > MAX_CODE_LINES ? SCROLLBAR : 0)),
    height:
      AROUND_CODE + Math.min(parts.length, MAX_CODE_LINES) * TEXT_LINE + CODE_ACTIONS + (longest > MAX_CODE_LETTERS ? SCROLLBAR : 0)
  }
}
