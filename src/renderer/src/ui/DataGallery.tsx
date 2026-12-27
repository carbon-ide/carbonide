import { useState, type ReactElement } from 'react'
import { Tree, type TreeNode } from './Tree'
import { TreeItem } from './TreeItem'

const SPECIMEN: TreeNode[] = [
  {
    id: 'carbon-ui',
    label: 'carbon-ui',
    kind: 'folder',
    children: [
      {
        id: 'src',
        label: 'src',
        kind: 'folder',
        children: [
          {
            id: 'components',
            label: 'components',
            kind: 'folder',
            children: [
              { id: 'tree-tsx', label: 'Tree.tsx', kind: 'file' },
              { id: 'list-item-tsx', label: 'ListItem.tsx', kind: 'file' }
            ]
          },
          { id: 'hooks', label: 'hooks', kind: 'folder', children: [] },
          { id: 'main-ts', label: 'main.ts', kind: 'file' }
        ]
      },
      { id: 'public', label: 'public', kind: 'folder', children: [] },
      { id: 'package-json', label: 'package.json', kind: 'file' }
    ]
  }
]

export function DataGallery(): ReactElement {
  const [selected, setSelected] = useState('tree-tsx')

  return (
    <section className="forms-gallery data-gallery" aria-labelledby="data-gallery-title">
      <h1 id="data-gallery-title">A4.F5 — Data display</h1>
      <p className="forms-gallery__lead">
        Tree · TreeItem — caret 12 + folder/file 16 · 16px indent
      </p>

      <section className="forms-gallery__section">
        <h2>TreeItem (Folder / File · Expanded · Selected · flush r0)</h2>
        <div className="data-gallery__panel">
          <div className="data-gallery__states">
            <TreeItem label="src" />
            <TreeItem label="src" expanded />
            <TreeItem label="src" selected />
            <TreeItem label="src" expanded selected />
            <TreeItem label="main.ts" kind="file" />
            <TreeItem label="main.ts" kind="file" selected />
          </div>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Tree (nested · 16px indent / level · radius 8)</h2>
        <div className="data-gallery__panel">
          <Tree
            nodes={SPECIMEN}
            selectedId={selected}
            defaultExpandedIds={['carbon-ui', 'src', 'components']}
            onSelectedChange={setSelected}
            label="carbon-ui files"
          />
        </div>
        <p className="forms-gallery__code">selected = {selected}</p>
      </section>
    </section>
  )
}
