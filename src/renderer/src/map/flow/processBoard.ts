import type { Size, Spot } from '../board'
import { countText } from '../files'
import { baseName } from '../heads'
import type { DataModel, ModelField, ModelUseKind } from '../../../../shared/graph'
import { cardText, codeSize, MIN_CARD as PART_SIZE, type CardCode, type CardText } from './cardText'
import type { Box } from './layout'
import {
  functionsBelow,
  modelsOf,
  pageProcesses,
  readableName,
  waysBetween,
  type Asked,
  type CodeIndex,
  type PageProcesses,
  type Process,
  type Step,
  type Way
} from './processes'
import { routeLinks, type RoutedLine } from './routes'

export type Part = {
  name: string
  /** What it does, in one sentence. Null when nobody wrote it. */
  text: string | null
  /** Where it runs or stands. */
  detail: string
  /** How much is inside. Empty for a card that opens code. */
  size: string
  /** The function whose brief says what the card does. Null when someone wrote that for the card itself. */
  briefId: string | null
  file: string
  /** Where its code starts. Null for a whole file. */
  line: number | null
  /** `code` is a card that shows its code, and `model` is a kind of thing that the project saves. */
  type: 'brief' | 'code' | 'model'
  /** The function whose code the card shows. */
  codeId: string | null
  /** What a model has, or the first of it. */
  fields: ModelField[]
}

/** The id of a card is also the id of the map that it opens. */
export type PartCard = { id: string; part: Part; /** Whether the map shows the inside of this one. */ isOpen: boolean; lines: CardText; /** Its code, while it shows that. */ code: CardCode | null; position: Spot; size: Size }
export type PartBoard = { name: string; cards: PartCard[]; areas: Box[]; lines: RoutedLine[] }

type Item = { id: string; part: Part }
/** The newest brief of a function or page, if it has one. */
export type BriefLines = ReadonlyMap<string, string>
/** What makes cards taller: their briefs, and the code of those that show it. */
export type Shown = { briefs: BriefLines; codes: ReadonlyMap<string, CardCode> }
const NOTHING: Shown = { briefs: new Map(), codes: new Map() }
/** `label` is what the line says. */
type DrawnWay = Way & { label?: string }
type Target =
  | { type: 'page'; page: string }
  | { type: 'process'; page: string; process: Process }
  | { type: 'step'; page: string; process: Process; step: Step; from: string }
  | { type: 'model'; page: string; model: DataModel }

/** More functions than this are not on one map. The ones farther away are inside the closer ones. */
const MAX_FUNCTIONS = 24
const GRID_COLUMNS = 4
const GRID_GAP: Size = { width: 24, height: 16 }
const BOX_GAP = 88
const GRID_PADDING = 16
const GRID_LABEL = 34

const processId = (page: string, key: string): string => `process:${JSON.stringify([page, key])}`
const stepId = (page: string, key: string, lead: string, from = lead): string => `step:${JSON.stringify([page, key, lead, from])}`

const modelId = (page: string, name: string): string => `model:${JSON.stringify([page, name])}`
/** A model shows this many fields beside the steps, and all of them on its own map. */
const MAIN_FIELDS = 5

/** What an id stands for. Null when its code went away. */
function targetOf(index: CodeIndex, id: string): Target | null {
  if (id.startsWith('model:')) {
    const [page, name] = JSON.parse(id.slice(6)) as [string, string]
    const model = index.models.get(name)
    return model ? { type: 'model', page, model } : null
  }
  const at = id.startsWith('process:') ? 8 : id.startsWith('step:') ? 5 : 0
  if (at === 0) {
    return index.nodes.get(id)?.kind === 'route' ? { type: 'page', page: id } : null
  }
  const [page, key, lead, from] = JSON.parse(id.slice(at)) as [string, string, string?, string?]
  const process = pageProcesses(index, page).processes.find((own) => own.key === key)
  if (!process || lead === undefined) {
    return process ? { type: 'process', page, process } : null
  }
  const step = process.steps.find((own) => own.lead === lead)
  return step && from !== undefined && step.functions.includes(from) ? { type: 'step', page, process, step, from } : null
}

