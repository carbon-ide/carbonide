import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactElement
} from 'react'
import { PERMISSION_MODES } from '../../shared/adapters'
import {
  LARGE_PASTE_BYTES,
  MESSAGE_LIMIT,
  fileProblem,
  mediaKind,
  type FilesApi,
  type FilesResult
} from '../../shared/chat'
import { DEFAULT_CHAT_SETTINGS, type ChatSettings } from '../../shared/ipc'
import { isPressed } from '../../shared/keys'
import {
  mentionOf,
  permissionModeOptions,
  suggestedModels,
  type Chat,
  type DelegateModel,
  type FollowUp,
  type SendMode
} from './chat'
import { REGION } from './ChatKeys'
import { ChatQueue } from './ChatQueue'
import { describeContext, describeUsage, menuOptions, triggerAt, typedCommand, type MenuOption } from './composerMenu'
import {
  EMPTY_DRAFT,
  acceptFiles,
  chipProblem,
  draftModel,
  draftProblem,
  isEmptyDraft,
  readStash,
  toMessage,
  withChip,
  withThreads,
  watchStash,
  writeStash,
  type Draft,
  type StashedDraft
} from './draft'
import { LIVE_MARKDOWN_LIMIT, markdownParts } from './liveMarkdown'
import type { ModelChoices } from './modelChoice'
import { ModelNotices, ModelOptions, ModelSelects, UsageLine } from './ModelPicker'
import { commentPlace, draftPrompt, sideCommand, takeReferences } from './threads/model'
import { Button, IconButton, Select } from './ui'
import { ArrowUpIcon, CloseIcon, FileIcon, FolderIcon, PlusIcon, StopIcon } from './ui/icons/Icon'

/**
 * A single full path. A network path is left out, because only looking at it can send a login to that server. Windows
 * takes both slashes for one.
 */
const ONE_PATH = /^(?:~?\/(?![\\/])|[A-Za-z]:[\\/])[^\n]*$/

/** The most models for a child thread that the composer suggests at once. */
const MAX_SUGGESTED = 8

type Selection = { start: number; end: number }

/** A place in the message for text that comes later. The place is null once an edit touched it. */
type PastePlace = { at: Selection | null }

function sharedStart(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let length = 0
  while (length < limit && a[length] === b[length]) {
    length += 1
  }
  return length
}

function sharedEnd(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let length = 0
  while (length < limit && a.at(-1 - length) === b.at(-1 - length)) {
    length += 1
  }
  return length
}

/**
 * Where a selection is after one edit of the text, or null when the edit touched it. Between equal characters, only the
 * caret after the edit tells where the edit was.
 */
function movedSelection(before: string, after: string, caret: number, { start, end }: Selection): Selection | null {
  const moved = after.length - before.length
  const last = sharedStart(before, after)
  const first = Math.min(before.length, after.length) - sharedEnd(before, after)
  const editStart = first <= last ? Math.min(Math.max(caret - Math.max(moved, 0), first), last) : last
  const editEnd = first <= last ? editStart + Math.max(-moved, 0) : before.length - sharedEnd(before, after)
  if (editStart >= end) {
    return { start, end }
  }
  return editEnd <= start ? { start: start + moved, end: end + moved } : null
}

/** A part of the message that is not its text. */
function Chip({
  label,
  title,
  icon,
  onOpen,
  onRemove
}: {
  label: string
  title?: string
  icon?: ReactElement
  onOpen?: () => void
  onRemove: () => void
}): ReactElement {
  return (
    <li className="chat-chip">
      {icon}
      {onOpen ? (
        <button type="button" className="chat-chip__label chat-link" title={title} onClick={onOpen}>
          {label}
        </button>
      ) : (
        <span className="chat-chip__label" title={title}>
          {label}
        </span>
      )}
      <IconButton label={`Remove ${label}`} onClick={onRemove}>
        <CloseIcon size={12} />
      </IconButton>
    </li>
  )
}

/** An arrow for the usual send, and words when the message goes to more than one place. */
function SendButton({
  label,
  inWords,
  secondary = false,
  ...rest
}: {
  type: 'submit' | 'button'
  label: string
  inWords: boolean
  secondary?: boolean
  disabled: boolean
  onClick?: () => void
}): ReactElement {
  return inWords ? (
    <Button size="small" kind={secondary ? 'secondary' : 'primary'} {...rest}>
      {label}
    </Button>
  ) : (
    <IconButton label={label} title={label} variant="selected" {...rest}>
      <ArrowUpIcon size={16} />
    </IconButton>
  )
}

