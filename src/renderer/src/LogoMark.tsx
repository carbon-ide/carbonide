import type { ReactElement } from 'react'

/** The mark in the color of the text around it. It is drawn to be sharp at 24 pixels. */
export function LogoMark({ size }: { size: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden focusable={false}>
      <path
        d="M0 0L24 0L24 24L0 24ZM1.5 1.5L22.5 1.5L22.5 22.5L1.5 22.5ZM20.83 13L16.5 10.5L12.17 13L12.17 18L16.5 20.5L20.83 18L18.54 16.68L16.5 17.85L14.46 16.68L14.46 14.32L16.5 13.15L18.54 14.32ZM5.5 4L7 4.75L7 6.25L5.5 7L4 6.25L4 4.75ZM9.5 4L11 4.75L11 6.25L9.5 7L8 6.25L8 4.75ZM5.5 8L7 8.75L7 10.25L5.5 11L4 10.25L4 8.75ZM9.5 8L11 8.75L11 10.25L9.5 11L8 10.25L8 8.75ZM5.5 12L7 12.75L7 14.25L5.5 15L4 14.25L4 12.75ZM9.5 12L11 12.75L11 14.25L9.5 15L8 14.25L8 12.75Z"
        fill="currentColor"
        fillRule="evenodd"
      />
    </svg>
  )
}