/** A process with one step would be a map with one card, so it shows the functions of that step. */
function onlyStep({ isRest, steps }: Process): Step | null {
  return !isRest && steps.length === 1 ? steps[0]! : null
}

type PartBase = Pick<Part, 'briefId' | 'file' | 'line' | 'type' | 'codeId' | 'fields'>

function codeOf(index: CodeIndex, id: string): PartBase {
  const node = index.nodes.get(id)!
  return { briefId: id, file: node.file!, line: node.code?.line ?? null, type: 'brief', codeId: null, fields: [] }
}

/** With nothing more inside, a card shows its code. */
function asCode(part: Part, id: string): Part {
  return part.size === '' && part.line !== null ? { ...part, type: 'code', codeId: id } : part
}

function processPart(index: CodeIndex, process: Process): Part {
  const { isRest, lead, starts, steps } = process
  const names = index.graph.processNames?.processes
  const written = steps.map((step) => names?.[step.lead]).find((name) => name !== undefined)
  const only = onlyStep(process)
  const code = codeOf(index, lead)
  if (isRest) {
    return { ...code, briefId: null, name: 'Smaller parts', text: 'Parts of the screen that do nothing together', detail: 'Screen', size: countText(steps.length, 'part') }
  }
  // A single function that reads or changes something has a map too, because that shows what.
  const hasInside = only !== null && (only.functions.length > 1 || modelsOf(index, only.functions, process.asked).length > 0)
  const part: Part = {
    ...code,
    ...(written ? { briefId: null } : {}),
    name: written?.name ?? readableName(index, lead),
    text: written?.text ?? index.nodes.get(lead)!.doc,
    // An arrow means that one place asks the other. A process that begins in both has no such order.
    detail: starts.length > 1 ? starts.join(' and ') : [...new Set(steps.map(({ place }) => place))].join(' → '),
    size: only ? (hasInside ? countText(only.functions.length, 'function') : '') : countText(steps.length, 'step')
  }
  return asCode(part, lead)
}

function stepPart(index: CodeIndex, { lead, place, functions }: Step): Part {
  const written = index.graph.processNames?.steps[lead]
  const code = codeOf(index, lead)
  const part: Part = {
    ...code,
    ...(written ? { briefId: null } : {}),
    name: written?.name ?? readableName(index, lead),
    text: written?.text ?? index.nodes.get(lead)!.doc,
    detail: `${place} · ${baseName(code.file)}`,
    size: functions.length > 1 ? countText(functions.length, 'function') : ''
  }
  return asCode(part, lead)
}

function functionPart(index: CodeIndex, id: string, hidden: number): Part {
  const node = index.nodes.get(id)!
  const code = codeOf(index, id)
  return asCode({ ...code, name: node.label, text: node.doc, detail: baseName(code.file), size: hidden > 0 ? `${hidden} more` : '' }, id)
}

/** Without `all`, the fields that a model always has come first. */
function modelPart({ name, file, line, doc, fields }: DataModel, all: boolean): Part {
  const main = [...fields.filter(({ required }) => required), ...fields.filter(({ required }) => !required)].slice(0, MAIN_FIELDS)
  return {
    name,
    text: doc,
    detail: all ? `Open ${baseName(file)}` : '',
    size: all ? '' : countText(fields.length, 'field'),
    briefId: null,
    file,
    line,
    type: 'model',
    codeId: null,
    fields: all ? fields : main
  }
}

function useText(kinds: ReadonlySet<ModelUseKind>): string {
  return kinds.size > 1 ? 'reads, changes' : [...kinds][0]!
}

/** The cards of the models that some functions use, and the lines to them. */
function modelItems(
  index: CodeIndex,
  page: string,
  users: ReadonlyArray<{ id: string; functions: readonly string[] }>,
  asked?: Asked
): { items: Item[]; ways: DrawnWay[] } {
  const ways = users.flatMap(({ id, functions }) =>
    modelsOf(index, functions, asked).map(([name, kinds]) => ({ from: id, to: modelId(page, name), isJob: false, label: useText(kinds), name }))
  )
  const names = [...new Set(ways.map(({ name }) => name))].sort()
  return {
    items: names.map((name) => ({ id: modelId(page, name), part: modelPart(index.models.get(name)!, false) })),
    ways
  }
}

