import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { createContext, memo, useContext, type ReactElement, type ReactNode } from 'react'
import type { BriefSnapshot } from '../../../shared/ipc'
import { RunErrorText } from '../RunReview'
import { runChoices, type RunControls } from '../runRules'
import { changeText, runName, type ChangedFile, type FileChanges } from '../shell/fileTree'
import { Button } from '../ui'
import { CaretDownIcon } from '../ui/icons/Icon'
import { FOLDER_NAMES, type FileCard, type FolderCard, type Label } from './board'
import { diffKey, LOADING_DIFF, type DiffRow, type FileDiff } from './fileDiffs'
import { briefComment, briefOf, countText, GROUP_LABELS, usedByText, type ProjectFiles } from './files'
import { folderLabel } from './folders'
import { baseName, fitHead, shortenName, shortenParts, textOf, type CodePart } from './heads'

/** What all cards read. It is not part of the nodes, so a change here moves nothing. */
export type MapState = {
  project: ProjectFiles
  briefs: BriefSnapshot | null
  changes: FileChanges
  diffs: ReadonlyMap<string, FileDiff>
  /** The runs with an open card that does not show the edits of the current review yet. */
  unreadRuns: ReadonlySet<string>
  review: RunControls
  /** The run whose version of a file is shown, for a file that several runs changed. */
  runOf: (path: string) => ChangedFile | undefined
  /** The cards that a search or "Show on map" led to. */
  foundIds: ReadonlySet<string>
  onToggle: (path: string, open: boolean) => void
  onNextRun: (path: string) => void
}

export const MapContext = createContext<MapState | null>(null)

function useMap(): MapState {
  const state = useContext(MapContext)
  if (!state) {
    throw new Error('A card must be on the map.')
  }
  return state
}

export type FileFlowNode = Node<{ card: FileCard; open: boolean }, 'file'>
export type FolderFlowNode = Node<{ card: FolderCard }, 'folder'>
export type LabelFlowNode = Node<{ label: Label }, 'label'>
export type MapNode = FileFlowNode | FolderFlowNode | LabelFlowNode

/** Clicks in here belong to a control of the card, so they do not open the file. */
export const OWN_CONTROL = 'data-own-control'

const CARD_PADDING = 24

const ROW_HEIGHT = 24
const MAX_ROWS = 12
/** A message about the run takes about this many rows. */
const MESSAGE_ROWS = 4

/** All of an open card but the rows: its border, head, brief and foot, and the space above and below the diff. */
const OPEN_FRAME = 2 + 34 + 27 + 47 + 12
/** A line that is too wide brings a scrollbar at the bottom, which must not take the room of the last row. */
const SCROLLBAR = 15

/** The height of a card with its diff. It grows with the change up to a limit, and the diff then scrolls. */
export function openHeight(rows: number, hasMessage: boolean, hasRuns: boolean): number {
  const shown = Math.min(MAX_ROWS, Math.max(2, rows) + (hasMessage ? MESSAGE_ROWS : 0) + (hasRuns ? 1 : 0))
  return OPEN_FRAME + shown * ROW_HEIGHT + SCROLLBAR
}

export function Code({ parts }: { parts: CodePart[] }): ReactElement {
  return (
    <>
      {parts.map(({ text, tone }, index) =>
        tone === 'plain' ? (
          text
        ) : (
          <span key={index} className={`code--${tone}`}>
            {text}
          </span>
        )
      )}
    </>
  )
}

function Handles(): ReactElement {
  return (
    <>
      <Handle id="in-left" type="target" position={Position.Left} className="map-card__handle" />
      <Handle id="in-right" type="target" position={Position.Right} className="map-card__handle" />
      <Handle id="out-left" type="source" position={Position.Left} className="map-card__handle" />
      <Handle id="out-right" type="source" position={Position.Right} className="map-card__handle" />
    </>
  )
}

function classes(...names: Array<string | false>): string {
  return names.filter(Boolean).join(' ')
}

export function DiffRows({ rows }: { rows: DiffRow[] }): ReactElement {
  return (
    <div className="map-diff__rows">
      {rows.map(({ kind, number, parts }, index) =>
        kind === 'gap' ? (
          <div key={index} className="map-diff__row map-diff__row--gap">
            <span aria-hidden="true">…</span>
            <span className="ui-visually-hidden">Unchanged lines</span>
          </div>
        ) : (
          <div key={index} className={`map-diff__row map-diff__row--${kind}`}>
            <span className="map-diff__number">{number}</span>
            <span className="map-diff__sign">{kind === 'added' ? '+' : kind === 'removed' ? '-' : ' '}</span>
            <code className="map-diff__code">
              <Code parts={parts} />
            </code>
          </div>
        )
      )}
    </div>
  )
}

