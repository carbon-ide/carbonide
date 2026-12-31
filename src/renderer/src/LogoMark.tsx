import type { ReactElement } from 'react'

/** The small version of the mark, without the six hexagons, in the color of the text around it. */
export function LogoMark({ size }: { size: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 90 90" fill="none" aria-hidden focusable={false}>
      <path
        d="M0 0L90 0L90 90L0 90ZM7 7L83 7L83 83L7 83ZM70.11 30.5L45 16L19.89 30.5L19.89 59.5L45 74L70.11 59.5L57.56 52.25L45 59.5L32.44 52.25L32.44 37.75L45 30.5L57.56 37.75Z"
        fill="currentColor"
        fillRule="evenodd"
      />
    </svg>
  )
}