/** An item with its text in lines. A brief is newer than the comment in the code. */
function drawnItem({ id, part }: Item, { briefs, codes }: Shown): Pick<PartCard, 'id' | 'part' | 'lines' | 'code' | 'size'> {
  const text = (part.briefId === null ? undefined : briefs.get(part.briefId)) ?? part.text
  const fields = part.fields.map(({ name, type, required }) => ({ name, type: required ? type : `${type}?` }))
  const lines = cardText(part.name, text, part.detail.split(' · ').concat(part.size), fields, part.type !== 'brief')
  const code = (part.type === 'code' && codes.get(id)) || null
  const more = code ? codeSize(code) : { width: PART_SIZE.width, height: 0 }
  return { id, part: { ...part, text }, lines, code, size: { width: more.width, height: lines.height + more.height } }
}

/** Puts what follows from a card right of it. Every card is right of all that lead to it, except for ways back. */
function place(open: Item, items: Item[], allWays: readonly DrawnWay[], shown: Shown): Omit<PartBoard, 'name'> {
  const drawn = new Map([open, ...items].map((item) => [item.id, drawnItem(item, shown)]))
  // The open card stands left of all others, so its own lines move nothing.
  const ways = allWays.filter(({ from }) => from !== open.id)
  const fromOpen = allWays.filter(({ from }) => from === open.id)
  const next = new Map<string, string[]>()
  for (const { from, to } of ways) {
    next.set(from, [...(next.get(from) ?? []), to])
  }
  const led = new Set(ways.map(({ to }) => to))
  const firsts: string[] = []
  const order: string[] = []
  const seen = new Set<string>()
  const back = new Set<string>()
  const active = new Set<string>()
  const follow = (id: string): void => {
    seen.add(id)
    active.add(id)
    for (const to of next.get(id) ?? []) {
      if (active.has(to)) {
        back.add(JSON.stringify([id, to]))
      } else if (!seen.has(to)) {
        follow(to)
      }
    }
    active.delete(id)
    order.unshift(id)
  }
  // In a circle every card has one before it, so then the first one begins.
  for (const { id } of [...items.filter((item) => !led.has(item.id)), ...items]) {
    if (!seen.has(id)) {
      firsts.push(id)
      follow(id)
    }
  }
  const columns = new Map<string, number>(items.map(({ id }) => [id, 1]))
  for (const id of order) {
    for (const to of next.get(id) ?? []) {
      if (!back.has(JSON.stringify([id, to]))) {
        columns.set(to, Math.max(columns.get(to)!, columns.get(id)! + 1))
      }
    }
  }
  const rows = new Map<string, number>()
  const taken = new Set<string>()
  const putAt = (id: string, from: number): number => {
    let row = from
    while (taken.has(`${columns.get(id)}:${row}`)) {
      row += 1
    }
    rows.set(id, row)
    taken.add(`${columns.get(id)}:${row}`)
    let free = row
    for (const to of next.get(id) ?? []) {
      if (!rows.has(to)) {
        free = putAt(to, free)
      }
    }
    return Math.max(row + 1, free)
  }
  let row = 0
  for (const id of firsts) {
    row = putAt(id, row)
  }
  const rowCount = Math.max(0, ...rows.values()) + 1
  const routed = routeLinks({
    cells: [
      { id: open.id, column: 0, row: 0, start: 0 },
      ...items.map(({ id }) => ({ id, column: columns.get(id)!, row: rows.get(id)!, start: 0 }))
    ],
    bars: [],
    links: [
      ...firsts.filter((id) => fromOpen.every(({ to }) => to !== id)).map((to): DrawnWay => ({ from: open.id, to, isJob: false })),
      ...fromOpen,
      ...ways
    ].map(({ from, to, isJob, label }) => ({
      id: JSON.stringify([from, to, isJob]),
      from,
      to,
      label: isJob ? 'leaves a job' : (label ?? ''),
      automatic: isJob
    })),
    extra: [],
    rowCount,
    columnCount: Math.max(0, ...columns.values()) + 1,
    size: PART_SIZE,
    heightOf: (id) => drawn.get(id)!.size.height,
    widthOf: (id) => drawn.get(id)!.size.width,
    spaceAbove: () => 0,
    belowStart: new Set()
  })
  return {
    areas: [],
    cards: [...drawn.values()].map((item) => ({ ...item, isOpen: item.id === open.id, position: routed.spots.get(item.id)! })),
    lines: routed.lines
  }
}

