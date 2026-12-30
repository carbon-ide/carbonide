import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import { TreeItem, type TreeItemKind } from './TreeItem'

export type TreeNode = {
  id: string
  label: ReactNode
  /** Shown while the pointer rests on the row. */
  title?: string
  kind?: TreeItemKind
  children?: TreeNode[]
  disabled?: boolean
  /** Shown at the end of the row. */
  meta?: ReactNode
  /** Marks a row that needs the user, such as a changed file. */
  changed?: boolean
  /** Added to the row. */
  className?: string
}

export type TreeProps = {
  nodes: TreeNode[]
  selectedId?: string | null
  defaultSelectedId?: string | null
  onSelectedChange?: (id: string) => void
  expandedIds?: string[]
  defaultExpandedIds?: string[]
  onExpandedChange?: (ids: string[]) => void
  /** A file was clicked, or Enter was pressed on it. Moving to it with the arrow keys only selects it. */
  onActivate?: (id: string) => void
  label?: string
  className?: string
}

type VisibleNode = {
  node: TreeNode
  depth: number
  parentId: string | null
  kind: TreeItemKind
  expanded: boolean
}

function nodeKind(node: TreeNode): TreeItemKind {
  if (node.kind) return node.kind
  return node.children ? 'folder' : 'file'
}

function collectVisible(
  nodes: TreeNode[],
  expanded: ReadonlySet<string>,
  depth: number,
  parentId: string | null,
  out: VisibleNode[]
): void {
  for (const node of nodes) {
    const kind = nodeKind(node)
    const isExpanded = kind === 'folder' && expanded.has(node.id)
    out.push({ node, depth, parentId, kind, expanded: isExpanded })
    if (isExpanded && node.children?.length) {
      collectVisible(node.children, expanded, depth + 1, node.id, out)
    }
  }
}

function toggleId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]
}

