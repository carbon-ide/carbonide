import type { ReactElement } from 'react'

/** The mark in the color of the text around it. It is drawn to be sharp at 24 pixels. */
export function LogoMark({ size }: { size: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden focusable={false}>
      <path
        d="M0 0L24 0L24 24L0 24ZM1.5 1.5L22.5 1.5L22.5 22.5L1.5 22.5ZM20.83 13L16.5 10.5L12.17 13L12.17 18L16.5 20.5L20.83 18L18.54 16.68L16.5 17.85L14.46 16.68L14.46 14.32L16.5 13.15L18.54 14.32ZM5.25 4L6.5 4.63L6.5 5.88L5.25 6.5L4 5.88L4 4.63ZM9.25 4L10.5 4.63L10.5 5.88L9.25 6.5L8 5.88L8 4.63ZM5.25 8L6.5 8.63L6.5 9.88L5.25 10.5L4 9.88L4 8.63ZM9.25 8L10.5 8.63L10.5 9.88L9.25 10.5L8 9.88L8 8.63ZM5.25 12L6.5 12.63L6.5 13.88L5.25 14.5L4 13.88L4 12.63ZM9.25 12L10.5 12.63L10.5 13.88L9.25 14.5L8 13.88L8 12.63Z"
        fill="currentColor"
        fillRule="evenodd"
      />
    </svg>
  )
}