/** Things without ways between them stand in boxes, one below the other. */
function placeInBoxes(open: Item, groups: ReadonlyArray<{ label: string; items: Item[] }>, shown: Shown): Omit<PartBoard, 'name'> {
  const first = drawnItem(open, shown)
  const left = first.size.width + BOX_GAP
  const cards: PartCard[] = [{ ...first, isOpen: true, position: { x: 0, y: 0 } }]
  const areas: Box[] = []
  const lines: RoutedLine[] = []
  let top = 0
  groups
    .filter(({ items }) => items.length > 0)
    .forEach(({ label, items }, at, all) => {
      const columns = Math.min(GRID_COLUMNS, Math.ceil(items.length / 2))
      const drawn = items.map((item) => drawnItem(item, shown))
      const widths = Array.from({ length: columns }, (_, column) =>
        Math.max(...drawn.filter((_item, index) => index % columns === column).map(({ size }) => size.width))
      )
      let bottom = top + GRID_LABEL
      for (let start = 0; start < drawn.length; start += columns) {
        const row = drawn.slice(start, start + columns)
        let x = left + GRID_PADDING
        row.forEach((item, column) => {
          cards.push({ ...item, isOpen: false, position: { x, y: bottom } })
          x += widths[column]! + GRID_GAP.width
        })
        bottom += Math.max(...row.map(({ size }) => size.height)) + GRID_GAP.height
      }
      const inner = widths.reduce((sum, width) => sum + width + GRID_GAP.width, -GRID_GAP.width)
      const box: Box = {
        id: `box:${at}`,
        label,
        position: { x: left, y: top },
        size: { width: Math.max(GRID_PADDING * 2 + inner, label.length * 7 + 28), height: bottom - GRID_GAP.height + GRID_PADDING - top }
      }
      areas.push(box)
      // Lower boxes have their line further down and further left, so no line crosses another one.
      const y = all.length === 1 ? PART_SIZE.height / 2 : 20 + at * 17
      const x = left - 24 - at * 14
      const end = top + y
      const turn = end === y ? [] : [{ x, y }, { x, y: end }]
      lines.push({
        id: `to ${box.id}`,
        from: open.id,
        to: box.id,
        automatic: false,
        label: null,
        points: [{ x: first.size.width, y }, ...turn, { x: left, y: end }]
      })
      top += box.size.height + 24
    })
  return { areas, cards, lines }
}

/** With a size, the card opens the map of the page. Without one, it opens the file. */
function pagePart(index: CodeIndex, page: string, size: string): Part {
  const { label, doc, file } = index.nodes.get(page)!
  const detail = size === '' ? `Open ${baseName(file!)}` : 'Page'
  return { name: label, text: doc, detail, size, briefId: page, file: file!, line: null, type: 'brief', codeId: null, fields: [] }
}

function pageBoard(index: CodeIndex, shown: Shown, page: string, { processes, ways, screen, jobs }: PageProcesses): PartBoard {
  const open = { id: page, part: pagePart(index, page, '') }
  const items = processes.map((process) => ({ id: processId(page, process.key), part: processPart(index, process) }))
  const byId = [
    ...jobs.map((to) => ({ from: page, to: processId(page, to), isJob: true })),
    ...ways.map(({ from, to, isJob }) => ({ from: processId(page, from), to: processId(page, to), isJob }))
  ]
  // What a component uses outside of its functions, as in `useEffect`, is in no process.
  const models = modelItems(index, page, [{ id: page, functions: screen }])
  return { name: open.part.name, ...place(open, [...items, ...models.items], [...byId, ...models.ways], shown) }
}

