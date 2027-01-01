import { memo, useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react'
import type { BriefSnapshot, CarbonideApi } from '../../../shared/ipc'
import type { ContextChip } from '../../../shared/threads'
import type { WorkspaceResult } from '../../../shared/workspace'
import { linesChip } from '../draft'
import { FileMedia } from '../FilePreview'
import { briefOf, briefText, type ProjectFiles } from '../map/files'
import { FileEntry } from '../map/MapCards'
import { preview } from '../review/previews'
import { useLoaded } from '../review/useLoaded'
import { runName, type ChangedFile } from '../shell/fileTree'
import { Breadcrumbs, Button, EmptyState } from '../ui'
import { LockIcon } from '../ui/icons/Icon'
import { CodeView } from './CodeView'
import { versionOf } from './openFiles'

export type FileTabApi = Pick<CarbonideApi, 'files' | 'project' | 'workspace'>

const NO_CHANGES: ChangedFile[] = []
/** A list with more files starts with this many. */
const MAX_LISTED = 12

/** A new value each time the project can have changed. */
function useProjectVersion(api: FileTabApi): number {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    const update = (): void => setVersion((current) => current + 1)
    const stop = api.project.onChanged(update)
    // The watcher leaves out some files.
    window.addEventListener('focus', update)
    return () => {
      stop()
      window.removeEventListener('focus', update)
    }
  }, [api])
  return version
}

function VersionChoice({
  changes,
  shown,
  onChoose
}: {
  changes: ChangedFile[]
  shown: string | null
  onChoose: (runId: string | null) => void
}): ReactElement | null {
  const name = useId()
  const runs = changes.filter(({ deleted }) => !deleted)
  if (runs.length === 0) {
    return null
  }
  const options = [...runs.map(({ runId }) => ({ runId, label: runName(runId) })), { runId: null, label: 'Project' }]
  return (
    <div className="segmented" role="radiogroup" aria-label="Version of the file">
      {options.map(({ runId, label }) => (
        <label key={runId ?? ''}>
          <input type="radio" name={name} checked={shown === runId} onChange={() => onChoose(runId)} />
          <span>{label}</span>
        </label>
      ))}
    </div>
  )
}

type Links = { project: ProjectFiles; briefs: BriefSnapshot | null; onOpen: (path: string) => void }

function FileList({ title, paths, ...links }: Links & { title: string; paths: string[] }): ReactElement | null {
  const [showsAll, setShowsAll] = useState(false)
  const titleId = useId()
  if (paths.length === 0) {
    return null
  }
  const shown = showsAll ? paths : paths.slice(0, MAX_LISTED)
  return (
    <section aria-labelledby={titleId}>
      <h3 id={titleId}>{title}</h3>
      <ul>
        {shown.map((path) => (
          <li key={path}>
            <FileEntry path={path} {...links} />
          </li>
        ))}
      </ul>
      {shown.length < paths.length ? (
        <Button kind="ghost" size="small" onClick={() => setShowsAll(true)}>
          Show all {paths.length}
        </Button>
      ) : null}
    </section>
  )
}

/** What the file does, and the files around it. */
function About({ path, ...links }: Links & { path: string }): ReactElement {
  const { project, briefs } = links
  const file = project.files.get(path)
  const brief = file && briefOf(file, briefs)
  const [uses, wrappedBy, usedBy] = [project.uses, project.wrappedBy, project.usedBy].map((map) => map.get(path) ?? [])
  return (
    <aside className="file-tab__side" aria-label={`About ${path}`}>
      <section>
        <h3>What this file does</h3>
        <p className={brief?.text ? undefined : 'file-tab__weak'}>
          {brief ? briefText(brief, briefs !== null) : 'The map has only code, so it knows nothing about this file.'}
        </p>
        {brief?.mark === 'stale' ? <p className="map-card__stale">Brief out of date</p> : null}
      </section>
      <FileList title="Uses" paths={uses!} {...links} />
      <FileList title="Wrapped by" paths={wrappedBy!} {...links} />
      <FileList title="Used by" paths={usedBy!} {...links} />
      {file && uses!.length + wrappedBy!.length + usedBy!.length === 0 ? (
        <p className="file-tab__weak">It uses no other file of the project, and no file uses it.</p>
      ) : null}
    </aside>
  )
}

type FileTabProps = {
  api: FileTabApi
  root: string
  path: string
  /** The changes to this file that wait for a review. */
  changes?: ChangedFile[]
  /** The run whose version the user chose, null for the project, or undefined for the default. */
  wanted?: string | null
  /** False while another tab is on screen. */
  visible: boolean
  /** The files on the map, or null until it is read. */
  project: ProjectFiles | null
  briefs: BriefSnapshot | null
  /** A new number moves the focus here. */
  focusToken?: number
  /** A line of the version in the project that comes into view. */
  target?: {
    line: number
    /** It comes from a map that was made before the last changes. */
    isOld?: boolean
  }
  onVersion: (path: string, runId: string | null) => void
  onOpen: (path: string) => void
  onShowOnMap: (path: string) => void
  /** Adds lines to the message in chat. Absent while there is no chat to add them to. */
  onAsk?: (chip: ContextChip) => void
  onClose: (path: string) => void
}

