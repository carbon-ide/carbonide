import { forwardRef, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react'
import {
  CaretDownIcon,
  CaretRightIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon
} from './icons/Icon'

export type TreeItemKind = 'folder' | 'file'

export type TreeItemProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  label: ReactNode
  /** Shown at the end of the row. */
  meta?: ReactNode
  changed?: boolean
  kind?: TreeItemKind
  expanded?: boolean
  selected?: boolean
  hovered?: boolean
}

export const TreeItem = forwardRef<HTMLButtonElement, TreeItemProps>(function TreeItem(
  {
    label,
    meta,
    changed = false,
    kind = 'folder',
    expanded = false,
    selected = false,
    hovered = false,
    className,
    type = 'button',
    ...rest
  },
  ref
): ReactElement {
  const folder = kind === 'folder'
  const classes = [
    'ui-tree-item',
    folder ? 'ui-tree-item--folder' : 'ui-tree-item--file',
    expanded ? 'ui-tree-item--expanded' : '',
    selected ? 'ui-tree-item--selected' : '',
    hovered ? 'ui-tree-item--hovered' : '',
    changed ? 'ui-tree-item--changed' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <button ref={ref} type={type} className={classes} {...rest}>
      {folder ? (
        <span className="ui-tree-item__caret" aria-hidden="true">
          {expanded ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
        </span>
      ) : (
        <span className="ui-tree-item__caret ui-tree-item__caret--spacer" aria-hidden="true" />
      )}
      <span className="ui-tree-item__icon" aria-hidden="true">
        {folder ? (
          expanded ? (
            <FolderOpenIcon size={16} />
          ) : (
            <FolderIcon size={16} />
          )
        ) : (
          <FileIcon size={16} />
        )}
      </span>
      <span className="ui-tree-item__label">{label}</span>
      {meta ? <span className="ui-tree-item__meta">{meta}</span> : null}
    </button>
  )
})