function processBoard(index: CodeIndex, shown: Shown, page: string, process: Process): PartBoard {
  const part = processPart(index, process)
  const id = processId(page, process.key)
  const open: Item = { id, part: { ...part, size: '', detail: `Open ${baseName(part.file)}`, type: 'brief', codeId: null } }
  const items = process.steps.map((step) => ({ id: stepId(page, process.key, step.lead), part: stepPart(index, step) }))
  if (process.isRest) {
    return { name: part.name, ...placeInBoxes(open, [{ label: countText(items.length, 'part'), items }], shown) }
  }
  // The processes that this one leads to are on its map too, so the way goes on.
  const others = pageProcesses(index, page).processes.filter(({ key, isRest }) => key !== process.key && !isRest)
  const idOf = new Map<string, string>()
  for (const other of others) {
    other.steps.forEach((step) => idOf.set(step.lead, processId(page, other.key)))
  }
  process.steps.forEach((step) => idOf.set(step.lead, stepId(page, process.key, step.lead)))
  const ways = new Map<string, Way>()
  for (const step of process.steps) {
    const leads = [...others.flatMap((other) => other.steps), ...process.steps]
    for (const { from, to, isJob } of waysBetween(index, [step, ...leads.filter((own) => own.lead !== step.lead)])) {
      if (from === step.lead && idOf.get(to) !== idOf.get(from)) {
        const way = { from: idOf.get(from)!, to: idOf.get(to)!, isJob }
        ways.set(JSON.stringify(way), way)
      }
    }
  }
  const led = new Set([...ways.values()].map(({ to }) => to))
  const after = others
    .map((other) => ({ id: processId(page, other.key), part: processPart(index, other) }))
    .filter((item) => led.has(item.id))
  const users = process.steps.map(({ lead, functions }) => ({ id: stepId(page, process.key, lead), functions }))
  const models = modelItems(index, page, users, process.asked)
  return { name: part.name, ...place(open, [...items, ...after, ...models.items], [...ways.values(), ...models.ways], shown) }
}

function stepBoard(index: CodeIndex, shown: Shown, id: string, page: string, process: Process, step: Step, from: string): PartBoard {
  const inside = new Set(step.functions)
  const all = functionsBelow(index, from, inside)
  const shownFunctions = new Set(all.slice(0, MAX_FUNCTIONS + 1))
  const idOf = (own: string): string => (own === from ? id : stepId(page, process.key, step.lead, own))
  const items = [...shownFunctions].flatMap((own) => {
    if (own === from) {
      return []
    }
    const leadsOn = (index.uses.get(own) ?? []).some(({ to }) => inside.has(to) && !shownFunctions.has(to))
    const hidden = leadsOn ? functionsBelow(index, own, inside).length - 1 : 0
    return [{ id: idOf(own), part: functionPart(index, own, hidden) }]
  })
  // The open function has no line to a function that is only written inside it, unless nothing else leads there.
  const ways = [...shownFunctions].flatMap((own) =>
    (index.uses.get(own) ?? [])
      .filter(({ to, kind }) => shownFunctions.has(to) && to !== from && to !== own && (own !== from || kind !== 'inside'))
      .map(({ to, kind }) => ({ from: idOf(own), to: idOf(to), isJob: kind === 'starts' }))
  )
  const part = functionPart(index, from, 0)
  const isWhole = from === step.lead
  const name = !isWhole ? part.name : onlyStep(process) ? processPart(index, process).name : stepPart(index, step).name
  const users = [...shownFunctions].map((own) => ({
    id: idOf(own),
    // What is not on the map is inside the card that leads to it.
    functions: own === from ? [own] : [own, ...functionsBelow(index, own, inside).filter((other) => !shownFunctions.has(other))]
  }))
  const models = modelItems(index, page, users, process.asked)
  return { name, ...place({ id, part }, [...items, ...models.items], [...ways, ...models.ways], shown) }
}

