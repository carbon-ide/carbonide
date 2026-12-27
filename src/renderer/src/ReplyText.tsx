import katex from 'katex'
import 'katex/dist/katex.min.css'
import { memo, useMemo, type ReactElement } from 'react'
import { textParts, type TextPart } from './transcriptText'

/** The attribute that holds the source of a formula, for Find and for quotes. */
export const FORMULA = 'data-formula'

const Formula = memo(function Formula({
  source,
  tex,
  display
}: { source: string } & NonNullable<TextPart['math']>): ReactElement {
  const html = useMemo(() => {
    try {
      // Without trust, a formula cannot add links, images, or HTML attributes.
      return katex.renderToString(tex, { displayMode: display, trust: false, strict: 'ignore', maxExpand: 500, maxSize: 20 })
    } catch {
      return null
    }
  }, [display, tex])
  return html === null ? (
    <>{source}</>
  ) : (
    <span
      {...{ [FORMULA]: source }}
      className={display ? 'chat-math chat-math--display' : 'chat-math'}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})

/** What the agent wrote, with links to files and with formulas. */
export function ReplyText({ text, onPreview }: { text: string; onPreview?: (path: string) => void }): ReactElement {
  const parts = useMemo(() => textParts(text), [text])
  return (
    <>
      {parts.map(({ text: source, path, math }, index) =>
        math ? (
          <Formula key={index} source={source} tex={math.tex} display={math.display} />
        ) : path && onPreview ? (
          <button key={index} type="button" className="chat-link" title={path} onClick={() => onPreview(path)}>
            {source}
          </button>
        ) : (
          source
        )
      )}
    </>
  )
}

/** The selected text as the agent wrote it. A formula shows other characters than its source. */
export function selectedSource(selection: Selection): string {
  const part = selection.rangeCount > 0 ? selection.getRangeAt(0).cloneContents() : null
  const formulas = part?.querySelectorAll(`[${FORMULA}]`)
  if (!part || !formulas?.length) {
    return selection.toString().trim()
  }
  for (const formula of formulas) {
    formula.replaceWith(formula.getAttribute(FORMULA) ?? '')
  }
  // The selection can go over several messages. Unlike `toString`, this text has no breaks between them, and it has the
  // labels of the buttons under each one. Only a link to a file is a button that belongs to the text.
  part.querySelectorAll('button:not(.chat-link)').forEach((button) => button.remove())
  part.querySelectorAll('p, li, div').forEach((block) => block.append('\n\n'))
  return (part.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim()
}
