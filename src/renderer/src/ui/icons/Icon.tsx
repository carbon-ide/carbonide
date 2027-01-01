import type { ReactElement, SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & {
  size: 12 | 16 | 20
}

export const LINE_WIDTH = 1.2
/** For window, panel and close icons. */
export const THIN_LINE_WIDTH = 1

/**
 * Makes an icon from lines on a grid of 16. The lines keep their width at every size. A shape without an area is a dot.
 */
function lineIcon(d: string, width: number = LINE_WIDTH): (props: IconProps) => ReactElement {
  return function LineIcon({ size, ...rest }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden
        focusable={false}
        {...rest}
      >
        <path
          d={d}
          stroke="currentColor"
          strokeWidth={width}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    )
  }
}

const CIRCLE = 'M14 8A6 6 0 1 1 2 8A6 6 0 1 1 14 8Z'

export const PlusIcon = lineIcon('M8 2.5V13.5M2.5 8H13.5')
export const MagnifyingGlassIcon = lineIcon('M12 7A5 5 0 1 1 2 7A5 5 0 1 1 12 7ZM10.6 10.6L14 14')
export const CheckIcon = lineIcon('M2.5 8.5L6 12L13.5 4.5')
export const CaretDownIcon = lineIcon('M3.5 6L8 10.5L12.5 6')
export const CaretRightIcon = lineIcon('M6 3.5L10.5 8L6 12.5')
export const ArrowUpIcon = lineIcon('M8 13V3M3.8 7.2L8 3L12.2 7.2')
export const CircleIcon = lineIcon(CIRCLE)
export const CheckCircleIcon = lineIcon(`${CIRCLE}M5.2 8.3L7.2 10.3L10.8 6.2`)
export const XCircleIcon = lineIcon(`${CIRCLE}M6 6L10 10M10 6L6 10`)
export const WarningCircleIcon = lineIcon(`${CIRCLE}M8 4.8V8.6M8 11V11.01`)
export const ClockIcon = lineIcon(`${CIRCLE}M8 4.6V8L10.4 9.6`)
export const MoreIcon = lineIcon(
  'M4 8A0.6 0.6 0 1 1 2.8 8A0.6 0.6 0 1 1 4 8ZM8.6 8A0.6 0.6 0 1 1 7.4 8A0.6 0.6 0 1 1 8.6 8ZM13.2 8A0.6 0.6 0 1 1 12 8A0.6 0.6 0 1 1 13.2 8Z'
)
export const SpinnerGapIcon = lineIcon(
  'M8 1.5V4M8 12V14.5M1.5 8H4M12 8H14.5M3.4 3.4L5.2 5.2M10.8 10.8L12.6 12.6M3.4 12.6L5.2 10.8M10.8 5.2L12.6 3.4'
)
export const LoaderIcon = lineIcon('M14 8A6 6 0 1 1 9.85 2.3')
export const CubeIcon = lineIcon('M8 1.8L13.5 4.9V11.1L8 14.2L2.5 11.1V4.9ZM2.5 4.9L8 8L13.5 4.9M8 8V14.2')
export const PlayIcon = lineIcon('M4.5 2.8L13 8L4.5 13.2Z')
export const StopIcon = lineIcon('M4 3H12A1 1 0 0 1 13 4V12A1 1 0 0 1 12 13H4A1 1 0 0 1 3 12V4A1 1 0 0 1 4 3Z')
export const ArrowClockwiseIcon = lineIcon('M14 3V6.5H10.5M13.7 6.3A6 6 0 1 0 12.2 12.3')
export const GearIcon = lineIcon(
  'M10.2 8A2.2 2.2 0 1 1 5.8 8A2.2 2.2 0 1 1 10.2 8Z' +
    'M6.8 1.8H9.2L9.6 3.6L10.9 4.3L12.6 3.7L13.8 5.8L12.5 7.1V8.9L13.8 10.2L12.6 12.3L10.9 11.7L9.6 12.4L9.2 14.2' +
    'H6.8L6.4 12.4L5.1 11.7L3.4 12.3L2.2 10.2L3.5 8.9V7.1L2.2 5.8L3.4 3.7L5.1 4.3L6.4 3.6Z'
)
export const FolderIcon = lineIcon(
  'M2 4A1 1 0 0 1 3 3H5.9L7.6 4.8H13A1 1 0 0 1 14 5.8V12A1 1 0 0 1 13 13H3A1 1 0 0 1 2 12Z'
)
export const FolderOpenIcon = lineIcon(
  'M2 12.8V4A1 1 0 0 1 3 3H5.9L7.6 4.8H12A1 1 0 0 1 13 5.8V7M2 12.8L3.9 7H15L13.1 13H2.2'
)
export const FileIcon = lineIcon('M9.5 2H4A1 1 0 0 0 3 3V13A1 1 0 0 0 4 14H12A1 1 0 0 0 13 13V5.5ZM9.5 2V5.5H13')
export const CodeIcon = lineIcon('M5.5 4.5L2 8L5.5 11.5M10.5 4.5L14 8L10.5 11.5')
export const TableIcon = lineIcon('M2.5 3H13.5V13H2.5ZM2.5 6.3H13.5M6.5 6.3V13')
export const CopyIcon = lineIcon('M5.5 5.5V2.5H13.5V10.5H10.5M2.5 5.5H10.5V13.5H2.5Z')
export const TrashIcon = lineIcon(
  'M2.5 4H13.5M5.5 4V2.5A1 1 0 0 1 6.5 1.5H9.5A1 1 0 0 1 10.5 2.5V4M3.8 4V13A1 1 0 0 0 4.8 14H11.2A1 1 0 0 0 12.2 13V4M6.5 6.8V11.2M9.5 6.8V11.2'
)
export const PencilIcon = lineIcon('M2.8 13.2L3.4 10.4L10.8 3L13 5.2L5.6 12.6ZM9.3 4.5L11.5 6.7')
export const TerminalIcon = lineIcon('M2.5 4L7 8L2.5 12M7.5 12H13.5')