export type ComposerProps = {
  chat: Chat
  files?: FilesApi
  settings?: ChatSettings
  /** Absent in a side chat, which keeps the model it started with. */
  models?: ModelChoices
  /** The open project, whose agents can be chosen. Null in a side chat, and while no project is open. */
  pickerRoot?: string | null
  /** Shows what is needed less often: attaching, drafts, other ways to send, and more about the model. */
  optionsOpen: boolean
  onToggleOptions: () => void
  onPreview?: (path: string) => void
}

/** Writes the next message of one thread. The message is a part of that thread, so it is still there after a restart. */
export function Composer({
  chat,
  files: filesApi,
  settings = DEFAULT_CHAT_SETTINGS,
  models,
  pickerRoot = null,
  optionsOpen,
  onToggleOptions,
  onPreview
}: ComposerProps): ReactElement {
  const { state, root, loadCatalog, loadAgents, agent, mode, enabled, isSide } = chat
  const { draft, setDraft, reading, quote, citations, comments } = chat
  const { status, suggestion, asks, answering } = state
  // A question for a side chat does not wait for the turn.
  const isSideQuestion = quote === null && sideCommand(draft.text) !== null
  const sideLabel = chat.delegated ? 'Child' : 'Side'
  /** The models that fit the name at the end of the message. The agent can hand a task to them. */
  const delegateModels = isSideQuestion ? [] : suggestedModels(draft.text, chat.delegateModels).slice(0, MAX_SUGGESTED)
  /** A typed message declines this request and says what to do instead. */
  const approval =
    status === 'running' && !isSideQuestion
      ? // The page of an MCP server takes no words, and the message is meant for the agent.
        asks.find((ask) => ask.type === 'permission' && !ask.app)
      : undefined
  const declining = approval !== undefined && answering.includes(approval.requestId)
  const [caret, setCaret] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [recalled, setRecalled] = useState<{ index: number; original: Draft } | null>(null)
  const [stash, setStash] = useState<StashedDraft[]>([])
  const [stashOpen, setStashOpen] = useState(false)
  const [activeOption, setActiveOption] = useState(0)
  /** Where the picker was closed with Escape, so it stays closed for that word. */
  const [dismissed, setDismissed] = useState<number | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const backdrop = useRef<HTMLDivElement>(null)
  /** Where the caret goes after a change that was not typed. */
  const nextCaret = useRef<number | null>(null)
  const latest = useRef(draft)
  latest.current = draft
  const openRoot = useRef(root)
  openRoot.current = root
  const inputId = useId()
  const menuId = useId()
  const optionsId = useId()
  const picker = pickerRoot === null ? undefined : models

  useEffect(() => {
    setStash(readStash(root))
    setStashOpen(false)
    setRecalled(null)
    if (root === null) {
      return
    }
    return watchStash(root, () => {
      const next = readStash(root)
      setStash(next)
      setStashOpen((open) => open && next.length > 0)
    })
  }, [root])

  // Something outside of the composer can put a part of the message there, and the user goes on in the text.
  useEffect(() => {
    if (chat.takeFocus()) {
      input.current?.focus()
    }
  })

  useLayoutEffect(() => {
    if (nextCaret.current !== null) {
      input.current?.setSelectionRange(nextCaret.current, nextCaret.current)
      setCaret(nextCaret.current)
      nextCaret.current = null
    }
  }, [draft])

  /** The places of the pastes that are still read. */
  const pastePlaces = useRef(new Set<PastePlace>())
  const placedText = useRef(draft.text)
  useLayoutEffect(() => {
    const before = placedText.current
    placedText.current = draft.text
    const caret = input.current?.selectionStart ?? draft.text.length
    for (const place of pastePlaces.current) {
      place.at = place.at && movedSelection(before, draft.text, caret, place.at)
    }
  }, [draft.text])

  const found = enabled ? triggerAt(draft.text, caret) : null
  const trigger = found && found.start !== dismissed ? found : null
  const kind = trigger?.kind ?? null
  const query = trigger?.query
  const { agents, catalog } = chat
  // Every part of a reply changes the threads, so they are only listed when the picker opens.
  const earlier = useMemo(() => (kind === '@' ? chat.earlier() : []), [kind])
  const provider = models?.choice?.provider
  const takesGoal = chat.takesGoal(draft)
  const options = useMemo(
    () =>
      menuOptions(
        kind === null ? null : { kind, query: query ?? '', start: 0 },
        { state, root, earlier, agents, catalog },
        provider,
        takesGoal
      ),
    [agents, catalog, earlier, kind, provider, query, root, state, takesGoal]
  )
  const active = options[Math.min(activeOption, options.length - 1)]
  useEffect(() => setActiveOption(0), [kind, query])
  useEffect(() => {
    if (found === null) {
      setDismissed(null)
    }
  }, [found === null])

  useEffect(() => {
    if (kind === '@' || kind === '$') {
      loadCatalog()
    }
    if (kind === '@') {
      loadAgents()
    }
  }, [kind, loadAgents, loadCatalog])

  const replaceDraft = (next: Draft): void => {
    nextCaret.current = next.text.length
    setDraft(() => next)
    setProblem(null)
  }

  /** `place` is where the text was pasted, when it comes later than that. */
  const insertText = (inserted: string, place?: PastePlace): void => {
    // The text field has only this kind of line break, and the cursor is counted in its text.
    const text = inserted.replace(/\r\n?/g, '\n')
    const caret = input.current?.selectionStart ?? latest.current.text.length
    const selected = { start: caret, end: input.current?.selectionEnd ?? caret }
    // When the user edited that very place, nothing is replaced and the text goes to the caret.
    const { start, end } = place ? (place.at ?? { start: caret, end: caret }) : selected
    // A caret that the user moved away stays where it is in the message.
    nextCaret.current =
      caret < start ? caret : caret > end ? caret + text.length - (end - start) : start + text.length
    setRecalled(null)
    setDraft((current) => ({ ...current, text: current.text.slice(0, start) + text + current.text.slice(end) }))
  }

  const addFiles = (result: FilesResult): void => {
    const { files } = latest.current
    const { accepted, problem: refused } = acceptFiles(files, result)
    setProblem(refused)
    if (accepted.length > 0) {
      latest.current = { ...latest.current, files: [...files, ...accepted] }
      setDraft((current) => ({ ...current, files: [...current.files, ...accepted] }))
    }
  }

  /** Changes the draft with what `read` found, unless another project was opened by then. */
  const reads = async (read: () => Promise<() => void>): Promise<void> => {
    const applyIfOpen = (apply: () => void): void => {
      if (openRoot.current === root) {
        apply()
      }
    }
    chat.countReading(1)
    try {
      applyIfOpen(await read())
    } catch {
      applyIfOpen(() => setProblem('The files could not be read.'))
    } finally {
      chat.countReading(-1)
    }
  }

  /** Reads something for the place in the message where it was pasted, which moves with the text until then. */
  const readsFor = async (at: Selection, read: (place: PastePlace) => Promise<() => void>): Promise<void> => {
    const place: PastePlace = { at }
    pastePlaces.current.add(place)
    await reads(() => read(place))
    pastePlaces.current.delete(place)
  }

  const attach = (dropped: File[]): void => {
    if (!filesApi) {
      return
    }
    void reads(async () => {
      // A file that fails does not take the others with it.
      const orFailed = (names: string[], read: () => Promise<FilesResult>): Promise<FilesResult> =>
        read().catch(() => ({ files: [], errors: [`${names.join(', ')} could not be read.`] }))
      const onDisk = dropped.filter((file) => filesApi.pathFor(file))
      const results: FilesResult[] = []
      if (onDisk.length > 0) {
        results.push(
          await orFailed(
            onDisk.map(({ name }) => name),
            () => filesApi.describe(onDisk.map(filesApi.pathFor))
          )
        )
      }
      for (const file of dropped.filter((entry) => !filesApi.pathFor(entry))) {
        const name = file.name || 'pasted-file'
        const refused = fileProblem({ kind: mediaKind(name) ?? 'file', name, size: file.size })
        results.push(
          refused
            ? { files: [], errors: [refused] }
            : await orFailed([name], async () => filesApi.save(name, new Uint8Array(await file.arrayBuffer())))
        )
      }
      const files = results.flatMap((result) => result.files)
      return () => addFiles({ files, errors: results.flatMap((result) => result.errors) })
    })
  }

  /** Saves a paste that is too large for the message as a file. Returns false for any other one. */
  const attachLarge = (text: string, { value, start, end }: Selection & { value: string }): boolean => {
    const bytes = new TextEncoder().encode(text)
    const fits = bytes.byteLength < LARGE_PASTE_BYTES && value.length - (end - start) + text.length <= MESSAGE_LIMIT
    if (!filesApi || fits) {
      return false
    }
    void reads(async () => {
      const saved = await filesApi.save('pasted-text.txt', bytes)
      return () => addFiles(saved)
    })
    return true
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const { selectionStart, selectionEnd, value } = event.currentTarget
    const at = { value, start: selectionStart, end: selectionEnd }
    // References to other threads become chips.
    const { text, threads } = takeReferences(event.clipboardData.getData('text/plain'), chat.findThread)
    if (threads.length > 0) {
      event.preventDefault()
      setDraft((current) => withThreads(current, threads))
      if (!text || !attachLarge(text, at)) {
        insertText(text)
      }
      return
    }
    if (!filesApi) {
      return
    }
    const pasted = [...event.clipboardData.files]
    // A spreadsheet copies its cells as text and also as a picture. The text is what the user means.
    if (pasted.length > 0 && (!text || pasted.some((file) => filesApi.pathFor(file)))) {
      event.preventDefault()
      attach(pasted)
      return
    }
    if (attachLarge(text, at)) {
      event.preventDefault()
      return
    }
    const path = text.trim()
    if (ONE_PATH.test(path)) {
      event.preventDefault()
      void readsFor(at, async (place) => {
        const result = await filesApi.describe([path]).catch((): FilesResult => ({ files: [], errors: [] }))
        const folder = result.files.filter((file) => file.kind === 'folder')
        return () =>
          folder.length > 0
            ? addFiles({ files: folder, errors: [] })
            : insertText(text, place)
      })
    }
  }

  const pasteInline = ({ selectionStart, selectionEnd }: HTMLTextAreaElement): void => {
    // The user can select something else while the clipboard is read.
    void readsFor({ start: selectionStart, end: selectionEnd }, async (place) => {
      const text = await navigator.clipboard.readText().catch(() => null)
      return () => (text === null ? setProblem('The clipboard could not be read.') : insertText(text, place))
    })
  }

  const pick = (what: 'files' | 'folder'): void => {
    if (filesApi) {
      void reads(async () => {
        const picked = await filesApi.pick(what)
        return () => addFiles(picked)
      })
    }
  }

  /** `rest` is the message after the command. Only a goal takes text, so any other text stays in the composer. */
  const runCommand = (typed: string, rest = ''): boolean => {
    const command = typedCommand(typed)
    if (!command) {
      return false
    }
    const { name, text } = command
    let next: Draft = { ...latest.current, text: rest || (name === 'goal' ? '' : text) }
    if (name === 'compact') {
      chat.compact()
    } else if (name === 'context') {
      chat.note(describeContext(chat, models))
    } else if (name === 'usage-limits') {
      chat.note(describeUsage(state, models?.limits))
    } else if (name === 'goal') {
      const { goal } = state
      if (text === 'clear') {
        chat.setGoal(null)
      } else if (goal && (text === 'pause' || text === 'resume')) {
        chat.setGoal(goal.objective, text === 'pause')
      } else if (text && text !== 'pause' && text !== 'resume') {
        next = chat.setGoal(text, undefined, latest.current) ? EMPTY_DRAFT : next
      } else {
        chat.note(goal ? `Goal: ${goal.objective}` : 'There is no goal. Write one after /goal.')
      }
    } else if (status !== 'idle') {
      chat.note('Wait for the current turn to finish, or stop it first.')
    } else {
      // The rest of the message goes on in the new thread.
      chat.clear(next, name === 'fork')
      return true
    }
    setRecalled(null)
    replaceDraft(next)
    return true
  }

  const limitProblem = useMemo(
    () => draftProblem({ ...draft, text: draftPrompt({ text: draft.text, quote, citations, comments }) }),
    [citations, comments, draft, quote]
  )
  /** Nothing that the user wrote or attached here. Comments from the review stay out of the stash. */
  const unwritten = isEmptyDraft(draft)
  const empty = unwritten && comments.length === 0
  // While a turn runs, the message can wait in the queue until an agent is ready again.
  const blocked = (models?.blocked === true || mode === null) && (status === 'idle' || isSideQuestion)
  const ready = enabled && !blocked && !empty && !reading && limitProblem === null
  const caution = enabled ? chat.cautionFor(draft) : null
  const named = draftModel(draft)
  /** The other models that get this message, without the one that the message itself names. */
  const others = isSideQuestion
    ? []
    : (models?.extras ?? []).filter((extra) => extra.provider !== named?.provider || extra.model !== named.id)

  const send = (followUp: FollowUp, sendMode: SendMode = 'stay'): void => {
    if (!ready || runCommand(draft.text)) {
      return
    }
    setRecalled(null)
    setProblem(null)
    nextCaret.current = 0
    chat.sendToEach(followUp, models?.choice ?? null, others, sendMode)
    // A side question goes to one model only, so the others still wait for the next message.
    if (!isSideQuestion) {
      models?.setExtras([])
    }
  }

  /** What the send key and the first button do. */
  const submit = (): void => {
    if (!approval) {
      send(settings.followUp)
      return
    }
    if (!ready || declining || runCommand(draft.text)) {
      return
    }
    if (draft.threads?.length) {
      setProblem('A reply to an approval cannot refer to a thread. Remove the thread, or send this after the approval.')
      return
    }
    // The message leaves the composer when the host took it. What the user typed since then stays.
    chat.decline(approval, draft)
    setRecalled(null)
  }

  const choose = (option: MenuOption): void => {
    const { text } = draft
    if (option.type === 'command') {
      const after = text.slice(caret)
      const word = /^\S*/.exec(after)?.[0] ?? ''
      // With the caret inside the command, the end of its word is not part of the message.
      const rest = option.command.startsWith(`${trigger?.query ?? ''}${word}`) ? after.slice(word.length) : after
      runCommand(`/${option.command}`, rest.trimStart())
      return
    }
    const start = trigger?.start ?? caret
    const inserted = option.type === 'insert' ? option.text : ''
    const next = { ...draft, text: text.slice(0, start) + inserted + text.slice(caret) }
    const refused = option.type === 'chip' ? chipProblem(option.chip) : null
    if (option.type === 'thread') {
      replaceDraft(withThreads(next, [option.link]))
    } else {
      replaceDraft(option.type === 'chip' && !refused ? withChip(next, option.chip) : next)
    }
    setProblem(refused)
    nextCaret.current = start + inserted.length
    input.current?.focus()
  }

  const nameDelegate = (model: DelegateModel): void => {
    replaceDraft({ ...draft, text: draft.text.replace(/@\S*$/, () => `${mentionOf(model)} `) })
    setRecalled(null)
    input.current?.focus()
  }

  /** Goes to an earlier or later prompt. Going past the newest one brings the unsent draft back. */
  const recall = (step: -1 | 1): boolean => {
    const history = chat.history()
    const index = (recalled?.index ?? history.length) + step
    const original = recalled?.original ?? draft
    if (step === 1 && !recalled) {
      return false
    }
    const earlier = history[index]
    if (!earlier && index !== history.length) {
      return recalled !== null
    }
    setRecalled(earlier ? { index, original } : null)
    replaceDraft(earlier ?? original)
    return true
  }

  /** The composer of a side chat changes the same stash, so each change starts from the saved one. */
  const changeStash = (change: (saved: StashedDraft[]) => StashedDraft[]): boolean => {
    const stashed = root !== null && writeStash(root, change(readStash(root)))
    if (!stashed) {
      setProblem('The draft could not be stashed.')
    }
    return stashed
  }

  const stashDraft = (): void => {
    if (changeStash((saved) => [{ id: crypto.randomUUID(), draft }, ...saved])) {
      replaceDraft(EMPTY_DRAFT)
    }
  }

  const removeStashed = (entry: StashedDraft): boolean =>
    changeStash((saved) => saved.filter((other) => other.id !== entry.id))

  const restore = (entry: StashedDraft): void => {
    // Text that is in the composer now takes the place of the restored draft.
    const kept = unwritten ? [] : [{ id: crypto.randomUUID(), draft }]
    if (changeStash((saved) => [...kept, ...saved.filter((other) => other.id !== entry.id)])) {
      replaceDraft(entry.draft)
      input.current?.focus()
    }
  }

  const opposite: FollowUp = settings.followUp === 'queue' ? 'steer' : 'queue'
  const suggested = status === 'idle' && draft.text === '' ? suggestion : null

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) {
      return
    }
    const { key, shiftKey } = event
    const mod = event.ctrlKey || event.metaKey
    const plain = !mod && !shiftKey && !event.altKey
    if (active && plain) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault()
        const step = key === 'ArrowDown' ? 1 : -1
        setActiveOption((Math.min(activeOption, options.length - 1) + step + options.length) % options.length)
        return
      }
      if (key === 'Enter' || key === 'Tab') {
        event.preventDefault()
        choose(active)
        return
      }
      if (key === 'Escape') {
        event.preventDefault()
        setDismissed(trigger?.start ?? null)
        return
      }
    }
    if (mod && shiftKey && key.toLowerCase() === 'v') {
      event.preventDefault()
      pasteInline(event.currentTarget)
      return
    }
    const { send: ownSend, 'follow-up': ownFollowUp } = settings.keys ?? {}
    if (isPressed(event, ownSend)) {
      event.preventDefault()
      submit()
      return
    }
    const sendsOnEnter = ownSend ? ownSend === 'Enter' : settings.sendKey === 'enter'
    if (
      ownFollowUp === undefined ? key === 'Enter' && mod && (shiftKey || sendsOnEnter) : isPressed(event, ownFollowUp)
    ) {
      event.preventDefault()
      send(opposite)
      return
    }
    if (key === 'Enter') {
      // With a key of its own for Send, Enter only adds a line.
      if (!ownSend && (sendsOnEnter ? !shiftKey : mod)) {
        event.preventDefault()
        submit()
      }
      return
    }
    if (suggested && plain && (key === 'Tab' || key === 'ArrowRight')) {
      event.preventDefault()
      replaceDraft({ ...draft, text: suggested })
      return
    }
    const { selectionStart, selectionEnd } = event.currentTarget
    const atStart = selectionStart === 0 && selectionEnd === 0
    if (plain && ((key === 'ArrowUp' && (atStart || recalled)) || (key === 'ArrowDown' && recalled))) {
      if (recall(key === 'ArrowUp' ? -1 : 1)) {
        event.preventDefault()
      }
    }
  }

  const styled = settings.liveMarkdown && draft.text.length <= LIVE_MARKDOWN_LIMIT
  const parts = useMemo(() => (styled ? markdownParts(draft.text) : []), [draft.text, styled])
  const followUpLabel = settings.followUp === 'steer' && chat.canSteer(draft) ? 'Steer' : 'Queue'
  const threadCount = others.length === 1 ? '1 new thread' : `${others.length} new threads`
  const shownProblem = problem ?? limitProblem
  const placeholder = !enabled
    ? 'Open a project to chat'
    : approval
      ? 'Decline and say what to do instead'
      : (suggested ?? (isSide ? 'Ask a question' : 'Ask for a change'))
  const { threads = [] } = draft
  const hasChips = quote !== null || comments.length + draft.files.length + draft.chips.length + threads.length > 0

  const sendsToOthers = others.length > 0

  return (
    <div className="chat-composer-area">
      <ChatQueue chat={chat} />
      {picker ? <ModelNotices models={picker} /> : null}
      <form
        className="chat-composer"
        {...{ [REGION]: 'composer' }}
        aria-label={isSide ? `${sideLabel} composer` : 'Composer'}
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        onDragOver={(event: DragEvent) => {
          if (enabled && event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
          }
        }}
        onDrop={(event: DragEvent) => {
          if (event.dataTransfer.files.length > 0) {
            event.preventDefault()
            if (enabled) {
              attach([...event.dataTransfer.files])
            }
          }
        }}
      >
        {citations.length > 0 ? (
          <ul className="chat-rail__files" aria-label="Cited in your message">
            {citations.map((citation, index) => (
              <li key={citation}>
                <blockquote className="chat-rail__citation">{citation}</blockquote>
                <Button size="small" kind="ghost" aria-label="Remove citation" onClick={() => chat.uncite(index)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {hasChips ? (
          <ul className="chat-composer__chips" aria-label="Attached">
            {comments.map((comment, index) => (
              <Chip
                key={index}
                label={`Comment: ${commentPlace(comment)}`}
                title={`${comment.path}\n${comment.text}`}
                onRemove={() => chat.uncomment(index)}
              />
            ))}
            {quote === null ? null : <Chip label="Selected passage" title={quote} onRemove={chat.dropQuote} />}
            {draft.files.map((file) => (
              <Chip
                key={file.path}
                label={file.name}
                title={file.path}
                icon={file.kind === 'folder' ? <FolderIcon size={12} /> : <FileIcon size={12} />}
                onOpen={file.kind === 'folder' || !onPreview ? undefined : () => onPreview(file.path)}
                onRemove={() =>
                  setDraft((current) => ({
                    ...current,
                    files: current.files.filter((other) => other.path !== file.path)
                  }))
                }
              />
            ))}
            {draft.chips.map((chip) => (
              <Chip
                key={chip.id}
                label={chip.label}
                title={chip.text}
                onRemove={() =>
                  setDraft((current) => ({
                    ...current,
                    chips: current.chips.filter((other) => other.id !== chip.id)
                  }))
                }
              />
            ))}
            {threads.map((link) => (
              <Chip
                key={link.id}
                label={`Thread: ${link.title}`}
                onRemove={() => {
                  setProblem(null)
                  setDraft((current) => ({
                    ...current,
                    threads: current.threads?.filter((other) => other.id !== link.id)
                  }))
                }}
              />
            ))}
          </ul>
        ) : null}
        {delegateModels.length > 0 ? (
          <div className="chat-rail__actions" role="group" aria-label="Models to delegate to">
            {delegateModels.map((model) => (
              <Button
                key={mentionOf(model)}
                size="small"
                kind="ghost"
                title={`Delegate to ${model.label}`}
                onClick={() => nameDelegate(model)}
              >
                {mentionOf(model)}
              </Button>
            ))}
          </div>
        ) : null}
        <div className="chat-composer__field">
          {options.length > 0 ? (
            <ul id={menuId} className="chat-composer__menu" role="listbox" aria-label="Suggestions">
              {options.map((option, index) => (
                <li
                  key={option.key}
                  id={`${menuId}-${index}`}
                  ref={option === active ? (element) => element?.scrollIntoView?.({ block: 'nearest' }) : undefined}
                  role="option"
                  aria-selected={option === active}
                  className="chat-composer__option"
                  // Keeps the caret in the message.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(option)}
                >
                  <span className="chat-composer__option-label">{option.label}</span>
                  <span className="chat-composer__option-detail">{option.detail}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <label className="ui-visually-hidden" htmlFor={inputId}>
            {isSide ? `${sideLabel} message` : 'Message'}
          </label>
          <div className={`chat-composer__text${styled ? ' chat-composer__text--styled' : ''}`}>
            {styled ? (
              <div ref={backdrop} className="chat-composer__backdrop" aria-hidden="true">
                {parts.map((part, index) => (
                  <span key={index} className={`chat-markdown chat-markdown--${part.kind}`}>
                    {part.text}
                  </span>
                ))}
                {'\n'}
              </div>
            ) : null}
            <textarea
              ref={input}
              id={inputId}
              className="chat-composer__input"
              rows={2}
              placeholder={placeholder}
              disabled={!enabled}
              value={draft.text}
              aria-autocomplete="list"
              aria-controls={options.length > 0 ? menuId : undefined}
              aria-activedescendant={active ? `${menuId}-${options.indexOf(active)}` : undefined}
              onChange={(event) => {
                const { value, selectionStart } = event.target
                setRecalled(null)
                setProblem(null)
                setCaret(selectionStart)
                setDraft((current) => ({ ...current, text: value }))
              }}
              onFocus={() => {
                if (!agent) {
                  chat.findAgent()
                }
              }}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onScroll={(event) => {
                if (backdrop.current) {
                  backdrop.current.scrollTop = event.currentTarget.scrollTop
                }
              }}
              onPaste={onPaste}
              onKeyDown={onKeyDown}
            />
          </div>
        </div>
        {suggested ? <p className="chat-composer__hint">Press Tab to use the suggestion.</p> : null}
        {shownProblem ? (
          <p className="chat-composer__problem" role="alert">
            {shownProblem}
          </p>
        ) : null}
        <div className="chat-composer__bar">
          <div className="chat-composer__selects">
            {picker ? <ModelSelects chat={chat} models={picker} /> : null}
            {enabled && agent ? (
              <Select
                className="chat-composer__permissions"
                label={`${isSide ? `${sideLabel} permissions` : 'Permissions'} for ${agent.label}`}
                disabled={status !== 'idle'}
                value={mode ?? ''}
                placeholder="Choose a permission mode"
                options={permissionModeOptions(agent, chat.modeLimit)}
                onValueChange={(value) => {
                  const next = PERMISSION_MODES.find((entry) => entry === value)
                  if (next) {
                    chat.setMode(next)
                  }
                }}
              />
            ) : null}
          </div>
          <div className="chat-composer__send">
            <IconButton
              label="More options"
              title="Attach files, stash the draft, and more"
              aria-expanded={optionsOpen}
              aria-controls={optionsId}
              onClick={onToggleOptions}
            >
              <PlusIcon size={16} />
            </IconButton>
            {status === 'idle' ? (
              <>
                {chat.canStop ? (
                  <Button size="small" kind="secondary" onClick={chat.stop}>
                    Stop child threads
                  </Button>
                ) : null}
                <SendButton
                  type="submit"
                  label={sendsToOthers ? `Send to ${others.length + 1} threads` : 'Send'}
                  inWords={sendsToOthers}
                  disabled={!ready}
                />
              </>
            ) : (
              <>
                {approval ? (
                  <Button type="submit" size="small" disabled={!ready || declining}>
                    Decline and send
                  </Button>
                ) : null}
                <IconButton
                  label={status === 'stopping' ? 'Stopping' : 'Stop turn'}
                  title={status === 'stopping' ? 'Stopping' : 'Stop turn'}
                  variant={empty ? 'selected' : 'filled'}
                  disabled={status === 'stopping'}
                  onClick={chat.stop}
                >
                  <StopIcon size={12} />
                </IconButton>
                {empty ? null : (
                  <SendButton
                    type={approval ? 'button' : 'submit'}
                    label={
                      isSideQuestion
                        ? 'Send'
                        : sendsToOthers
                          ? `${followUpLabel}, and send to ${threadCount}`
                          : followUpLabel
                    }
                    // Next to Decline and send, an arrow alone would not say which one it is.
                    inWords={sendsToOthers || approval !== undefined}
                    secondary={approval !== undefined}
                    disabled={!ready}
                    onClick={approval ? () => send(settings.followUp) : undefined}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </form>
      {caution ? <p className="chat-rail__weak">{caution}</p> : null}
      <div id={optionsId} className="chat-composer__options" hidden={!optionsOpen}>
        <div className="chat-rail__actions">
          <Button size="small" kind="secondary" disabled={!enabled || !filesApi} onClick={() => pick('files')}>
            Attach files
          </Button>
          <Button size="small" kind="secondary" disabled={!enabled || !filesApi} onClick={() => pick('folder')}>
            Attach folder
          </Button>
          {enabled && !unwritten ? (
            <Button size="small" kind="secondary" disabled={reading} onClick={stashDraft}>
              Stash
            </Button>
          ) : null}
          {stash.length > 0 ? (
            <Button
              size="small"
              kind="secondary"
              aria-expanded={stashOpen}
              onClick={() => {
                setStash(readStash(root))
                setStashOpen((open) => !open)
              }}
            >
              Stashed ({stash.length})
            </Button>
          ) : null}
          {enabled && !isSide
            ? (['background', 'next'] as const).map((sendMode) => (
                <Button
                  key={sendMode}
                  size="small"
                  kind="secondary"
                  disabled={!ready || (status !== 'idle' && !isSideQuestion)}
                  onClick={() => send(settings.followUp, sendMode)}
                >
                  {sendMode === 'background' ? 'Send in background' : 'Send and go to next'}
                </Button>
              ))
            : null}
        </div>
        {stashOpen ? (
          <ul className="chat-composer__stash" aria-label="Stashed drafts">
            {stash.map((entry) => (
              <li key={entry.id} className="chat-composer__stashed">
                <span className="chat-queue__text">{toMessage(entry.draft).prompt}</span>
                <Button size="small" kind="ghost" onClick={() => restore(entry)}>
                  Restore
                </Button>
                <Button size="small" kind="ghost" onClick={() => removeStashed(entry)}>
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {picker && pickerRoot !== null ? <ModelOptions chat={chat} models={picker} root={pickerRoot} /> : null}
      </div>
      <UsageLine context={state.context} limits={picker?.limits ?? []} />
    </div>
  )
}