export function Tree({
  nodes,
  selectedId,
  defaultSelectedId = null,
  onSelectedChange,
  expandedIds,
  defaultExpandedIds = [],
  onExpandedChange,
  onActivate,
  label = 'Tree',
  className
}: TreeProps): ReactElement {
  const selectedControlled = selectedId !== undefined
  const expandedControlled = expandedIds !== undefined
  const [uncontrolledSelected, setUncontrolledSelected] = useState<string | null>(defaultSelectedId)
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState<string[]>(defaultExpandedIds)
  const currentSelected = selectedControlled ? selectedId : uncontrolledSelected
  const currentExpanded = expandedControlled ? expandedIds : uncontrolledExpanded
  const expandedSet = useMemo(() => new Set(currentExpanded), [currentExpanded])
  const visible = useMemo(() => {
    const items: VisibleNode[] = []
    collectVisible(nodes, expandedSet, 0, null, items)
    return items
  }, [expandedSet, nodes])
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())
  /** The row that had the focus when React detached it. Most rows are attached again in the same update. */
  const detachedFocus = useRef<string | null>(null)
  const lastVisible = useRef(visible)

  const focusId = useCallback((id: string | null) => {
    if (!id) return
    itemRefs.current.get(id)?.focus()
  }, [])

  const setExpanded = useCallback(
    (next: string[]) => {
      if (!expandedControlled) setUncontrolledExpanded(next)
      onExpandedChange?.(next)
    },
    [expandedControlled, onExpandedChange]
  )

  const setSelected = useCallback(
    (id: string) => {
      if (!selectedControlled) setUncontrolledSelected(id)
      onSelectedChange?.(id)
    },
    [onSelectedChange, selectedControlled]
  )

  // When the row with the focus goes away, the focus moves to the nearest row instead of leaving the tree.
  useLayoutEffect(() => {
    const id = detachedFocus.current
    const before = lastVisible.current
    detachedFocus.current = null
    lastVisible.current = visible
    if (id === null || itemRefs.current.has(id)) return
    const index = before.findIndex((item) => item.node.id === id)
    if (index < 0) return
    const enabled = new Map(visible.filter((item) => !item.node.disabled).map((item) => [item.node.id, item]))
    const parentId = before[index]?.parentId
    const near = [...before.slice(index + 1), ...before.slice(0, index).reverse()].find((item) =>
      enabled.has(item.node.id)
    )
    // A folder that closed around the row stands for it.
    const next = parentId && enabled.get(parentId)?.expanded === false ? parentId : near?.node.id
    if (!next) return
    setSelected(next)
    focusId(next)
  })

  const activate = useCallback(
    (item: VisibleNode) => {
      if (item.node.disabled) return
      setSelected(item.node.id)
      if (item.kind === 'folder') {
        setExpanded(toggleId(currentExpanded, item.node.id))
      } else {
        onActivate?.(item.node.id)
      }
    },
    [currentExpanded, onActivate, setExpanded, setSelected]
  )

  const move = useCallback(
    (fromId: string, delta: number) => {
      const enabled = visible.filter((item) => !item.node.disabled)
      const index = enabled.findIndex((item) => item.node.id === fromId)
      if (index < 0) return
      const next = enabled[index + delta]
      if (!next) return
      setSelected(next.node.id)
      focusId(next.node.id)
    },
    [focusId, setSelected, visible]
  )

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      const currentId = target.closest('[data-tree-id]')?.getAttribute('data-tree-id')
      if (!currentId) return
      const item = visible.find((entry) => entry.node.id === currentId)
      if (!item) return

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        move(currentId, 1)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        move(currentId, -1)
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        const first = visible.find((entry) => !entry.node.disabled)
        if (!first) return
        setSelected(first.node.id)
        focusId(first.node.id)
        return
      }
      if (event.key === 'End') {
        event.preventDefault()
        const last = [...visible].reverse().find((entry) => !entry.node.disabled)
        if (!last) return
        setSelected(last.node.id)
        focusId(last.node.id)
        return
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        if (item.kind !== 'folder' || item.node.disabled) return
        if (!item.expanded) {
          setExpanded(toggleId(currentExpanded, item.node.id))
          return
        }
        const child = item.node.children?.find((childNode) => !childNode.disabled)
        if (!child) return
        setSelected(child.id)
        focusId(child.id)
        return
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        if (item.kind === 'folder' && item.expanded) {
          setExpanded(toggleId(currentExpanded, item.node.id))
          return
        }
        if (!item.parentId) return
        setSelected(item.parentId)
        focusId(item.parentId)
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        activate(item)
      }
    },
    [activate, currentExpanded, focusId, move, setExpanded, setSelected, visible]
  )

  const tabStopId =
    (currentSelected && visible.some((item) => item.node.id === currentSelected)
      ? currentSelected
      : visible.find((item) => !item.node.disabled)?.node.id) ?? null

  const classes = ['ui-tree', className].filter(Boolean).join(' ')

  return (
    <div className={classes} role="tree" aria-label={label} onKeyDown={onKeyDown}>
      {visible.map((item) => {
        const selected = currentSelected === item.node.id
        return (
          <div key={item.node.id} className="ui-tree__row" role="none">
            {item.depth > 0 ? (
              <span
                className="ui-tree__indent"
                style={{ width: item.depth * 16 }}
                aria-hidden="true"
              />
            ) : null}
            <TreeItem
              ref={(element) => {
                if (element) itemRefs.current.set(item.node.id, element)
                else {
                  if (itemRefs.current.get(item.node.id) === document.activeElement) {
                    detachedFocus.current = item.node.id
                  }
                  itemRefs.current.delete(item.node.id)
                }
              }}
              label={item.node.label}
              title={item.node.title}
              meta={item.node.meta}
              changed={item.node.changed}
              className={item.node.className}
              kind={item.kind}
              expanded={item.expanded}
              selected={selected}
              disabled={item.node.disabled}
              role="treeitem"
              aria-level={item.depth + 1}
              aria-selected={selected}
              aria-expanded={item.kind === 'folder' ? item.expanded : undefined}
              data-tree-id={item.node.id}
              tabIndex={tabStopId === item.node.id ? 0 : -1}
              onClick={() => activate(item)}
            />
          </div>
        )
      })}
    </div>
  )
}
