import { useMemo, useState, type ReactElement } from 'react'
import { Console, type ConsoleLine } from './Console'
import { Inspector } from './Inspector'
import { NodeCard } from './NodeCard'
import { Port } from './Port'
import { FLOW_ROLES, type FlowRole } from './flowRole'

const ROLE_SNIPPET: Record<Exclude<FlowRole, 'plain'>, string> = {
  if: 'if { … }',
  loop: 'loop { … }',
  try: 'try { … }',
  return: 'return { … }',
  merge: 'merge { … }',
  statement: 'statement { … }',
  other: 'other { … }'
}

const SAMPLE_LINES: ConsoleLine[] = [
  { text: '> cargo check', tone: 'command' },
  { text: '    Checking carbon-ui v0.1.0', tone: 'output' },
  { text: '    Finished `dev` profile [unoptimized] in 1.42s', tone: 'output' }
]

const SAMPLE_PROBLEMS: ConsoleLine[] = [
  { text: 'warning: unused variable `layout`', tone: 'output' }
]

type CanvasNode = {
  id: string
  title: string
  kind?: string
  role: FlowRole
  snippet: string
  x: number
  y: number
}

const CANVAS_NODES: CanvasNode[] = [
  {
    id: 'compute',
    title: 'compute',
    kind: 'fn',
    role: 'plain',
    snippet: 'let x = 1;',
    x: 48,
    y: 92
  },
  { id: 'if', title: 'if', role: 'if', snippet: 'if { … }', x: 420, y: 40 },
  { id: 'return', title: 'return', role: 'return', snippet: 'return { … }', x: 780, y: 140 }
]

export function GraphGallery(): ReactElement {
  const [selectedNode, setSelectedNode] = useState('if')
  const [consoleLines, setConsoleLines] = useState(SAMPLE_LINES)
  const [emptyLines, setEmptyLines] = useState<ConsoleLine[]>([])
  const [copied, setCopied] = useState('idle')
  const [child, setChild] = useState('compute')

  const selected = useMemo((): CanvasNode => {
    return CANVAS_NODES.find((node) => node.id === selectedNode) ?? CANVAS_NODES[0]!
  }, [selectedNode])

  return (
    <section className="forms-gallery graph-gallery" aria-labelledby="graph-gallery-title">
      <h1 id="graph-gallery-title">A4.F6 — Graph / IDE</h1>
      <p className="forms-gallery__lead">
        NodeCard · Port · Console · Inspector — role color on the node
      </p>

      <section className="forms-gallery__section">
        <h2>NodeCard — roles × selected (fn badge, snippet)</h2>
        <div className="graph-gallery__panel">
          <div className="graph-gallery__nodes">
            {FLOW_ROLES.map((role) =>
              [false, true].map((selectedRole) => (
                <NodeCard
                  key={`${role}-${selectedRole ? 'selected' : 'idle'}`}
                  title={role === 'plain' ? 'compute' : role}
                  kind={role === 'plain' ? 'fn' : undefined}
                  role={role}
                  snippet={role === 'plain' ? 'let x = 1;' : ROLE_SNIPPET[role]}
                  selected={selectedRole}
                />
              ))
            )}
          </div>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Port — Connected False hollow / True filled</h2>
        <div className="graph-gallery__panel">
          <div className="graph-gallery__ports">
            <span className="graph-gallery__port">
              <Port label="Connected=False" />
              Connected=False
            </span>
            <span className="graph-gallery__port">
              <Port connected label="Connected=True" />
              Connected=True
            </span>
          </div>
        </div>
      </section>

      <section className="forms-gallery__section">
        <h2>Graph composition — NodeCard + Port on sunken canvas</h2>
        <div className="graph-gallery__panel">
          <div className="graph-gallery__canvas" role="group" aria-label="Graph canvas">
            <svg
              className="graph-gallery__edges"
              viewBox="0 0 1028 240"
              width={1028}
              height={240}
              preserveAspectRatio="xMinYMin meet"
              aria-hidden="true"
            >
              <path d="M248 120 C 334 120, 334 67, 420 67" />
              <path d="M620 67 C 700 67, 700 167, 780 167" />
            </svg>
            {CANVAS_NODES.map((node) => (
              <NodeCard
                key={node.id}
                className="graph-gallery__canvas-node"
                style={{ left: node.x, top: node.y }}
                title={node.title}
                kind={node.kind}
                role={node.role}
                snippet={node.snippet}
                selected={selectedNode === node.id}
                interactive
                onClick={() => setSelectedNode(node.id)}
              />
            ))}
            <Port className="graph-gallery__canvas-port" style={{ left: 241, top: 113 }} connected />
            <Port className="graph-gallery__canvas-port" style={{ left: 413, top: 60 }} connected />
            <Port className="graph-gallery__canvas-port" style={{ left: 613, top: 60 }} />
            <Port className="graph-gallery__canvas-port" style={{ left: 773, top: 160 }} connected />
          </div>
        </div>
        <p className="forms-gallery__code">node = {selectedNode}</p>
      </section>

      <section className="forms-gallery__section">
        <h2>Console — Empty False / True · Tabs</h2>
        <div className="graph-gallery__panel graph-gallery__panel--stack">
          <Console
            label="Build console"
            lines={consoleLines}
            problems={SAMPLE_PROBLEMS}
            onPlay={() =>
              setConsoleLines((current) =>
                current.length === 0 ? SAMPLE_LINES : [...current, { text: '    Running again…', tone: 'output' }]
              )
            }
            onCopy={(text) => setCopied(text ? 'copied' : 'empty')}
            onClear={() => setConsoleLines([])}
          />
          <Console
            label="Empty console"
            lines={emptyLines}
            empty={emptyLines.length === 0}
            onPlay={() => setEmptyLines(SAMPLE_LINES)}
            onCopy={(text) => setCopied(text ? 'copied' : 'empty')}
            onClear={() => setEmptyLines([])}
          />
        </div>
        <p className="forms-gallery__code">copy = {copied}</p>
      </section>

      <section className="forms-gallery__section">
        <h2>Inspector — Property rows + ListItem children</h2>
        <div className="graph-gallery__panel">
          <Inspector
            title={selected.title}
            subtitle={`${selected.kind ?? selected.role} · selected`}
            properties={[
              { label: 'Kind', value: selected.kind ?? selected.role },
              { label: 'Role', value: selected.role === 'plain' ? 'Plain' : selected.role },
              { label: 'Width', value: '200' },
              { label: 'Height', value: '56' },
              { label: 'Snippet', value: selected.snippet, mono: true }
            ]}
            items={[
              { id: 'compute', title: 'compute', meta: 'fn' },
              { id: 'layout', title: 'layout', meta: 'if' }
            ]}
            selectedId={child}
            onSelectedChange={setChild}
          />
        </div>
        <p className="forms-gallery__code">child = {child}</p>
      </section>
    </section>
  )
}