function ChangeCounts({ change }: { change: ChangedFile }): ReactElement {
  const { lines, deleted } = change
  if (deleted || !lines) {
    return <span className="map-card__counts">{changeText(change)}</span>
  }
  return (
    <span className="map-card__counts">
      <span className="diff__added">+{lines.added}</span> <span className="diff__removed">-{lines.removed}</span>
    </span>
  )
}

/** The changes of a run to a file, with the same choices as the review in chat. */
function OpenChange({ path, change }: { path: string; change: ChangedFile }): ReactElement {
  const { changes, diffs, onNextRun, project, review, unreadRuns } = useMap()
  const run = review.runs.find(({ id }) => id === change.runId)
  const diff = diffs.get(diffKey({ path, runId: change.runId })) ?? LOADING_DIFF
  /** Accept takes the whole run, so after a new review it waits until all open cards of the run show its edits. */
  const isShown = !unreadRuns.has(change.runId)
  /** The host then goes on with its own copies of the edits, but the diff is read from the isolated copy. */
  const resumesAccept = run?.acceptStarted === true && !run.acceptUnreadable
  const all = changes.get(path) ?? []
  const choices = run && runChoices(run, review.canAccept)
  const count = run?.changes.length ?? 1
  const isBusy = review.busyRunIds.includes(change.runId)
  const error = review.errors[change.runId]
  /** Accept and Discard are for the whole run, so the buttons say so when it has more files. */
  const suffix = count > 1 ? ` all ${count}` : ''
  const label = (action: string): string | undefined =>
    count > 1 ? `${action} all ${count} files of ${runName(change.runId)}` : undefined
  return (
    <>
      <div className="map-diff nodrag nowheel" role="region" aria-label={`Changes to ${path}`} tabIndex={0} {...{ [OWN_CONTROL]: '' }}>
        {all.length > 1 ? (
          <div className="map-diff__run">
            <span>
              {runName(change.runId)}, {all.indexOf(change) + 1} of {all.length}
            </span>
            <Button kind="ghost" size="small" onClick={() => onNextRun(path)}>
              Next run
            </Button>
          </div>
        ) : null}
        {error ? <RunErrorText text={error.text} onHide={() => review.onHideError(change.runId)} /> : null}
        {run?.warning ? <p className="product-shell__run-warning">{run.warning}</p> : null}
        {resumesAccept ? (
          <p className="map-diff__text">
            Accept finishes with the edits that were reviewed when it started. Later edits can show here, but are not applied.
          </p>
        ) : null}
        {diff.text ? <p className="map-diff__text">{diff.text}</p> : <DiffRows rows={diff.rows} />}
      </div>
      <div className="map-card__foot">
        <span className="map-card__users">{usedByText(project.usedBy.get(path)?.length ?? 0)}</span>
        {run && choices ? (
          <span className="map-card__actions nodrag" {...{ [OWN_CONTROL]: '' }}>
            <Button
              kind="secondary"
              size="small"
              disabled={isBusy}
              aria-label={label(choices.end)}
              onClick={() => review.onAction(run, 'discard')}
            >
              {choices.end}
              {suffix}
            </Button>
            {choices.accept ? (
              <Button
                kind="primary"
                size="small"
                disabled={isBusy || !isShown}
                aria-label={label('Accept')}
                onClick={() => review.onAction(run, 'accept')}
              >
                Accept{suffix}
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
    </>
  )
}

const FileCardView = memo(function FileCardView({ data }: NodeProps<FileFlowNode>): ReactElement {
  const { briefs, foundIds, onToggle, project, runOf } = useMap()
  const { card, open } = data
  const { file } = card
  const { path } = file
  const change = card.changed ? runOf(path) : undefined
  const brief = briefOf(file, briefs)
  const comment = briefComment(brief, briefs !== null)
  const counts = change ? changeText(change) : ''
  // The counts stand next to the file name on an open card.
  const width = card.size.width - CARD_PADDING - (open && change ? (counts.length + 2) * 6.3 : 0)
  const fitted = fitHead(file.head, baseName(path), width)
  const uses = project.uses.get(path)?.length ?? 0
  const name = [
    `${textOf(file.head)}, ${path}`,
    comment.replace(/^\/\/ /, ''),
    brief.mark === 'stale' ? 'Brief out of date' : '',
    change ? `Changed, ${counts}` : '',
    usedByText(project.usedBy.get(path)?.length ?? 0),
    `Uses ${countText(uses, 'file')}`
  ]
  return (
    <article
      className={classes(
        'map-card',
        change !== undefined && 'map-card--changed',
        open && 'map-card--open',
        foundIds.has(card.id) && 'map-card--found'
      )}
    >
      <Handles />
      <button
        type="button"
        className="map-card__head"
        data-card={card.id}
        title={path}
        aria-label={name.filter(Boolean).join('. ')}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
      >
        <span className="map-card__name">
          <Code parts={fitted.head} />
        </span>
        <span className="map-card__file">{fitted.file}</span>
        {open && change ? <ChangeCounts change={change} /> : null}
      </button>
      <div className="map-card__brief">
        <p className={brief.mark === 'stale' ? 'map-card__comment map-card__comment--short' : 'map-card__comment'} title={brief.text ?? undefined}>
          {comment}
        </p>
        {brief.mark === 'stale' ? <p className="map-card__stale">Brief out of date</p> : null}
        {open && change ? (
          <button
            type="button"
            className="map-card__fold nodrag"
            aria-label={`Hide the changes to ${path}`}
            title="Hide the changes"
            onClick={() => onToggle(path, false)}
            {...{ [OWN_CONTROL]: '' }}
          >
            <CaretDownIcon size={12} />
          </button>
        ) : null}
      </div>
      {change && open ? <OpenChange path={path} change={change} /> : null}
      {change && !open ? (
        <div className="map-card__foot">
          <ChangeCounts change={change} />
          <span className="map-card__actions nodrag" {...{ [OWN_CONTROL]: '' }}>
            <Button kind="ghost" size="small" aria-label={`Show the changes to ${path}`} onClick={() => onToggle(path, true)}>
              Show changes
            </Button>
          </span>
        </div>
      ) : null}
    </article>
  )
})

/** A dot that also says what it means. */
export function ChangedDot(): ReactElement {
  return (
    <>
      <span className="changed-dot" />
      <span className="ui-visually-hidden">changed</span>
    </>
  )
}

const FOLDER_CHARS = 22

const FolderCardView = memo(function FolderCardView({ data }: NodeProps<FolderFlowNode>): ReactElement {
  const { foundIds } = useMap()
  const { card } = data
  const { changed, first, folder } = card
  const count = folder.paths.length
  const label = folderLabel(folder)
  const rest = count - Math.min(count, FOLDER_NAMES)
  const room = FOLDER_CHARS - String(count).length - 1
  // The end of a long path says more than its start.
  const shown = label.length > room ? `…${label.slice(1 - room)}` : label
  const line = (file: (typeof first)[number]): ReactNode => (
    <li key={file.path} title={file.path}>
      <span className="map-card__entry">
        <Code parts={shortenParts([file.head[0]!, ...file.head.slice(1).filter(({ tone }) => tone !== 'weak')], FOLDER_CHARS)} />
      </span>
      {changed.has(file.path) ? <ChangedDot /> : null}
    </li>
  )
  return (
    <article
      className={classes('map-card', changed.size > 0 && 'map-card--changed', foundIds.has(card.id) && 'map-card--found')}
    >
      <Handles />
      <button
        type="button"
        className="map-card__head map-card__head--folder"
        data-card={card.id}
        title={label}
        aria-label={[
          `Open ${folder.direct ? `the files in ${label}` : label}`,
          countText(count, 'file'),
          changed.size > 0 ? `${changed.size} changed` : ''
        ]
          .filter(Boolean)
          .join(', ')}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
      >
        <span className="map-card__name">{shown}</span>
        <span className="map-card__file">{count}</span>
      </button>
      <ul className="map-card__files">{first.map(line)}</ul>
      {rest > 0 ? <p className="map-card__rest">and {rest} more</p> : null}
    </article>
  )
})

const LabelView = memo(function LabelView({ data }: NodeProps<LabelFlowNode>): ReactElement {
  return <p className="map-label">{GROUP_LABELS[data.label.group]}</p>
})

export const nodeTypes = { file: FileCardView, folder: FolderCardView, label: LabelView }

/** A small card in a list, for a file that another one uses. */
export function FileEntry({
  path,
  project,
  briefs,
  onOpen
}: {
  path: string
  project: ProjectFiles
  briefs: BriefSnapshot | null
  onOpen: (path: string) => void
}): ReactElement {
  const file = project.files.get(path)
  const comment = file ? briefComment(briefOf(file, briefs), briefs !== null) : ''
  const head: CodePart[] = file ? shortenParts(file.head, 26) : [{ text: shortenName(baseName(path), 26), tone: 'plain' }]
  return (
    <button type="button" className="file-entry" title={path} onClick={() => onOpen(path)}>
      <span className="file-entry__name">
        <Code parts={head} />
      </span>
      <span className="file-entry__comment">{comment}</span>
    </button>
  )
}
