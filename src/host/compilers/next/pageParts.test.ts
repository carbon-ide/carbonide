import { describe, expect, it } from 'vitest'
import { partsOf, told } from './parts.fixtures'

/** Two functions that load, two that change something and a server action. */
const LIB = {
  'lib/db.ts': ["import postgres from 'postgres'", "export const sql = postgres('')"],
  'lib/bikes.ts': [
    "import { sql } from './db'",
    'export async function getBike(id) { const [bike] = await sql`select * from bikes where id = ${id}`; return bike }',
    'export const getBikes = () => sql`select * from bikes`',
    'export async function saveBike(bike) { await sql`update bikes set name = ${bike.name}` }',
    "export const removeBike = (id) => send(`https://bikes.example.com/${id}`, { method: 'DELETE' })",
    'const send = (url, options) => fetch(url, options)'
  ],
  'lib/actions.ts': ["'use server'", "import { sql } from './db'", 'export async function restart(id) { await sql`insert into restarts (id) values (${id})` }']
}
/** Functions that do not wait themselves, so only the code that calls them waits for the package. */
const RIDES = {
  'lib/rides.ts': [
    "import { PrismaClient } from '@prisma/client'",
    "import axios from 'axios'",
    "import { compareAsc, format } from 'date-fns'",
    'const prisma = new PrismaClient()',
    'export const getRides = () => prisma.ride.findMany()',
    'export const getRide = (id) => prisma.ride.findUnique({ where: { id } })',
    'export const removeRide = (id) => axios.delete(`https://rides.example.com/${id}`)',
    "export const formatDate = (date) => format(date, 'PPP')",
    'export const byDate = (left, right) => compareAsc(left, right)'
  ]
}
const RIDES_TOP = ["import { getRides, getRide, removeRide, formatDate, byDate } from '@/lib/rides'"]
const IMPORTS = [
  "import { getBike, getBikes, saveBike, removeBike } from '@/lib/bikes'",
  "import { restart } from '@/lib/actions'",
  "import { useEffect, useState, useMemo, useCallback, memo } from 'react'"
]

/** The parts of a start page. `body` is the code of its component, and `files` has what it imports. */
function read(body: string[], files: Record<string, string[]> = {}, top: string[] = []) {
  return told(
    partsOf({ ...LIB, ...files, 'app/page.tsx': [...IMPORTS, ...top, 'export default async function Page({ params }) {', ...body, '}'] })
  )
}

/** A component in a file of its own, and its import. */
function component(name: string, lines: string[]): [Record<string, string[]>, string[]] {
  return [{ [`components/${name}.tsx`]: [...IMPORTS, ...lines] }, [`import { ${name} } from '@/components/${name}'`]]
}