function OpenFile({
  api,
  root,
  path,
  changes = NO_CHANGES,
  wanted,
  visible,
  project,
  briefs,
  focusToken = 0,
  target,
  onVersion,
  onOpen,
  onShowOnMap,
  onAsk,
  onClose
}: FileTabProps): ReactElement {
  const version = versionOf(changes, wanted)
  const { runId, cwd } = version
  const projectVersion = useProjectVersion(api)
  const now = useMemo(() => ({ projectVersion, changes }), [changes, projectVersion])
  // A tab that nobody sees waits, and reads the file when it is shown again.
  const seen = useRef(now)
  if (visible) {
    seen.current = now
  }
  const { value: result, isCurrent } = useLoaded(
    () =>
      api.workspace
        .read({ runId, path })
        .catch((): WorkspaceResult<'read'> => ({ ok: false, error: `${path} could not be read.` })),
    JSON.stringify([root, runId, path]),
    seen.current
  )
  // A new target waits for the file as it is now, because its line can be another one in the text from before.
  const [shownTarget, setShownTarget] = useState<typeof target>(undefined)
  if (isCurrent && shownTarget !== target) {
    setShownTarget(target)
  }
  const file = result?.ok ? result.file : null
  const [showsPreview, setShowsPreview] = useState(false)
  const body = useMemo(() => (file ? preview(file) : null), [file])
  const isMissing = result?.ok === false && result.missing === true

  const section = useRef<HTMLElement>(null)
  useEffect(() => {
    if (focusToken > 0) {
      section.current?.focus({ preventScroll: true })
    }
  }, [focusToken])

  const parts = path.split('/')
  const content = !result ? (
    <p className="file-tab__message" role="status">
      Reading the file
    </p>
  ) : isMissing ? (
    <EmptyState
      title="This file was deleted"
      description={`${path} is not in ${runId ? runName(runId) : 'the project'} any more.`}
      action={
        <Button kind="secondary" size="small" onClick={() => onClose(path)}>
          Close tab
        </Button>
      }
    />
  ) : !result.ok ? (
    <p className="file-tab__message" role="alert">
      {result.error}
    </p>
  ) : file?.kind === 'binary' ? (
    <div className="file-tab__preview">
      <FileMedia files={api.files} path={path} base={cwd ?? root} version={file} />
    </div>
  ) : body && (showsPreview || file?.text === undefined) ? (
    <div className="file-tab__preview" tabIndex={0} role="region" aria-label={`Preview of ${path}`}>
      {body}
    </div>
  ) : file?.text ? (
    <CodeView
      // Lines that were chosen in one version are not the same in another.
      key={runId ?? ''}
      path={path}
      text={file.text}
      target={runId === null ? shownTarget : undefined}
      onAsk={onAsk && ((from, code) => onAsk(linesChip(path, from, code, runId ? runName(runId) : undefined)))}
    />
  ) : (
    <p className="file-tab__message">This file is empty.</p>
  )

  return (
    <section className="file-tab" ref={section} tabIndex={-1} aria-label={path}>
      <div className="file-tab__bar">
        <Breadcrumbs label="Path of the file" items={parts.map((label, index) => ({ id: String(index), label }))} />
        <VersionChoice changes={changes} shown={runId} onChoose={(next) => onVersion(path, next)} />
        {body && file?.text !== undefined ? (
          <Button kind="ghost" size="small" onClick={() => setShowsPreview(!showsPreview)}>
            {showsPreview ? 'Show source' : 'Show preview'}
          </Button>
        ) : null}
        <span className="file-tab__lock" title="People do not edit code in Carbonide. Ask for a change in chat.">
          <LockIcon size={12} />
          Read only
        </span>
        {project?.files.has(path) ? (
          <Button kind="secondary" size="small" onClick={() => onShowOnMap(path)}>
            Show on map
          </Button>
        ) : null}
      </div>
      {version.note ? <p className="file-tab__note">{version.note}</p> : null}
      {file && runId === null && target?.isOld ? (
        <p className="file-tab__note" role="status">
          The map was not up to date when you opened line {target.line}, so the code from there can have moved or be gone.
        </p>
      ) : null}
      {file?.note && file.kind !== 'binary' ? <p className="file-tab__note">{file.note}</p> : null}
      <div className="file-tab__body">
        <div className="file-tab__content">{content}</div>
        {project ? <About path={path} project={project} briefs={briefs} onOpen={onOpen} /> : null}
      </div>
    </section>
  )
}

/** A file to read. It loads nothing until it is on screen for the first time, so many saved tabs open at once. */
export const FileTab = memo(function FileTab(props: FileTabProps): ReactElement | null {
  const [wasShown, setWasShown] = useState(props.visible)
  if (props.visible && !wasShown) {
    setWasShown(true)
  }
  return wasShown ? <OpenFile {...props} /> : null
})