export const SidebarIcon = lineIcon(
  'M3 3H13A1 1 0 0 1 14 4V12A1 1 0 0 1 13 13H3A1 1 0 0 1 2 12V4A1 1 0 0 1 3 3ZM6 3V13',
  THIN_LINE_WIDTH
)
export const BottomPanelIcon = lineIcon(
  'M3 3H13A1 1 0 0 1 14 4V12A1 1 0 0 1 13 13H3A1 1 0 0 1 2 12V4A1 1 0 0 1 3 3ZM2 9.5H14',
  THIN_LINE_WIDTH
)
export const RightPanelIcon = lineIcon(
  'M3 3H13A1 1 0 0 1 14 4V12A1 1 0 0 1 13 13H3A1 1 0 0 1 2 12V4A1 1 0 0 1 3 3ZM10 3V13',
  THIN_LINE_WIDTH
)
export const MinimizeIcon = lineIcon('M3 8H13', THIN_LINE_WIDTH)
export const MaximizeIcon = lineIcon('M3.5 3.5H12.5V12.5H3.5Z', THIN_LINE_WIDTH)
export const RestoreIcon = lineIcon('M3 5.5H10.5V13H3ZM5.5 5.5V3H13V10.5H10.5', THIN_LINE_WIDTH)
export const ChatIcon = lineIcon('M3 3H13A1 1 0 0 1 14 4V10A1 1 0 0 1 13 11H7L4 13.5V11H3A1 1 0 0 1 2 10V4A1 1 0 0 1 3 3Z')
/** A plus above a minus, for added and removed lines. */
export const ChangesIcon = lineIcon('M8 2.5V9.5M4.5 6H11.5M4.5 13H11.5')
export const MapIcon = lineIcon('M2 2.5H7V6.5H2ZM9 9.5H14V13.5H9ZM4.5 6.5V10.5A1 1 0 0 0 5.5 11.5H9')
export const BranchIcon = lineIcon(
  'M6 3.5A1.5 1.5 0 1 1 3 3.5A1.5 1.5 0 1 1 6 3.5ZM6 12.5A1.5 1.5 0 1 1 3 12.5A1.5 1.5 0 1 1 6 12.5Z' +
    'M13 3.5A1.5 1.5 0 1 1 10 3.5A1.5 1.5 0 1 1 13 3.5ZM4.5 5V11M11.5 5V6A2 2 0 0 1 9.5 8H4.5'
)
export const LockIcon = lineIcon('M4 7H12A1 1 0 0 1 13 8V13H3V8A1 1 0 0 1 4 7ZM5.5 7V5A2.5 2.5 0 0 1 10.5 5V7')
export const CloseIcon =lineIcon('M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5', THIN_LINE_WIDTH)