describe('what a page reads', () => {
  it('are functions that load something and whose result is used', () => {
    expect(read(['const bike = await getBike(1)', 'return <h1>{bike.name}</h1>']).parts).toEqual(['reads getBike'])
  })

  it('are also functions that only give back the promise of a package', () => {
    expect(read(['const bikes = await getBikes()', 'return <p>{bikes.length}</p>']).parts).toEqual(['reads getBikes'])
    expect(read(['const [bike, bikes] = await Promise.all([getBike(1), getBikes()])', 'return <p>{bikes.length}</p>']).parts).toEqual([
      'reads getBike',
      'reads getBikes'
    ])
  })

  it('are also functions that give back what a method of a package gives', () => {
    expect(read(['const rides = await getRides()', 'return <p>{rides.length}</p>'], RIDES, RIDES_TOP).parts).toEqual(['reads getRides'])
    expect(read(['const [rides] = await Promise.all([getRides()])', 'return <p>{rides.length}</p>'], RIDES, RIDES_TOP).parts).toEqual([
      'reads getRides'
    ])
  })

  it.each([
    ['Promise.all', ['const rides = getRides()', 'const ride = getRide(1)', 'const [all, one] = await Promise.all([rides, ride])', 'return <p>{all.length}{one.name}</p>']],
    ['await', ['const rides = getRides()', 'const ride = getRide(1)', 'return <p>{(await rides).length}{(await ride).name}</p>']],
    ['a list', ['const both = [getRides(), getRide(1)]', 'const [all, one] = await Promise.all(both)', 'return <p>{all.length}{one.name}</p>']]
  ])('are also found when the page waits for the promise later: %s', (_, body) => {
    expect(read(body, RIDES, RIDES_TOP).parts).toEqual(['reads getRides', 'reads getRide'])
  })

  it.each([
    [
      'a query that is made step by step',
      ["let query = supabase.from('bikes').select()", "if (brand) query = query.eq('brand', brand)", 'const { data } = await query', 'return data'],
      ['reads load']
    ],
    ['a promise that is given back by its name', ["const bikes = supabase.from('bikes').select()", 'return bikes'], ['reads load']],
    ['a value that is not waited for', ["const bikes = supabase.from('bikes').select()", 'return { isReady: true }'], []]
  ])('are also found when a function keeps the promise: %s', (_, code, parts) => {
    const isAsync = code.some((line) => line.includes('await'))
    const files = {
      'lib/load.ts': ["import { createClient } from '@supabase/supabase-js'", "const supabase = createClient('')", `export ${isAsync ? 'async ' : ''}function load(brand) {`, ...code, '}']
    }
    expect(read(['const bikes = await load(params.brand)', 'return <p>{bikes.length}</p>'], files, ["import { load } from '@/lib/load'"]).parts).toEqual(parts)
  })

  it('are no formatters whose result is kept and given back', () => {
    const files = { 'lib/day.ts': ["import { format } from 'date-fns'", "export function dayOf(date) { const day = format(date, 'PPP'); return day }"] }
    expect(read(['return <p>{dayOf(params.date)}</p>'], files, ["import { dayOf } from '@/lib/day'"]).parts).toEqual([])
  })

  it('are not found by another constant with the same name', () => {
    const body = ['const date = formatDate(params.date)', 'if (params.id) { const date = getBike(1); await date }', 'return <p>{date}</p>']
    expect(read(body, RIDES, RIDES_TOP).parts).toEqual(['reads getBike'])
  })

  it('are found quickly behind a function that gives back itself in many places', () => {
    const names = ['data', 'items', 'result', 'rows', 'entries', 'page', 'body', 'value']
    const files = {
      'lib/clean.ts': [
        "import axios from 'axios'",
        'export function clean(value) {',
        ...names.map((name) => `  if (value.${name}) return clean(value.${name})`),
        "  return axios.get('https://bikes.example.com')",
        '}'
      ]
    }
    // With a step for each way through the function, this would take hours.
    const result = read(['const bike = await clean(params)', 'return <h1>{bike.name}</h1>'], files, ["import { clean } from '@/lib/clean'"])
    expect(result.parts).toEqual(['reads clean'])
  })

  it('are only the ones that the page calls, not the ones behind them', () => {
    const files = { 'lib/view.ts': ["import { getBike } from './bikes'", 'export async function getView(id) { return { bike: await getBike(id) } }'] }
    const result = read(['const { bike } = await getView(1)', 'return <h1>{bike.name}</h1>'], files, ["import { getView } from '@/lib/view'"])
    expect(result.parts).toEqual(['reads getView'])
  })

  it('are not helpers that only work with values', () => {
    const files = { 'lib/text.ts': ["import { clsx } from 'clsx'", 'export const short = (text) => text.slice(0, 9)', 'export const cn = (...all) => clsx(all)'] }
    const result = read(["return <p className={cn('a')}>{short('text')}</p>"], files, ["import { cn, short } from '@/lib/text'"])
    expect(result).toEqual({ parts: [], connections: [], smaller: '0 components, 2 functions' })
  })

  it.each([
    ['it is never called', 'const getLater = () => getBike(id); return id', []],
    ['it is never called and waits itself', 'async function getLater() { await getBike(id) } return id', []],
    ['it is called', 'const getNow = () => getBike(id); return await getNow()', ['reads view']]
  ])('are not functions that only declare a function that loads, when %s', (_, code, parts) => {
    const files = { 'lib/view.ts': ["import { getBike } from './bikes'", `export async function view(id) { ${code} }`] }
    expect(read(['const bike = await view(1)', 'return <h1>{bike}</h1>'], files, ["import { view } from '@/lib/view'"]).parts).toEqual(parts)
  })

  it.each([
    ['map', ['return <p>{params.dates.map(formatDate)}</p>'], []],
    ['sort', ['return <p>{params.dates.sort(byDate).length}</p>'], []],
    ['a function with map', ['return <p>{labels(params.dates)}</p>'], []],
    ['map that the page waits for', ['const rides = await Promise.all(params.ids.map(getRide))', 'return <p>{rides.length}</p>'], ['reads getRide']],
    ['map in a constant that the page waits for', ['const all = params.ids.map(getRide)', 'const rides = await Promise.all(all)', 'return <p>{rides.length}</p>'], ['reads getRide']],
    ['a function with map that the page waits for', ['const all = await labels(params.dates)', 'return <p>{all}</p>'], []]
  ])('are functions that a list runs only when the page waits for the list: %s', (_, body, parts) => {
    const files = { 'lib/labels.ts': ["import { formatDate } from './rides'", 'export const labels = (dates) => dates.map(formatDate)'] }
    expect(read(body, { ...RIDES, ...files }, [...RIDES_TOP, "import { labels } from '@/lib/labels'"]).parts).toEqual(parts)
  })

  it.each([
    ['a list that the page waits for', ['const rides = await Promise.all(params.ids.map((id) => getRide(id)))'], ['reads getRide']],
    ['a list of async functions', ['const rides = await Promise.all(params.ids.map(async (id) => { const ride = await getRide(id); return ride }))'], ['reads getRide']],
    ['then', ['const ride = await getBike(1).then((bike) => getRide(bike.ride))'], ['reads getBike', 'reads getRide']],
    ['queryFn', ["const { data } = useQuery({ queryKey: ['rides'], queryFn: () => getRides() })"], ['unclear getRides: handed over']],
    ['mutationFn', ['const { data } = useMutation({ mutationFn: (id) => removeRide(id) })'], ['unclear removeRide: handed over']],
    ['useSWR', ["const { data } = useSWR('rides', () => getRides())"], ['unclear getRides: handed over']],
    ['a list that is spread', ['const all = await Promise.all([getBike(1), ...params.ids.map(getRide)])'], ['reads getBike', 'reads getRide']],
    [
      'a list that is kept in a new list with a name',
      ['const rides = params.ids.map(getRide)', 'const all = [getBike(1), ...rides]', 'await Promise.all(all)'],
      ['reads getRide', 'reads getBike']
    ],
    ['filter', ['const ids = await Promise.all(params.ids.filter(getRide))'], []],
    ['filter with a function that waits itself', ['params.ids.filter(async (id) => { await getRide(id) })'], ['unclear getRide: result not used']],
    ['a list that is spread without waiting', ['const all = [...params.dates.map(formatDate)]'], []],
    ['a list that is filtered without its entries', ['const load = async () => params.dates.map(formatDate).filter(Boolean)', 'const all = await load()'], []],
    ['a list that queryFn gives back', ["const { data } = useQuery({ queryFn: async () => { const { data } = await axios.get('/rides'); return data.map((ride) => formatDate(ride)) } })"], []],
    ['a list that then gives back', ['const dates = await getRides().then((rides) => rides.map(formatDate))'], ['reads getRides']],
    ['another list', ['const dates = params.dates.map((date) => formatDate(date))'], []],
    ['reduce', ['const ride = await params.ids.reduce(() => getRide(1), null)'], ['reads getRide']],
    ['reduceRight', ['const ride = await params.ids.reduceRight(() => getRide(1), null)'], ['reads getRide']],
    ['reduce without waiting', ['const text = params.dates.reduce((all, date) => formatDate(date), "")'], []],
    ['for await', ['for await (const ride of params.ids.map(getRide)) console.log(ride)'], ['reads getRide']],
    ['a loop without waiting', ['for (const date of params.dates.map(formatDate)) console.log(date)'], []],
    ['useMemo', ['const date = useMemo(() => formatDate(params.date), [])'], []],
    ['a table', ["const table = useReactTable({ columns: [{ cell: ({ date }) => formatDate(date) }, { cell: formatDate }] })"], []]
  ])('depend on who gets what an arrow function gives back: %s', (_, body, parts) => {
    const top = [
      ...RIDES_TOP,
      "import axios from 'axios'",
      "import { useMutation, useQuery } from '@tanstack/react-query'",
      "import { useReactTable } from '@tanstack/react-table'",
      "import useSWR from 'swr'"
    ]
    expect(read([...body, 'return <p />'], RIDES, top).parts).toEqual(parts)
  })

  it.each([
    ['Promise.all', 'const rides = await getAll(params.ids)', ['reads getAll']],
    ['a loop', 'await getSlowly(params.ids)', ['unclear getSlowly: result not used']],
    ['nothing', 'const days = await daysOf(params.dates)', []]
  ])('depend on what a function of the project waits for: %s', (_, code, parts) => {
    const files = {
      'lib/all.ts': [
        "import { formatDate, getRide } from './rides'",
        'export const getAll = (ids) => Promise.all(ids.map(getRide))',
        'export async function getSlowly(ids) { for (const id of ids) await getRide(id) }',
        'export const daysOf = (dates) => dates.map((date) => formatDate(date))'
      ]
    }
    const top = ["import { daysOf, getAll, getSlowly } from '@/lib/all'"]
    expect(read([code, 'return <p />'],{ ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['a package that runs it again', ['const rides = await retry(() => getRides())']],
    ['a package that runs a list of them', ['const rides = await pAll(params.ids.map((id) => () => getRide(id)))']],
    ['a package that changes a list', ['const days = uniq(params.dates.map(formatDate))']],
    ['a package that groups a list', ['const days = groupBy(params.dates, formatDate)']],
    ['a query that gets a formatted list', ["const rides = await supabase.from('rides').select().in('day', params.dates.map(formatDate))"]],
    ['a list that the code filters before it waits', ['const rides = await Promise.all(params.ids.map(getRide).filter(Boolean))']],
    ['a list that the code fills', ['const requests = []', 'for (const id of params.ids) requests.push(getRide(id))', 'const rides = await Promise.all(requests)']],
    ['a helper that waits for a list', ['const all = (requests) => Promise.all(requests)', 'const rides = await all(params.ids.map(getRide))']],
    ['a cache of Next.js', ["const rides = await unstable_cache(getRides, ['rides'])()"]]
  ])('are left out when it is not clear that they run or who waits for them: %s', (_, body) => {
    const top = [
      ...RIDES_TOP,
      "import { groupBy, uniq } from 'lodash'",
      "import pAll from 'p-all'",
      "import retry from 'p-retry'",
      "import { unstable_cache } from 'next/cache'",
      "import { createClient } from '@supabase/supabase-js'",
      "const supabase = createClient('')"
    ]
    expect(read([...body, 'return <p />'], RIDES, top).parts).toEqual([])
  })

  it('are no formatters that an element gets', () => {
    const body = ['return <><Chart format={(date) => formatDate(date)} /><Chart format={formatDate} /></>']
    expect(read(body, RIDES, [...RIDES_TOP, "import { Chart } from 'charts'"]).parts).toEqual([])
  })

  it.each([
    ['an element of a package', ['return <AsyncSelect loadOptions={getRide} />'], ['unclear getRide: handed over']],
    ['a component that does not show when it runs them', ['return <Picker loadOptions={(id) => getRide(id)} />'], ['shows Picker', 'unclear getRide: handed over']],
    ['a hook', ['const list = useAsyncList({ load: () => getRides() })', 'return <p>{list.length}</p>'], ['unclear getRides: handed over']],
    ['an image', ['return <AsyncSelect loader={formatDate} />'], []]
  ])('are unclear when a name says that they load: %s', (_, body, parts) => {
    const [files, top] = component('Picker', ['export const Picker = ({ loadOptions }) => <p>Pick</p>'])
    const names = [...top, ...RIDES_TOP, "import AsyncSelect from 'react-select/async'", "import { useAsyncList } from 'react-stately'"]
    expect(read(body, { ...RIDES, ...files }, names).parts).toEqual(parts)
  })
})

describe('what a page does', () => {
  it('are functions that change something after a click or a submit', () => {
    const [files, top] = component('Bike', [
      'export function Bike({ id }) {',
      '  const rename = async () => { await saveBike({ name: "New" }) }',
      '  return <><button onClick={rename}>Rename</button><button onClick={() => removeBike(id)}>Remove</button></>',
      '}'
    ])
    expect(read(['return <Bike id={1} />'], files, top)).toEqual({
      parts: ['shows Bike', 'does saveBike', 'does removeBike'],
      connections: ['Bike runs saveBike "Rename"', 'Bike runs removeBike "Remove"'],
      smaller: '0 components, 0 functions'
    })
  })

  it('are also functions of a component that send something themselves', () => {
    const [files, top] = component('Bike', [
      'export function Bike() {',
      "  async function save() { await fetch('https://bikes.example.com', { method: 'POST' }) }",
      "  return <><button onClick={save}>Save</button><button onClick={() => fetch('https://bikes.example.com', { method: 'PUT' })}>Put</button></>",
      '}'
    ])
    const { parts, connections } = read(['return <Bike />'], files, top)
    expect(parts).toEqual(['shows Bike', 'does save', 'does onClick'])
    expect(connections).toEqual(['Bike runs save "Save"', 'Bike runs onClick "Put"'])
  })

  it.each([
    ["{ method: bike ? 'PUT' : 'POST' }", 'does save'],
    ["bike ? { method: 'PUT' } : { method: 'POST' }", 'does save'],
    ["{ method: bike ? 'PUT' : 'GET' }", 'unclear save: may change something'],
    ["{ method: bike ? 'PUT' : bike.method }", 'unclear save: may change something'],
    ["{ method: bike ? 'GET' : 'HEAD' }", 'unclear save: only reads after an event']
  ])('depends on all methods that a request can have: %s', (options, part) => {
    const files = { 'lib/save.ts': [`export const save = (bike) => fetch('https://bikes.example.com', ${options})`] }
    const body = ['return <button onClick={() => save(params)}>Save</button>']
    expect(read(body, files, ["import { save } from '@/lib/save'"]).parts).toEqual([part])
  })

  it.each([
    ['client.post.list.query()', 'unclear run: only reads after an event'],
    ['client.post.create.mutate(1)', 'does run'],
    ['client.post.create(1)', 'does run'],
    ['client.insert(1).values(2)', 'does run']
  ])('depends on the methods that are called, not on the name of a model: %s', (call, part) => {
    const files = { 'lib/run.ts': ["import { createClient } from 'client'", 'const client = createClient()', `export const run = async () => ${call}`] }
    const body = ['return <button onClick={async () => console.log(await run())}>Run</button>']
    expect(read(body, files, ["import { run } from '@/lib/run'"]).parts).toEqual([part])
  })

  it('has no click that only loads the data of SWR again', () => {
    const body = ["const bikes = useSWR('/api/bikes')", 'return <button onClick={() => bikes.mutate()}>Refresh</button>']
    expect(read(body, {}, ["import useSWR from 'swr'"]).parts).toEqual([])
  })

  it.each([
    ['by name', 'onClick={removeRide}'],
    ['in an arrow function', 'onClick={() => removeRide(1)}'],
    ['through another function', 'onClick={() => remove()}']
  ])('has a function that gives back the promise of a package: %s', (_, attribute) => {
    const body = ['const remove = () => removeRide(1)', `return <button ${attribute}>Remove</button>`]
    expect(read(body, RIDES, RIDES_TOP).parts).toEqual(['does removeRide'])
  })

  it.each([
    ['in Promise.all', 'await Promise.all(params.ids.map(removeRide))', 'does removeRide'],
    ['in a list that is spread', 'await Promise.all([...params.ids.map(removeRide)])', 'does removeRide'],
    ['in a loop', 'for (const id of params.ids) await removeRide(id)', 'does removeRide'],
    ['in forEach with await', 'params.ids.forEach(async (id) => { await removeRide(id) })', 'does removeRide'],
    ['in a function of the project', 'removeAll(params.ids)', 'does removeAll'],
    ['in a transaction in a function of the project', 'await removeTogether(params.ids)', 'does removeTogether']
  ])('has a function that runs for each entry of a list: %s', (_, code, part) => {
    const files = {
      'lib/all.ts': [
        "import { PrismaClient } from '@prisma/client'",
        "import { removeRide } from './rides'",
        'const prisma = new PrismaClient()',
        'export function removeAll(ids) { ids.forEach(async (id) => { await removeRide(id) }) }',
        'export const removeTogether = (ids) => prisma.$transaction(ids.map((id) => prisma.ride.delete({ where: { id } })))'
      ]
    }
    const body = [`const remove = async () => { ${code}; close() }`, 'return <button onClick={remove}>Remove</button>']
    expect(read(body, { ...RIDES, ...files }, [...RIDES_TOP, "import { removeAll, removeTogether } from '@/lib/all'"]).parts).toEqual([part])
  })

  it.each([
    ['a state update', 'setRides((rides) => sortRides(rides))', []],
    ['a list in a constant', 'const days = params.dates.map(formatDate); console.log(days)', []],
    ['a list that is joined', "await navigator.clipboard.writeText(params.dates.map(formatDate).join(', '))", []],
    ['a list that useMemo keeps', "await navigator.clipboard.writeText(days.join(', '))", []],
    ['finally', 'await params.ready.finally(() => removeRide(1))', ['does removeRide']],
    ['finally in a longer chain', 'await params.ready.finally(() => removeRide(1)).catch(console.log)', ['does removeRide']],
    ['finally that nothing waits for', 'params.ready.finally(() => removeRide(1))', []],
    ['a longer chain with finally that nothing waits for', 'params.ready.finally(() => removeRide(1)).catch(console.log)', []],
    ['a transition', 'startTransition(() => removeRide(1))', ['does removeRide']],
    ['a transition of a hook', 'startLater(async () => { await removeRide(1) })', ['does removeRide']],
    ['a timer', 'const timer = setTimeout(async () => { await removeRide(1) }, 100)', ['does removeRide']]
  ])('depends on what runs a function after a click: %s', (_, code, parts) => {
    const files = { 'lib/sort.ts': ["import { orderBy } from 'lodash'", "export const sortRides = (rides) => orderBy(rides, 'date')"] }
    const top = [...RIDES_TOP, "import { sortRides } from '@/lib/sort'", "import { startTransition, useTransition } from 'react'"]
    const state = [
      'const [rides, setRides] = useState([])',
      'const [isPending, startLater] = useTransition()',
      'const days = useMemo(() => params.dates.map(formatDate), [])'
    ]
    const body = [...state, `return <button onClick={async (event) => { ${code} }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['a list of functions that the code fills', 'const tasks = []; for (const id of params.ids) tasks.push(() => removeRide(id)); for (const task of tasks) await task()', []],
    ['a list of requests that the code fills', 'const requests = []; for (const id of params.ids) requests.push(removeRide(id)); await Promise.all(requests)', []],
    ['a menu of a package', "showMenu([{ title: 'Remove', onSelect: () => removeRide(1) }])", []],
    ['a list whose requests nothing waits for', 'params.ids.forEach((id) => removeRide(id))', []],
    ['a list whose requests to a package nothing waits for', 'params.ids.forEach((id) => axios.delete(id))', []],
    ['a package that the click waits for', 'await pAll(params.ids.map((id) => () => removeRide(id)))', ['unclear onClick: may change something']],
    ['a package that gets a list that the code fills', 'const tasks = []; for (const id of params.ids) tasks.push(() => removeRide(id)); await pAll(tasks)', ['unclear onClick: may change something']]
  ])('has no part for a function when it is not clear that it runs: %s', (_, code, parts) => {
    const top = [...RIDES_TOP, "import axios from 'axios'", "import { showMenu } from 'menus'", "import pAll from 'p-all'"]
    expect(read([`return <button onClick={async () => { ${code} }}>Go</button>`], RIDES, top).parts).toEqual(parts)
  })

  it.each([
    ['in the attribute', '<form onSubmit={form.handleSubmit(removeRide)} />'],
    ['with a name of its own', '<form onSubmit={submit} />']
  ])('has an unclear function when a package makes the handler from it: %s', (_, element) => {
    const body = ['const form = useForm()', 'const submit = form.handleSubmit(removeRide)', `return ${element}`]
    expect(read(body, RIDES, [...RIDES_TOP, "import { useForm } from 'react-hook-form'"]).parts).toEqual(['unclear removeRide: handed over'])
  })

  it('has no function of a hook that only gave another function', () => {
    const body = ['const form = useForm({ format: removeRide })', 'return <button onClick={form.reset}>Reset</button>']
    expect(read(body, RIDES, [...RIDES_TOP, "import { useForm } from 'react-hook-form'"]).parts).not.toContain('does removeRide')
  })

  it.each([
    ['a method of a parameter', 'showErrors(form, params.errors)'],
    ['a timer', 'hideLater(event.target)'],
    ['a set', 'deselect(selected, params.ids)'],
    ['then', 'resetAfter(form, params.saved)'],
    ['a message', 'toastAll(params.errors)'],
    ['a package that changes something', 'removeEach(params.ids)']
  ])('has nothing that a callback in a function gives back when nobody waits for it: %s', (_, code) => {
    const files = {
      'lib/form.ts': [
        "import axios from 'axios'",
        "import toast from 'react-hot-toast'",
        'export function showErrors(form, errors) { errors.forEach((error) => form.setError(error.field, error)) }',
        'export function hideLater(node) { setTimeout(() => node.remove(), 300) }',
        'export function deselect(selected, ids) { ids.forEach((id) => selected.delete(id)) }',
        'export function resetAfter(form, saved) { saved.then(() => form.setValue("name", "")) }',
        'export function toastAll(errors) { errors.forEach((error) => toast.error(error.message)) }',
        'export function removeEach(ids) { ids.forEach((id) => axios.delete(`https://rides.example.com/${id}`)) }'
      ]
    }
    const top = ["import { deselect, hideLater, removeEach, resetAfter, showErrors, toastAll } from '@/lib/form'", "import { useForm } from 'react-hook-form'"]
    const body = ['const form = useForm()', 'const selected = new Set()', `return <button onClick={(event) => { ${code}; close() }}>Save</button>`]
    expect(read(body, files, top).parts).toEqual([])
  })

  it.each([
    ['a prop', '{ setRides }', '', '[]'],
    ['a prop of a state that a function makes', '{ setRides }', '', '() => readRides()'],
    ['a prop of a state that is filtered', '{ setRides }', '', 'params.rides.filter((ride) => ride.isOpen)'],
    ['a context', '{}', 'const { setRides } = useContext(RidesContext);', '[]'],
    ['a context of the project', '{}', 'const { setRides } = useContext(OwnContext);', '[]']
  ])('has no state update when the setter comes from %s', (_, props, code, start) => {
    const [files, top] = component('SortButton', [
      "import { useContext } from 'react'",
      "import { RidesContext } from 'rides-context'",
      "import { OwnContext } from '@/lib/context'",
      "import { sortRides } from '@/lib/sort'",
      `export const SortButton = (${props}) => { ${code} return <button onClick={() => setRides((rides) => sortRides(rides))}>Sort</button> }`
    ])
    const lib = {
      'lib/sort.ts': [
        "import { orderBy } from 'lodash'",
        "export const sortRides = (rides) => orderBy(rides, 'date')",
        "export const readRides = () => JSON.parse(localStorage.getItem('rides'))"
      ],
      'lib/context.ts': ["import { createContext } from 'react'", 'export const OwnContext = createContext({ rides: [], setRides: () => {} })']
    }
    const body = [`const [rides, setRides] = useState(${start})`, 'return <SortButton setRides={setRides} />']
    expect(read(body, { ...files, ...lib }, [...top, "import { readRides } from '@/lib/sort'"]).parts).toEqual(['shows SortButton'])
  })

  it.each([
    ['a transaction', 'await addBike(params)', 'unclear addBike: may change something'],
    ['a transaction in a function that the click does not wait for', 'addBike(params); close()', 'unclear addBike: may change something'],
    ['a transaction that the function gives back', 'await addBikeShort(params)', 'unclear addBikeShort: may change something'],
    ['a function that gives a client', 'await addWithDb(params)', 'unclear addWithDb: may change something'],
    ['a promise of a client', 'await removeBikeLater(1)', 'does removeBikeLater'],
    ['a promise of a client, with await in then', 'removeBikesLater(params.ids); close()', 'does removeBikesLater'],
    ['a client that React keeps', 'await addCached(params)', 'does addCached']
  ])('has a change of a client: %s', (_, code, part) => {
    const files = {
      'lib/store.ts': [
        "import { cache } from 'react'",
        "import { drizzle } from 'drizzle-orm/postgres-js'",
        "import { withDb } from 'with-db'",
        "import { MongoClient } from 'mongodb'",
        "const db = drizzle('')",
        "const getDb = cache(() => drizzle(''))",
        "const clientPromise = new MongoClient('').connect()",
        'export async function addBike(bike) { await db.transaction((tx) => tx.insert(bikes).values(bike)) }',
        'export const addBikeShort = (bike) => db.transaction((tx) => tx.insert(bikes).values(bike))',
        'export async function addWithDb(bike) { await withDb((db) => db.insert(bikes).values(bike)) }',
        'export async function addCached(bike) { await getDb().insert(bikes).values(bike) }',
        "export const removeBikeLater = (id) => clientPromise.then((client) => client.db().collection('bikes').deleteOne({ _id: id }))",
        "export function removeBikesLater(ids) { clientPromise.then(async (client) => { await client.db().collection('bikes').deleteMany({ ids }) }) }"
      ]
    }
    const top = ["import { addBike, addBikeShort, addCached, addWithDb, removeBikeLater, removeBikesLater } from '@/lib/store'"]
    expect(read([`return <button onClick={async () => { ${code} }}>Go</button>`], files, top).parts).toEqual([part])
  })

  it.each(['copyLink', 'copyInBlock', 'copySafely', 'copyAndWait', 'copyTwice', 'copyThenFunction'])('has no message in then or catch whose result nothing uses: %s', (name) => {
    const files = {
      'lib/copy.ts': [
        "import toast from 'react-hot-toast'",
        "export function copyLink(url) { navigator.clipboard.writeText(url).then(() => toast.success('Copied')) }",
        "export function copyInBlock(url) { navigator.clipboard.writeText(url).then(() => { toast.success('Copied') }) }",
        'export function copySafely(url) { navigator.clipboard.writeText(url).catch((error) => toast.error(error.message)) }',
        "export async function copyAndWait(url) { await navigator.clipboard.writeText(url).then(() => toast.success('Copied')).catch((error) => toast.error(error.message)) }",
        "export function copyTwice(url) { navigator.clipboard.writeText(url).then(() => toast.success('Copied')).then(() => close()) }",
        "export function copyThenFunction(url) { navigator.clipboard.writeText(url).then(() => toast.success('Copied')).then(function () { close() }) }"
      ]
    }
    const body = [`return <button onClick={() => { ${name}(params.url); close() }}>Copy</button>`]
    expect(read(body, files, [`import { ${name} } from '@/lib/copy'`]).parts).toEqual([])
  })

  it.each([
    ['??', 'params.dates?.map(formatDate) ?? []'],
    ['a condition', 'params.dates ? params.dates.map(formatDate) : []'],
    ['&&', 'params.dates && params.dates.map(formatDate)'],
    ['an early return', '{ if (!params.dates) return []; return params.dates.map(formatDate) }']
  ])('has no formatter of a list that useMemo keeps and that can be empty: %s', (_, list) => {
    const body = [
      `const days = useMemo(() => ${list}, [params.dates])`,
      "return <button onClick={async () => { await navigator.clipboard.writeText(days.join(', ')) }}>Copy</button>"
    ]
    expect(read(body, RIDES, RIDES_TOP).parts).toEqual([])
  })

  it.each(['fadeOut', 'fadeEach', 'fadeIn'])('has no change in then of something that the code around it has: %s', (name) => {
    const files = {
      'lib/fade.ts': [
        'export function fadeOut(notes) { notes.forEach((note) => note.animate({ opacity: 0 }, 300).finished.then(() => note.remove())) }',
        'export function fadeEach(notes) { for (const note of notes) { note.animate({ opacity: 0 }, 300).finished.then(() => note.remove()) } }',
        'export function fadeIn(notes) { for (const { node } of notes) { node.animate({ opacity: 0 }, 300).finished.then(() => node.remove()) } }'
      ]
    }
    const body = [`return <button onClick={() => { ${name}(params.notes); close() }}>Hide</button>`]
    expect(read(body, files, [`import { ${name} } from '@/lib/fade'`]).parts).toEqual([])
  })

  it.each(['loadKey', 'loadSafely', 'loadByName'])('has a read in then whose result the next then gets: %s', (name) => {
    const files = {
      'lib/key.ts': [
        "import axios from 'axios'",
        "export function loadKey(setKey) { Notification.requestPermission().then(() => axios.get('https://bikes.example.com/key')).then(({ data }) => setKey(data)) }",
        "export function loadSafely(setKey) { Notification.requestPermission().then(() => axios.get('https://bikes.example.com/key')).catch(() => null).then((key) => setKey(key)) }",
        "export function loadByName(setKey) { Notification.requestPermission().then(() => axios.get('https://bikes.example.com/key')).then(setKey) }"
      ]
    }
    const body = ["const [key, setKey] = useState('')", `return <button onClick={() => { ${name}(setKey); close() }}>Load</button>`]
    expect(read(body, files, [`import { ${name} } from '@/lib/key'`]).parts).toEqual([`unclear ${name}: only reads after an event`])
  })

  it.each([
    ['then', 'copyLink(params.url); close()', []],
    ['catch', 'copySafely(params.url); close()', []],
    ['then in an async function', 'copyAsync(params.url); close()', []],
    ['a read', 'await loadKey(params.ready)', ['unclear loadKey: only reads after an event']],
    ['a read in an async function', 'await loadAsync(params.ready)', ['unclear loadAsync: only reads after an event']],
    ['a change', 'await removeLater(params.ready)', ['does removeLater']],
    ['then in forEach', 'copyEach(params.urls); close()', []],
    ['a read in a list that the function waits for', 'loadEach(params.ready, params.ids); close()', ['unclear loadEach: only reads after an event']]
  ])('has a package in then of a chain that is given back only when the click waits: %s', (_, code, parts) => {
    const files = {
      'lib/copy.ts': [
        "import toast from 'react-hot-toast'",
        "import axios from 'axios'",
        "export const copyLink = (url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied'))",
        "export const copySafely = (url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied')).catch((error) => toast.error(error.message))",
        "export async function copyAsync(url) { return navigator.clipboard.writeText(url).then(() => toast.success('Copied')) }",
        "export const loadKey = (ready) => ready.then(() => axios.get('https://bikes.example.com/key'))",
        "export const loadAsync = async (ready) => ready.then(() => axios.get('https://bikes.example.com/key'))",
        "export const removeLater = (ready) => ready.then(() => axios.delete('https://bikes.example.com/key'))",
        "export function copyEach(urls) { urls.forEach((url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied'))) }",
        'export async function loadEach(ready, ids) { await Promise.all(ids.map((id) => ready.then(() => axios.get(`https://bikes.example.com/${id}`)))) }'
      ]
    }
    const body = [`return <button onClick={async () => { ${code} }}>Go</button>`]
    expect(read(body, files, ["import { copyAsync, copyEach, copyLink, copySafely, loadAsync, loadEach, loadKey, removeLater } from '@/lib/copy'"]).parts).toEqual(parts)
  })

  it.each(['selectAll', 'clearMap', 'clearGroups', 'clearStored', 'selectIn', 'resetLater', 'byId'])(
    'has no change of something that a parameter or the browser hands out: %s',
    (name) => {
      const files = {
        'lib/grid.ts': [
          "import { create } from 'zustand'",
          'const useMapStore = create(() => ({ map: null }))',
          'export const clearStored = () => useMapStore.getState().map.eachLayer((layer) => layer.remove())',
          'export function selectIn(grid) { const { api } = grid.current; return api.forEachNode((node) => node.setSelected(true)) }',
          'export const selectAll = (api) => api.forEachNode((node) => node.setSelected(true))',
          'export const clearMap = (map) => map.eachLayer((layer) => layer.remove())',
          'export const clearGroups = (map) => map.eachGroup((group) => group.eachLayer((layer) => layer.remove()))',
          "export const resetLater = (form) => form.setValue('name', '')",
          'export const byId = (rides) => rides.reduce((all, ride) => all.set(ride.id, ride), new Map())'
        ]
      }
      const body = [`return <button onClick={async () => { await ${name}(params.target) }}>Go</button>`]
      expect(read(body, files, [`import { ${name} } from '@/lib/grid'`]).parts).toEqual([])
    }
  )

  it.each([
    ['a text that grows', 'const slugs = getSlugs()', ['reads getSlugs']],
    ['a list that grows, in an object for a package', 'const tree = useTree({ items: toRows(params.nodes, []) })', []]
  ])('reads a page with a function that calls itself with %s', (_, code, parts) => {
    const files = {
      'lib/docs.ts': [
        "import { readdirSync } from 'node:fs'",
        "import { uniq } from 'lodash'",
        'export const filesIn = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? filesIn(`${folder}/${entry.name}`) : [`${folder}/${entry.name}`])',
        "export const getSlugs = () => uniq(filesIn('content'))",
        'export const toRows = (nodes, parents) => nodes.flatMap((node) => [{ id: node.id, parents }, ...toRows(node.children, [...parents, node.id])])'
      ]
    }
    const top = ["import { getSlugs, toRows } from '@/lib/docs'", "import { useTree } from 'tree'"]
    expect(read([code, 'return <p>Docs</p>'], files, top).parts).toEqual(parts)
  })

  it.each(['copyDays', 'copyArrowDays', 'keepDays', 'keepArrowDays', 'keepShort', 'keepFiltered', 'collectDays'])(
    'has no formatter of a list that goes through a package or stands in an object: %s',
    (name) => {
      const files = {
        'lib/days.ts': [
          "import { uniq } from 'lodash'",
          "import { formatDate } from './rides'",
          "export function copyDays(dates) { navigator.clipboard.writeText(uniq(dates.map(formatDate)).join(', ')) }",
          "export function copyArrowDays(dates) { navigator.clipboard.writeText(uniq(dates.map((date) => formatDate(date))).join(', ')) }",
          "export function keepDays(dates, city) { localStorage.setItem('days', JSON.stringify({ city, days: dates.map(formatDate) })) }",
          "export function keepArrowDays(dates, city) { localStorage.setItem('days', JSON.stringify({ city, days: dates.map((date) => formatDate(date)) })) }",
          "export function keepShort(dates) { const days = dates.map(formatDate); localStorage.setItem('days', JSON.stringify({ days })) }",
          "export function keepFiltered(dates, city) { localStorage.setItem('days', JSON.stringify({ ...city, days: dates.map(formatDate) })) }",
          'export async function collectDays(dates, onSave) { const days = []; for (const date of dates) days.push(formatDate(date)); await onSave(days) }'
        ]
      }
      const body = [`return <button onClick={() => ${name}(params.dates, params.other)}>Go</button>`]
      expect(read(body, { ...RIDES, ...files }, [`import { ${name} } from '@/lib/days'`]).parts).toEqual([])
    }
  )

  it.each(['formatDate', '(date) => formatDate(date)'])('has no formatter of a list that a package changes for a query: %s', (format) => {
    const top = [...RIDES_TOP, "import { uniq } from 'lodash'", "import { createClient } from '@supabase/supabase-js'", "const supabase = createClient('', '')"]
    const body = [`const { data } = await supabase.from('rides').select().in('day', uniq(params.dates.map(${format})))`, 'return <p>{data.length}</p>']
    expect(read(body, RIDES, top).parts).toEqual([])
  })

  it('has a function in the objects that a fixed list makes for a hook', () => {
    const files = { 'lib/query.ts': ["import { getRide } from './rides'", 'export const rideQuery = (city) => ({ queryKey: [city], queryFn: () => getRide(city) })'] }
    const top = ["import { useQueries } from '@tanstack/react-query'", "import { rideQuery } from '@/lib/query'", "const CITIES = ['Bern', 'Basel']"]
    const body = ['const rides = useQueries({ queries: CITIES.map((city) => rideQuery(city)) })', 'return <p>{rides.length}</p>']
    expect(read(body, { ...RIDES, ...files }, top).parts).toEqual(['unclear getRide: handed over'])
  })

  it('has a function that is both read and run from an event only once', () => {
    const [files, top] = component('Bike', ['export function Bike() { return <button onClick={() => touch()}>Touch</button> }'])
    files['components/Bike.tsx']?.unshift("import { touch } from '@/lib/touch'")
    const lib = { 'lib/touch.ts': ["import { sql } from './db'", 'export async function touch() { await sql`update bikes set seen = 1`; return sql`select id from bikes` }'] }
    const result = read(['const seen = await touch()', 'return <Bike seen={seen} />'], { ...files, ...lib }, [...top, "import { touch } from '@/lib/touch'"])
    expect(result.parts).toEqual(['shows Bike', 'does touch'])
  })

  it('finds a server action that is written in the page', () => {
    const result = read(["async function save() { 'use server'; await saveBike({}) }", 'return <form action={save}><button>Save</button></form>'])
    expect(result.parts).toEqual(['does save'])
    expect(result.connections).toEqual([])
  })

  it('finds a server action behind hooks that wrap it', () => {
    const [files, top] = component('Bike', [
      "import { useActionState } from 'react'",
      'export function Bike() { const [state, run] = useActionState(restart, null); return <form action={run}><button>Restart</button></form> }'
    ])
    expect(read(['return <Bike />'], files, top).connections).toEqual(['Bike runs restart "Restart"'])
  })
})

describe('the functions in an object of a file', () => {
  const api = {
    'lib/api.ts': [
      "import { PrismaClient } from '@prisma/client'",
      'const prisma = new PrismaClient()',
      'export const bikeApi = {',
      '  getAll: async () => prisma.bike.findMany(),',
      '  async getOne(id) { return prisma.bike.findUnique({ where: { id } }) },',
      "  remove: (id) => fetch(`https://bikes.example.com/${id}`, { method: 'DELETE' }),",
      '  short: (text) => text.slice(0, 9)',
      '}',
      "export const bikesQuery = { queryKey: ['bikes'], queryFn: () => bikeApi.getAll() }"
    ]
  }
  const apiTop = ["import { bikeApi, bikesQuery } from '@/lib/api'"]

  it('are parts of their own that a page reads', () => {
    const [files, top] = component('Bike', ['export const Bike = ({ bikes }) => <p>{bikes.length}</p>'])
    const body = ['const bikes = await bikeApi.getAll()', 'const bike = await bikeApi.getOne(1)', 'return <><Bike bikes={bikes} />{bikeApi.short(bike.name)}</>']
    expect(read(body, { ...files, ...api }, [...top, ...apiTop])).toEqual({
      parts: ['reads getAll', 'reads getOne', 'shows Bike'],
      connections: ['getAll gives Bike'],
      smaller: '0 components, 1 functions'
    })
  })

  it('are parts of their own that a click runs', () => {
    const [files, top] = component('Bike', [...apiTop, 'export const Bike = ({ id }) => <button onClick={() => bikeApi.remove(id)}>Remove</button>'])
    const result = read(['return <Bike id={1} />'], { ...files, ...api }, top)
    expect(result.parts).toEqual(['shows Bike', 'does remove'])
    expect(result.connections).toEqual(['Bike runs remove "Remove"'])
  })

  it('are parts of their own when a call wraps them', () => {
    const wrapped = { 'lib/api.ts': ["import { cache } from 'react'", "import { sql } from './db'", 'export const bikeApi = { getAll: cache(async () => sql`select * from bikes`) }'] }
    const body = ['const bikes = await bikeApi.getAll()', 'return <p>{bikes.length}</p>']
    expect(read(body, wrapped, ["import { bikeApi } from '@/lib/api'"]).parts).toEqual(['reads getAll'])
  })

  it('are no parts when they are options for other code', () => {
    const body = ['const { data } = useQuery(bikesQuery)', 'return <p>{data.length}</p>']
    expect(read(body, api, [...apiTop, "import { useQuery } from '@tanstack/react-query'"]).parts).toEqual(['unclear getAll: handed over'])
  })
})

describe('the options of a package in an object of a file', () => {
  const auth = {
    'lib/auth.ts': [
      "import { PrismaClient } from '@prisma/client'",
      'const prisma = new PrismaClient()',
      'export const authOptions = {',
      '  callbacks: { signIn: async ({ user }) => { await prisma.user.upsert({ where: user }); return true } },',
      '  events: { async createUser({ user }) { await prisma.log.create({ data: user }) } }',
      '}'
    ]
  }
  const top = ["import { getServerSession } from 'next-auth'", "import { authOptions } from '@/lib/auth'", "import { Auth } from 'auth-ui'"]

  it.each([
    ['in a call', ['const session = await getServerSession(authOptions)', 'return <p>{session.user.name}</p>']],
    ['in a call with more options', ["const session = await getServerSession({ ...authOptions, secret: 'a' })", 'return <p>{session.user.name}</p>']]
  ])('are no parts when the whole object is handed over %s', (_, body) => {
    expect(read(body, auth, top).parts).toEqual([])
  })

  it('are not read by the page when an element gets them', () => {
    const { parts } = read(['return <Auth options={authOptions} />'], auth, top)
    expect(parts).toEqual(['unclear signIn: handed over', 'unclear createUser: handed over'])
  })

  it('do not hide a function of another object that is handed over by its name', () => {
    const api = { 'lib/api.ts': ["import { sql } from './db'", 'export const bikeApi = { getAll: async () => { return await sql`select * from bikes` }, short: (text) => text }'] }
    const names = ["import { bikeApi } from '@/lib/api'", "import { useQuery } from '@tanstack/react-query'"]
    for (const options of ['{ queryFn: bikeApi.getAll }', '{ getAll: bikeApi.getAll }']) {
      expect(read([`const { data } = useQuery(${options})`, 'return <p>{data.length}</p>'], api, names).parts).toEqual(['unclear getAll: handed over'])
    }
  })
})

describe('an action that is handed over as a prop', () => {
  it('belongs to the component that runs it', () => {
    const [files, top] = component('BikeForm', ['export function BikeForm({ onSave }) { return <form action={onSave}><button>Save</button></form> }'])
    expect(read(['return <BikeForm onSave={restart.bind(null, 1)} />'], files, top)).toEqual({
      parts: ['shows BikeForm', 'does restart'],
      connections: ['BikeForm runs restart "Save"'],
      smaller: '0 components, 0 functions'
    })
  })

  it('goes on to a deeper component, which is then listed', () => {
    const [form, top] = component('BikeForm', ["import { Saver } from './Saver'", 'export const BikeForm = ({ onSave }) => <section><Saver onSave={onSave} /></section>'])
    const [saver] = component('Saver', ['export const Saver = ({ onSave }) => <button onClick={() => onSave(1)}>Save</button>'])
    const result = read(['return <BikeForm onSave={restart} />'], { ...form, ...saver }, top)
    expect(result.parts).toEqual(['shows BikeForm', 'shows Saver', 'does restart'])
    expect(result.connections).toEqual(['Saver runs restart "Save"'])
  })

  it('belongs to the component around a building block', () => {
    const [files, top] = component('Bike', ["import { Button } from './ui/button'", 'export const Bike = () => <Button onClick={() => restart(1)}>Restart</Button>'])
    const button = { 'components/ui/button.tsx': ['export const Button = ({ onClick, children }) => <button onClick={onClick}>{children}</button>'] }
    expect(read(['return <Bike />'], { ...files, ...button }, top)).toEqual({
      parts: ['shows Bike', 'does restart'],
      connections: ['Bike runs restart "Restart"'],
      smaller: '1 components, 0 functions'
    })
  })

  it('has no connection when the component does not show that it runs it', () => {
    const [files, top] = component('Bike', ['export const Bike = ({ onSave }) => <p>Bike</p>'])
    const result = read(['return <Bike onSave={restart} />'], files, top)
    expect(result.parts).toEqual(['shows Bike', 'does restart'])
    expect(result.connections).toEqual([])
  })
})

describe('what a page shows', () => {
  it('are the components that it uses directly, while deeper ones and building blocks are counted', () => {
    const [files, top] = component('Bike', ["import { Wheel } from './Wheel'", 'export const Bike = () => <Wheel />'])
    const more = { 'components/Wheel.tsx': ['export const Wheel = () => <i />'], 'components/Card.tsx': ['export const Card = ({ children }) => <div>{children}</div>'] }
    const result = read(['return <Card><Bike /></Card>'], { ...files, ...more }, [...top, "import { Card } from '@/components/Card'"])
    expect(result).toEqual({ parts: ['shows Bike'], connections: [], smaller: '2 components, 0 functions' })
  })

  it('has a deeper component that reads something itself', () => {
    const [files, top] = component('Bike', ["import { Wheel } from './Wheel'", 'export const Bike = () => <Wheel />'])
    const [wheel] = component('Wheel', ['export async function Wheel() { const bike = await getBike(1); return <i>{bike.name}</i> }'])
    const result = read(['return <Bike />'], { ...files, ...wheel }, top)
    expect(result.parts).toEqual(['reads getBike', 'shows Bike', 'shows Wheel'])
    expect(result.connections).toEqual(['getBike gives Wheel'])
  })

  it.each([
    ['in a constant', 'const view = <Bike />', '{view}'],
    ['in an object', 'const views = { main: <Bike />, other: <p /> }', '{views.main}'],
    ['in an object in an object', 'const views = { start: { main: <Bike /> } }', '{views.start.main}']
  ])('has a component that stands at the top of a file %s', (_, line, use) => {
    const [files, top] = component('Bike', ['export const Bike = () => <i />'])
    expect(read([`return <div>${use}</div>`], files, [...top, line]).parts).toEqual(['shows Bike'])
  })

  it('has no component of an object at the top of a file that the page does not use', () => {
    const [files, top] = component('Bike', ['export const Bike = () => <i />'])
    expect(read(['return <div>{views.other}</div>'], files, [...top, 'const views = { main: <Bike />, other: <p /> }']).parts).toEqual([])
  })

  it.each([
    ['a property of an entry', '{views.main.key}'],
    ['a property of a constant', '{view.key}'],
    ['a method of an entry', '{views.main.toString()}']
  ])('has no component at the top of a file when the page only reads %s', (_, use) => {
    const [files, top] = component('Bike', ['export const Bike = () => <i />'])
    const lines = ['const views = { main: <Bike /> }', 'const view = <Bike />']
    expect(read([`return <p>${use}</p>`], files, [...top, ...lines]).parts).toEqual([])
  })

  it('has a component that the third argument of useReducer makes', () => {
    const [files, top] = component('Bike', ['export const Bike = () => <i />'])
    const body = ['const [view] = useReducer((state) => state, null, () => <Bike />)', 'return view']
    expect(read(body, files, [...top, "import { useReducer } from 'react'"]).parts).toEqual(['shows Bike'])
  })

  it('ends at a component that uses itself', () => {
    const [files, top] = component('Comment', ['export function Comment({ item }) { return <li>{item.text}{item.replies.map((reply) => <Comment item={reply} />)}</li> }'])
    const result = read(['const bike = await getBike(1)', 'return <Comment item={bike.comment} />'], files, top)
    expect(result.parts).toEqual(['reads getBike', 'shows Comment'])
    expect(result.connections).toEqual(['getBike gives Comment'])
  })

  it('has components in classes, in memo and behind a dynamic import', () => {
    const files = {
      'components/Old.tsx': ["import { Component } from 'react'", 'export class Old extends Component { render() { return <p /> } }'],
      'components/Kept.tsx': ["import { memo } from 'react'", 'export const Kept = memo(function Kept() { return <p /> })'],
      'components/Late.tsx': ['export default function Late() { return <p /> }']
    }
    const top = [
      "import dynamic from 'next/dynamic'",
      "import { Old } from '@/components/Old'",
      "import { Kept } from '@/components/Kept'",
      "const Late = dynamic(() => import('@/components/Late'))"
    ]
    expect(read(['return <><Old /><Kept /><Late /></>'], files, top).parts).toEqual(['shows Old', 'shows Kept', 'shows Late'])
  })

  it('has no components from packages', () => {
    const result = read(['return <Chart />'], {}, ["import { Chart } from 'charts'"])
    expect(result).toEqual({ parts: [], connections: [], smaller: '0 components, 0 functions' })
  })
})

describe('the way of a value', () => {
  const [files, top] = component('Bike', ['export const Bike = (props) => <p>{props.name}</p>'])
  const gives = (body: string[]): string[] => read(body, files, top).connections

  it.each([
    ['a property', ['const bike = await getBike(1)', 'return <Bike name={bike.name} />']],
    ['a pattern', ['const { name } = await getBike(1)', 'return <Bike name={name} />']],
    ['a spread', ['const bike = await getBike(1)', 'return <Bike {...bike} />']],
    ['an object', ['const bike = await getBike(1)', 'return <Bike value={{ bike }} />']],
    ['a text', ['const bike = await getBike(1)', 'return <Bike name={`The ${bike.name}`} />']],
    ['a child', ['const bike = await getBike(1)', 'return <Bike>{bike.name}</Bike>']],
    ['a promise', ['const bike = getBike(1)', 'return <Bike bike={bike} />']],
    ['map that gets a function', ['const bikes = await Promise.all(params.ids.map(getBike))', 'return <Bike all={bikes} />']],
    ['map with an arrow function', ['const bikes = await Promise.all(params.ids.map((id) => getBike(id)))', 'return <Bike all={bikes} />']],
    ['map with an async function', ['const bikes = await Promise.all(params.ids.map(async (id) => ({ id, bike: await getBike(id) })))', 'return <Bike all={bikes} />']]
  ])('goes through %s', (_, body) => {
    expect(gives(body)).toEqual(['getBike gives Bike'])
  })

  it('goes through the entries of a list', () => {
    expect(gives(['const bikes = await getBikes()', 'return bikes.filter(Boolean).map((bike) => <Bike name={bike.name} />)'])).toEqual(['getBikes gives Bike'])
  })

  it('goes through a list that map makes from another one', () => {
    expect(gives(['const bikes = await getBikes()', 'return <Bike names={bikes.map((bike) => bike.name)} />'])).toEqual(['getBikes gives Bike'])
  })

  it('goes through an arrow function that only gives back the result of another function', () => {
    const body = ['const ride = await getBike(1).then((bike) => getRide(bike.ride))', 'return <Bike ride={ride} />']
    expect(read(body, { ...files, ...RIDES }, [...top, ...RIDES_TOP]).connections).toEqual(['getRide gives Bike'])
  })

  it.each([
    ['in useMemo', ['const rides = use(getRides())', 'const sorted = useMemo(() => sortRides(rides), [rides])', 'return <Bike rides={sorted} />']],
    ['in a hook', ['const rides = useSorted()', 'return <Bike rides={rides} />']]
  ])('goes through a function that only works with values: %s', (_, body) => {
    const sort = {
      'lib/sort.ts': [
        "import { compareAsc } from 'date-fns'",
        "import { use } from 'react'",
        "import { getRides } from './rides'",
        'export const sortRides = (rides) => [...rides].sort((a, b) => compareAsc(a.date, b.date))',
        'export function useSorted() { const rides = use(getRides()); return sortRides(rides) }'
      ]
    }
    const names = [...top, ...RIDES_TOP, "import { use } from 'react'", "import { sortRides, useSorted } from '@/lib/sort'"]
    expect(read(body, { ...files, ...RIDES, ...sort }, names).connections).toEqual(['getRides gives Bike'])
  })

  it('tells the results of several functions apart', () => {
    const body = ['const [bike, bikes] = await Promise.all([getBike(1), getBikes()])', 'return <><p>{bike.name}</p><Bike all={bikes} /></>']
    expect(gives(body)).toEqual(['getBikes gives Bike'])
  })

  it('goes through a function with a very long sum', () => {
    const total = { 'lib/total.ts': ['export function getTotal(bike) {', `  const sum = ${Array<string>(20000).fill('1').join(' + ')}`, '  return bike', '}'] }
    const body = ['const bike = await getBike(1)', 'return <Bike total={getTotal(bike)} />']
    expect(read(body, { ...files, ...total }, [...top, "import { getTotal } from '@/lib/total'"]).connections).toEqual(['getBike gives Bike'])
  })

  it('goes through the props of a component to the next one', () => {
    const [outer, outerTop] = component('Outer', ["import { Inner } from './Inner'", 'export const Outer = ({ bike }) => <Inner name={bike.name} />'])
    const [inner] = component('Inner', ['export const Inner = ({ name }) => <button onClick={() => restart(name)}>Restart</button>'])
    const result = read(['const bike = await getBike(1)', 'return <Outer bike={bike} />'], { ...outer, ...inner }, outerTop)
    expect(result.connections).toEqual(['getBike gives Outer', 'getBike gives Inner', 'Inner runs restart "Restart"'])
  })

  it('goes through a hook to the component that calls it', () => {
    const [bikes, bikesTop] = component('Bikes', ["import { useBikes } from '@/lib/use-bikes'", 'export function Bikes() { const { bikes } = useBikes(); return <p>{bikes.length}</p> }'])
    const hook = { 'lib/use-bikes.ts': ["import { use } from 'react'", "import { getBikes } from './bikes'", 'export function useBikes() { return { bikes: use(getBikes()) } }'] }
    const result = read(['return <Bikes />'], { ...bikes, ...hook }, bikesTop)
    expect(result.parts).toEqual(['reads getBikes', 'shows Bikes'])
    expect(result.connections).toEqual(['getBikes gives Bikes'])
  })

  it.each([
    ['a loop', ['const bikes = await getBikes()', 'let last = null', 'for (const bike of bikes) { last = bike }', 'return <Bike bike={last} />']],
    ['a new value', ['const bikes = await getBikes()', 'return <Bike isEmpty={bikes.length === 0} />']],
    ['a value that is worked out', ['const bikes = await getBikes()', 'return <Bike sum={bikes.reduce((sum, bike) => sum + bike.rides, 0)} />']]
  ])('is lost in %s, so there is no connection', (_, body) => {
    expect(gives(body)).toEqual([])
  })
})

describe('an unclear function', () => {
  it.each([
    ['result not used', ['await getBike(1)', 'return <p />']],
    ['runs by itself', ['const [bikes, setBikes] = useState([])', 'useEffect(() => { getBikes().then(setBikes) }, [])', 'return <p>{bikes.length}</p>']],
    ['only reads after an event', ['return <button onClick={async () => console.log(await getBikes())}>Show</button>']],
    ['handed over', ["const { data } = useQuery({ queryKey: ['bikes'], queryFn: () => getBikes() })", 'return <p>{data.length}</p>']]
  ])('is kept with the reason: %s', (reason, body) => {
    const { parts } = read(body, {}, ["import { useQuery } from '@tanstack/react-query'"])
    expect(parts).toEqual([`unclear ${reason === 'result not used' ? 'getBike' : 'getBikes'}: ${reason}`])
  })

  it('can be one of several that the page waits for without using a result', () => {
    expect(read(['await Promise.all([getBike(1), getBikes()])', 'return <p />']).parts).toEqual([
      'unclear getBike: result not used',
      'unclear getBikes: result not used'
    ])
  })

  it('can be one that sends a request of a kind that the code does not show', () => {
    const files = { 'lib/send.ts': ['export const send = (options) => fetch("https://bikes.example.com", options)'] }
    const top = ["import { send } from '@/lib/send'"]
    expect(read(['return <button onClick={() => send(params)}>Send</button>'], files, top).parts).toEqual(['unclear send: may change something'])
  })

  it('stays unclear when only a package can tell what a click runs', () => {
    const body = ['const { mutate } = useMutation({ mutationFn: saveBike })', 'return <button onClick={() => mutate({})}>Save</button>']
    expect(read(body, {}, ["import { useMutation } from '@tanstack/react-query'"]).parts).toEqual(['unclear saveBike: handed over'])
  })

  it('does not hide that the function also changes something after a click', () => {
    const body = ['const { data } = useMutation({ mutationFn: saveBike })', 'return <button onClick={() => saveBike({})}>Save</button>']
    expect(read(body, {}, ["import { useMutation } from '@tanstack/react-query'"]).parts).toEqual(['does saveBike'])
  })
})

describe('the route handlers of the project', () => {
  const route = { 'app/api/bikes/[id]/route.ts': ["import { sql } from '@/lib/db'", 'export async function GET() { return sql`select id from bikes` }', 'export async function PUT() { await sql`update bikes set a = 1` }'] }
  const [files, top] = component('Bike', [
    'export function Bike({ id }) {',
    "  return <><button onClick={() => fetch(`/api/bikes/${id}`, { method: 'PUT' })}>Save</button><button onClick={() => fetch(`/api/bikes/${id}`)}>Load</button></>",
    '}'
  ])

  it('are parts by the method and address that a component asks for', () => {
    const result = read(['return <Bike id={params.id} />'], { ...files, ...route }, top)
    expect(result.parts).toEqual(['shows Bike', 'does PUT /api/bikes/[id]', 'unclear GET /api/bikes/[id]: only reads after an event'])
    expect(result.connections).toEqual(['Bike runs PUT /api/bikes/[id] "Save"', 'Bike runs GET /api/bikes/[id] "Load"'])
  })

  it.each(['/api/bikes/..', '/api/bikes/.', '/api/bikes/../'])('are not found by an address that leads to another one: %s', (address) => {
    const body = [`return <button onClick={() => fetch('${address}', { method: 'PUT' })}>Save</button>`]
    expect(read(body, route).parts).toEqual(['does onClick'])
  })

  it('are not named when an address can also be the one of a fixed route', () => {
    const [button, buttonTop] = component('Export', [
      "import qs from 'qs'",
      'export const Export = ({ filters }) => <button onClick={() => fetch(`/api/bikes/export${qs.stringify(filters)}`, { method: "PUT" })}>Export</button>'
    ])
    const fixed = { 'app/api/bikes/export/route.ts': ['export async function PUT() { return new Response() }'] }
    expect(read(['return <Export />'], { ...button, ...route }, buttonTop).parts).toEqual(['shows Export', 'does PUT /api/bikes/[id]'])
    expect(read(['return <Export />'], { ...button, ...route, ...fixed }, buttonTop).parts).toEqual(['shows Export', 'does onClick'])
  })

  it('are named when an address only has unknown parts where the fixed route has its name', () => {
    const [button, buttonTop] = component('Save', [
      'export const Save = ({ id, query }) => <button onClick={() => fetch(`/api/bikes/${id}${query}`, { method: "PUT" })}>Save</button>'
    ])
    const fixed = { 'app/api/bikes/export/route.ts': ['export async function PUT() { return new Response() }'] }
    const body = ['return <Save id={params.id} query={params.query} />']
    expect(read(body, { ...button, ...route, ...fixed }, buttonTop).parts).toEqual(['shows Save', 'does PUT /api/bikes/[id]'])
  })

  it('are found with the base path of the project', () => {
    const config = { 'next.config.js': ["module.exports = { basePath: '/shop' }"] }
    const [save, saveTop] = component('Save', [
      "export const Save = ({ id }) => <button onClick={() => fetch(`/shop/api/bikes/${id}`, { method: 'PUT' })}>Save</button>"
    ])
    expect(read(['return <Save id={params.id} />'], { ...save, ...route, ...config }, saveTop).parts).toEqual(['shows Save', 'does PUT /api/bikes/[id]'])
    // Without the base path, the address is not one of the project.
    expect(read(['return <Bike id={params.id} />'], { ...files, ...route, ...config }, top).parts).toEqual(['shows Bike', 'does onClick'])
  })
})

describe('the links of a part', () => {
  const page = { 'app/bikes/page.tsx': ['export default function Bikes() { return null }'] }

  it('belong to the component that has them, but not when the page has them itself', () => {
    const [files, top] = component('Menu2', ["import Link from 'next/link'", 'export const Menu2 = () => <Link href="/bikes">Bikes</Link>'])
    const result = read(['return <><Link href="/bikes">All</Link><Menu2 /></>'], { ...files, ...page }, [...top, "import Link from 'next/link'"])
    expect(result.connections).toEqual(['Menu2 opens /bikes "Bikes"'])
  })

  it('belong to the listed component around one that is only counted', () => {
    const [files, top] = component('Bike', ["import { Deep } from './Deep'", 'export const Bike = () => <Deep />'])
    const [deep] = component('Deep', ["import Link from 'next/link'", 'export const Deep = () => <Link href="/bikes">Bikes</Link>'])
    expect(read(['return <Bike />'], { ...files, ...deep, ...page }, top).connections).toEqual(['Bike opens /bikes "Bikes"'])
  })
})

describe('the pages', () => {
  it('name the other pages that have the same part', () => {
    const [files] = component('Bike', ['export const Bike = () => <p />'])
    const uses = (name: string): string[] => ["import { Bike } from '@/components/Bike'", `export default function ${name}() { return <Bike /> }`]
    const project = { ...files, 'app/page.tsx': uses('Home'), 'app/a/page.tsx': uses('A'), 'app/b/page.tsx': ['export default function B() { return null }'] }
    const result = partsOf(project)
    expect(result.isRead && result.parts.map(({ name, alsoOn }) => [name, alsoOn])).toEqual([['Bike', ['route:/a']]])
  })

  it('can have no parts', () => {
    expect(read(['return <h1>Bikes</h1>'])).toEqual({ parts: [], connections: [], smaller: '0 components, 0 functions' })
  })

  it('have no parts of the layout around them', () => {
    const [files] = component('Menu2', ['export const Menu2 = () => <nav />'])
    const layout = { 'app/layout.tsx': ["import { Menu2 } from '@/components/Menu2'", 'export default function Layout({ children }) { return <><Menu2 />{children}</> }'] }
    expect(read(['return <h1>Bikes</h1>'], { ...files, ...layout }).parts).toEqual([])
  })

  it('are not read in the pages folder or without code', () => {
    expect(partsOf({ 'pages/index.tsx': ['export default function Home() { return null }'] })).toEqual({ page: 'route:/', isRead: false, reason: 'pages folder' })
    expect(partsOf({ 'app/page.mdx': ['# Bikes'] })).toEqual({ page: 'route:/', isRead: false, reason: 'no code' })
  })
})