/** What belongs to a model: who changes and who reads it on any page, and the models that it leads to or that lead to it. */
function modelBoard(index: CodeIndex, shown: Shown, page: string, model: DataModel): PartBoard {
  const changing: Item[] = []
  const reading: Item[] = []
  // The same process can be on many pages. It has one card, and the page that the user came from counts first.
  const found = new Map<string, { page: string; process: Process; addresses: string[]; changes: boolean }>()
  const pages = index.graph.nodes.filter(({ kind }) => kind === 'route').sort((a, b) => (a.label < b.label ? -1 : 1))
  for (const own of pages) {
    const { processes, screen } = pageProcesses(index, own.id)
    // What the page or its component uses itself is in no process, so the page stands for it.
    const onScreen = modelsOf(index, screen)
    const ownKinds = new Map(onScreen).get(model.name)
    if (ownKinds) {
      const part = pagePart(index, own.id, countText(processes.length + onScreen.length, 'part'))
      ;(ownKinds.has('changes') ? changing : reading).push({ id: own.id, part })
    }
    for (const process of processes) {
      const kinds = new Map(modelsOf(index, process.steps.flatMap(({ functions }) => functions), process.asked)).get(model.name)
      if (!kinds || process.isRest) {
        continue
      }
      // Two pages can ask the same handler for different actions, and only one of them changes the model.
      const changes = kinds.has('changes')
      const key = JSON.stringify([changes, process.steps.map(({ lead }) => lead).sort()])
      const known = found.get(key)
      if (!known) {
        found.set(key, { page: own.id, process, addresses: [own.label], changes })
      } else {
        known.addresses.push(own.label)
        if (own.id === page) {
          known.page = page
          known.process = process
        }
      }
    }
  }
  for (const { page: on, process, addresses, changes } of found.values()) {
    const address = index.nodes.get(on)!.label
    const others = addresses.length - 1
    const where = others > 0 ? `${address} and ${countText(others, 'more page')}` : address
    const part = processPart(index, process)
    const item = { id: processId(on, process.key), part: { ...part, detail: `${where} · ${part.detail}` } }
    ;(changes ? changing : reading).push(item)
  }
  const related = new Map<string, string[]>()
  const relate = (name: string, text: string): void => {
    related.set(name, [...(related.get(name) ?? []), text])
  }
  model.fields.forEach(({ name, to }) => to && to !== model.name && relate(to, `Through ${name}`))
  for (const other of [...index.models.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    other.fields.forEach(({ name, to }) => to === model.name && other.name !== model.name && relate(other.name, `Leads here through its ${name}`))
  }
  const relatedItems = [...related].map(([name, texts]): Item => {
    const part = modelPart(index.models.get(name)!, false)
    return { id: modelId(page, name), part: { ...part, text: texts.join(', '), fields: [] } }
  })
  const label = (text: string, { length }: Item[]): string => `${text} · ${length}`
  return {
    name: model.name,
    ...placeInBoxes(
      { id: modelId(page, model.name), part: modelPart(model, true) },
      [
        { label: label('Changed by', changing), items: changing },
        { label: label('Only read by', reading), items: reading },
        { label: label('Related models', relatedItems), items: relatedItems }
      ],
      shown
    )
  }
}

/** The map inside a page, a process or a step. Null when there is none, or when its code went away. */
export function buildInside(index: CodeIndex, id: string, shown: Shown = NOTHING): PartBoard | null {
  const target = targetOf(index, id)
  if (!target) {
    return null
  }
  const { page } = target
  if (target.type === 'model') {
    return modelBoard(index, shown, page, target.model)
  }
  let board: PartBoard
  if (target.type === 'page') {
    board = pageBoard(index, shown, page, pageProcesses(index, page))
  } else if (target.type === 'process') {
    const only = onlyStep(target.process)
    board = only ? stepBoard(index, shown, id, page, target.process, only, only.lead) : processBoard(index, shown, page, target.process)
  } else {
    board = stepBoard(index, shown, id, page, target.process, target.step, target.from)
  }
  return board.cards.length > 1 ? board : null
}

/** What a screen reader says about a card. */
export function partLabel({ name, text, detail, size, type, fields }: Part, isOld: boolean): string {
  const inside = type === 'code' ? 'Shows the code' : size === '' ? 'Opens the file' : `${size} inside`
  const has = fields.length > 0 ? `Has ${fields.map((field) => field.name).join(', ')}` : ''
  return [type === 'model' ? `${name}, a model` : name, isOld ? 'Brief out of date' : '', text, has, detail, inside].filter(Boolean).join('. ')
}
