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
    ['map', ['return <p>{params.dates.map(formatDate)}</p>'], []],
    ['sort', ['return <p>{params.dates.sort(byDate).length}</p>'], []],
    ['a function with map', ['return <p>{labels(params.dates)}</p>'], []],
    ['map that the page waits for', ['const rides = await Promise.all(params.ids.map(getRide))', 'return <p>{rides.length}</p>'], ['reads getRide']],
    ['a function with map that the page waits for', ['const all = await labels(params.dates)', 'return <p>{all}</p>'], []],
    ['a function with map in Promise.all', ['const all = await Promise.all(labels(params.dates))', 'return <p>{all}</p>'], ['reads labels']]
  ])('are functions that a list runs only when the page waits for the list: %s', (_, body, parts) => {
    const files = { 'lib/labels.ts': ["import { formatDate } from './rides'", 'export const labels = (dates) => dates.map(formatDate)'] }
    expect(read(body, { ...RIDES, ...files }, [...RIDES_TOP, "import { labels } from '@/lib/labels'"]).parts).toEqual(parts)
  })

  it.each([
    ['a list that the page waits for', ['const rides = await Promise.all(params.ids.map((id) => getRide(id)))'], ['reads getRide']],
    ['then', ['const ride = await getBike(1).then((bike) => getRide(bike.ride))'], ['reads getBike', 'reads getRide']],
    ['queryFn', ["const { data } = useQuery({ queryKey: ['rides'], queryFn: () => getRides() })"], ['unclear getRides: handed over']],
    ['mutationFn', ['const { data } = useMutation({ mutationFn: (id) => removeRide(id) })'], ['unclear removeRide: handed over']],
    [
      'a list in a list that the page waits for',
      ['const rides = await Promise.all(params.groups.flatMap((group) => group.ids.map(getRide)))'],
      ['reads getRide']
    ],
    ['a list that is spread', ['const all = await Promise.all([getBike(1), ...params.ids.map(getRide)])'], ['reads getBike', 'reads getRide']],
    ['a list that is made flat', ['const all = await Promise.all(params.groups.map((group) => group.ids.map(getRide)).flat())'], ['reads getRide']],
    ['a list that is filtered', ['const all = await Promise.all(params.ids.map(getRide).filter(Boolean))'], ['reads getRide']],
    ['a list that is kept and filtered', ['const rides = params.ids.map(getRide)', 'const all = await Promise.all(rides.filter(Boolean))'], ['reads getRide']],
    [
      'a list that concat gets',
      ['const all = await Promise.all(params.bikeIds.map(getBike).concat(params.rideIds.map(getRide)))'],
      ['reads getBike', 'reads getRide']
    ],
    [
      'a list that is kept and made flat',
      ['const lists = params.groups.map((group) => group.ids.map(getRide))', 'const all = await Promise.all(lists.flat())'],
      ['reads getRide']
    ],
    [
      'a list that is kept in a new list with a name',
      ['const rides = params.ids.map(getRide)', 'const all = [getBike(1), ...rides]', 'await Promise.all(all)'],
      ['reads getRide', 'reads getBike']
    ],
    ['a list that is kept and joined by concat without waiting', ['const days = params.dates.map(formatDate)', 'const all = [params.first].concat(days)'], []],
    ['a list that is spread without waiting', ['const all = [...params.dates.map(formatDate)]'], []],
    ['a list that is filtered without its entries', ['const load = async () => params.dates.map(formatDate).filter(Boolean)', 'const all = await load()'], []],
    ['a list that queryFn gives back',["const { data } = useQuery({ queryFn: async () => { const { data } = await axios.get('/rides'); return data.map((ride) => formatDate(ride)) } })"], []],
    ['a list by name that queryFn gives back', ["const { data } = useQuery({ queryFn: async () => { const { data } = await axios.get('/rides'); return data.map(formatDate) } })"], []],
    ['a list that then gives back', ['const dates = await getRides().then((rides) => rides.map(formatDate))'], ['reads getRides']],
    ['another list', ['const dates = params.dates.map((date) => formatDate(date))'], []],
    ['useMemo', ['const date = useMemo(() => formatDate(params.date), [])'], []],
    ['a table', ["const table = useReactTable({ columns: [{ cell: ({ date }) => formatDate(date) }, { cell: formatDate }] })"], []]
  ])('depend on who gets what an arrow function gives back: %s', (_, body, parts) => {
    const top = [...RIDES_TOP, "import axios from 'axios'", "import { useMutation, useQuery } from '@tanstack/react-query'","import { useReactTable } from '@tanstack/react-table'"]
    expect(read([...body, 'return <p />'], RIDES, top).parts).toEqual(parts)
  })

  it.each([
    ['uniq', ['const days = uniq(params.dates.map(formatDate))'], []],
    ['uniq in an async function', ['const load = async () => uniq(params.dates.map(formatDate))', 'const days = await load()'], []],
    ['Array.from', ['const days = Array.from({ length: 7 }, (_, index) => formatDate(index))'], []],
    ['Array.from that the page waits for', ['const rides = await Promise.all(Array.from(params.ids, (id) => getRide(id)))'], ['reads getRide']],
    ['groupBy', ['const days = groupBy(params.rides, (ride) => formatDate(ride.date))'], []],
    ['groupBy by name', ['const days = groupBy(params.dates, formatDate)'], []],
    ['groupBy in a function', ['const days = byDay(params.dates)'], []],
    ['a list in a constant', ['const days = params.dates.map(formatDate)', "const rides = await supabase.from('rides').select().in('day', days)"], []],
    ['a list that a function gives', ["const rides = await supabase.from('rides').select().in('day', labels(params.dates))"], []],
    ['a list that a function gives or an empty one', ["const rides = await supabase.from('rides').select().in('day', labelsOrNone(params.dates))"], []],
    ['a list or the function itself', ['const rides = await retry(params.isAll ? params.ids.map(formatDate) : getRides)'], ['reads formatDate', 'reads getRides']],
    ['a list that is spread', ["const rides = await supabase.from('rides').select().in('day', [params.today, ...params.dates.map(formatDate)])"], []],
    ['a list that is spread next to a function', ['const rides = await retry([getRides, ...params.dates.map(formatDate)])'], ['reads getRides', 'reads formatDate']],
    ['a list in a constant of a function', ['const rides = await ridesOn(params.dates)'], ['reads ridesOn']],
    ['a list in a constant that only logs in a function', ['const rides = await logDays(params.dates)'], []],
    ['a call that the page waits for', ['const rides = await retry(() => getRides())'], ['reads getRides']],
    ['a call that the page waits for later', ['const all = retry(getRides)', 'const rides = await all'], ['reads getRides']],
    ['useSWR', ["const { data } = useSWR('rides', () => getRides())"], ['unclear getRides: handed over']]
  ])('are functions that a package runs only when the page waits for it: %s', (_, body, parts) => {
    const files = {
      'lib/supabase.ts': ["import { createClient } from '@supabase/supabase-js'", "export const supabase = createClient('')"],
      'lib/days.ts': [
        "import { groupBy } from 'lodash'",
        "import { formatDate } from './rides'",
        "import { supabase } from './supabase'",
        'export const byDay = (dates) => groupBy(dates, formatDate)',
        'export const labels = (dates) => dates.map(formatDate)',
        'export function labelsOrNone(dates) { if (!dates) return []; return dates.map(formatDate) }',
        "export async function ridesOn(dates) { const days = dates.map(formatDate); return supabase.from('rides').select().in('day', days) }",
        'export function logDays(dates) { const days = dates.map(formatDate); console.log(days) }'
      ]
    }
    const top = [...RIDES_TOP, "import { supabase } from '@/lib/supabase'", "import { byDay, labels, labelsOrNone, logDays, ridesOn } from '@/lib/days'","import { groupBy, uniq } from 'lodash'", "import retry from 'p-retry'", "import useSWR from 'swr'"]
    expect(read([...body, 'return <p />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['a list of values', ["const { data } = useQuery({ queryFn: async () => toRows(await getRides()) })"], ['unclear getRides: handed over']],
    ['a list of values in Promise.all', ['const rows = await Promise.all(toRows(params.rides))'], ['reads toRows']],
    ['lists in a list', ['const rides = await getAll(params.groups)'], ['reads getAll']],
    ['a call that is waited for', ['const rides = await getSafely()'], ['reads getSafely']],
    ['a limit for each entry', ['const rides = await getSlowly(params.ids)'], ['reads getSlowly']],
    ['a list with a second name', ['const rides = await loadFirst(params.ids)'], ['reads loadFirst']],
    ['a sorted list with a second name', ['const rides = await loadSorted(params.ids)'], ['reads loadSorted']],
    ['a list that push gets', ['const rides = await loadAll(params.ids)'], ['reads loadAll']],
    ['a list that for await goes through', ['const rides = await loadEach(params.ids)'], ['reads loadEach']],
    ['a list that only concat gets', ['const days = await countDays(params.dates)'], []],
    [
      'a list that a package gets after a click',
      ['const remove = async () => { await removeAll(params.ids) }', 'return <button onClick={remove}>Remove</button>'],
      ['does removeAll']
    ]
  ])('depend on who gets what an arrow function in a function gives back: %s', (_, body, parts) => {
    const files = {
      'lib/rows.ts': [
        "import retry from 'p-retry'",
        "import pLimit from 'p-limit'",
        "import { z } from 'zod'",
        "import pAll from 'p-all'",
        "import { formatDate, getRide, getRides, removeRide } from './rides'",
        'const schema = z.object({})',
        'const limit = pLimit(2)',
        'const parseRide = (ride) => schema.parse(ride)',
        'export const toRows = (rides) => rides.map((ride) => parseRide(ride))',
        'export const getAll = (groups) => Promise.all(groups.flatMap((group) => group.ids.map(getRide)))',
        'export const getSafely = () => retry(() => getRides())',
        'export const getSlowly = (ids) => Promise.all(ids.map((id) => limit(() => getRide(id))))',
        'export async function loadFirst(ids) { const requests = ids.map(getRide); const first = requests.slice(0, 3); return Promise.all(first) }',
        'export async function loadSorted(ids) { const sorted = ids.map(getRide).toSorted(); return Promise.all(sorted) }',
        'export async function loadAll(ids) { const requests = []; requests.push(...ids.map((id) => getRide(id))); return Promise.all(requests) }',
        'export async function loadEach(ids) { const rides = []; for await (const ride of ids.map((id) => getRide(id))) rides.push(ride); return rides }',
        'export async function countDays(dates) { const days = [].concat(dates.map((date) => formatDate(date))); return days.length }',
        'export const removeAll = (ids) => pAll(ids.map((id) => () => removeRide(id)), { concurrency: 3 })'
      ]
    }
    const top = [...RIDES_TOP, "import { useQuery } from '@tanstack/react-query'", "import { countDays, getAll, getSafely, getSlowly, loadAll, loadEach, loadFirst, loadSorted, removeAll, toRows } from '@/lib/rows'"]
    expect(read([...body, 'return <p />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['a flat list', ['const rides = await Promise.all(requestsOf(params.groups))'], ['reads requestsOf']],
    ['a list that is made flat', ['const rides = await Promise.all(flatOf(params.groups))'], ['reads flatOf']],
    ['a flat list of pairs', ['const rides = await Promise.all(pairsOf(params.groups))'], ['reads pairsOf']],
    ['a flat list without Promise.all', ['const rides = await requestsOf(params.groups)'], []],
    ['a sliced list', ['const top = await Promise.all(topOf(params.ids))'], ['reads topOf']],
    ['a sliced list in then', ['const top = await getRides().then((rides) => sortRides(rides).slice(0, 3))'], ['reads getRides']],
    ['a list that is spread in then', ['const all = await getRides().then((rides) => [params.first, ...sortRides(rides)])'], ['reads getRides']],
    ['a sliced text in then', ['const day = await getRide(1).then((ride) => formatDate(ride.date).slice(0, 3))'], ['reads getRide']]
  ])('depend on who waits for the entries of a list that is given back: %s', (_, body, parts) => {
    const files = {
      'lib/lists.ts': [
        "import { orderBy } from 'lodash'",
        "import { getRide } from './rides'",
        'export const requestsOf = (groups) => groups.flatMap((group) => group.ids.map(getRide))',
        'export const flatOf = (groups) => groups.map((group) => group.ids.map(getRide)).flat()',
        'export const pairsOf = (groups) => groups.flatMap((group) => [getRide(group.a), getRide(group.b)])',
        'export const topOf = (ids) => ids.map(getRide).slice(0, 3)',
        "export const sortRides = (rides) => orderBy(rides, 'date')"
      ]
    }
    const top = [...RIDES_TOP, "import { flatOf, pairsOf, requestsOf, sortRides, topOf } from '@/lib/lists'"]
    expect(read([...body, 'return <p />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['push in forEach without waiting', 'return <p>{daysOf(params.groups)}</p>', []],
    ['push in a short forEach without waiting', 'return <p>{shortDaysOf(params.groups)}</p>', []],
    ['set in forEach without waiting', 'return <p>{dayMapOf(params.rides).size}</p>', []],
    ['concat in forEach without waiting', 'return <p>{concatDays(params.groups)}</p>', []],
    ['push in forEach', 'return <p>{(await ridesOf(params.groups)).length}</p>', ['reads ridesOf']],
    ['push in map', 'return <p>{(await ridesInMap(params.groups)).length}</p>', ['reads ridesInMap']],
    ['push by name', 'return <p>{(await pushNamed(params.ids)).length}</p>', ['reads pushNamed']],
    ['push of a list with a name', 'return <p>{(await pushKept(params.ids)).length}</p>', ['reads pushKept']],
    ['concat in forEach', 'return <p>{(await concatAll(params.groups)).length}</p>', ['reads concatAll']],
    ['concat by name', 'return <p>{(await concatNamed(params.ids)).length}</p>', ['reads concatNamed']],
    ['a spread in a new list', 'return <p>{(await spreadAll(params.groups)).length}</p>', ['reads spreadAll']],
    ['console', 'return <p>{await logAll(params.dates)}</p>', []],
    ['push of a list in forEach, given back', 'return <p>{(await Promise.all(listedIn(params.groups))).length}</p>', ['reads listedIn']],
    ['push of a list in a for loop, given back', 'return <p>{(await Promise.all(listedFor(params.groups))).length}</p>', ['reads listedFor']],
    ['push of a request in forEach, given back', 'return <p>{(await Promise.all(singleIn(params.ids))).length}</p>', ['reads singleIn']],
    ['push of a request in a for loop, given back', 'return <p>{(await Promise.all(singleFor(params.ids))).length}</p>', ['reads singleFor']],
    ['push of a list in forEach, given back without Promise.all', 'return <p>{(await listedIn(params.groups)).length}</p>', []],
    ['push of a request in forEach, given back without Promise.all', 'return <p>{(await singleIn(params.ids)).length}</p>', []],
    ['push of a request that a function of the project gets', 'return <p>{(await singleAll(params.ids)).length}</p>', ['reads singleAll']]
  ])('depend on who waits for a list that a function puts together: %s', (_, body, parts) => {
    const files = {
      'lib/collect.ts': [
        "import { PrismaClient } from '@prisma/client'",
        "import { formatDate, getRide } from './rides'",
        'const prisma = new PrismaClient()',
        'export function daysOf(groups) { const days = []; groups.forEach((group) => { days.push(...group.dates.map((date) => formatDate(date))) }); return days }',
        'export function shortDaysOf(groups) { const days = []; groups.forEach((group) => days.push(...group.dates.map((date) => formatDate(date)))); return days }',
        'export function dayMapOf(rides) { const days = new Map(); rides.forEach((ride) => { days.set(ride.id, ride.dates.map((date) => formatDate(date))) }); return days }',
        'export function concatDays(groups) { let days = []; groups.forEach((group) => { days = days.concat(group.dates.map((date) => formatDate(date))) }); return days }',
        'export function ridesOf(groups) { const requests = []; groups.forEach((group) => { requests.push(...group.ids.map((id) => prisma.ride.findUnique({ where: { id } }))) }); return Promise.all(requests) }',
        'export function ridesInMap(groups) { const requests = []; groups.map((group) => { requests.push(...group.ids.map((id) => getRide(id))) }); return Promise.all(requests) }',
        'export function pushNamed(ids) { const requests = []; requests.push(...ids.map(getRide)); return Promise.all(requests) }',
        'export function pushKept(ids) { const requests = []; const rides = ids.map(getRide); requests.push(...rides); return Promise.all(requests) }',
        'export function concatAll(groups) { let requests = []; groups.forEach((group) => { requests = requests.concat(group.ids.map((id) => getRide(id))) }); return Promise.all(requests) }',
        'export function concatNamed(ids) { let requests = []; requests = requests.concat(ids.map(getRide)); return Promise.all(requests) }',
        'export function spreadAll(groups) { let requests = []; for (const group of groups) { requests = [...requests, ...group.ids.map((id) => getRide(id))] } return Promise.all(requests) }',
        'export function listedIn(groups) { const requests = []; groups.forEach((group) => { requests.push(...group.ids.map((id) => getRide(id))) }); return requests }',
        'export function listedFor(groups) { const requests = []; for (const group of groups) { requests.push(...group.ids.map((id) => getRide(id))) } return requests }',
        'export function singleIn(ids) { const requests = []; ids.forEach((id) => { requests.push(getRide(id)) }); return requests }',
        'export function singleFor(ids) { const requests = []; for (const id of ids) { requests.push(getRide(id)) } return requests }',
        'const all = (requests) => Promise.all(requests)',
        'export function singleAll(ids) { const requests = []; ids.forEach((id) => { requests.push(getRide(id)) }); return all(requests) }',
        'export function logAll(dates) { const days = dates.map(formatDate); console.log(days); console.log(dates.map((date) => formatDate(date))); return days.length }'
      ]
    }
    const names = 'concatAll, concatDays, concatNamed, dayMapOf, daysOf, listedFor, listedIn, logAll, pushKept, pushNamed, ridesInMap, ridesOf, shortDaysOf, singleAll, singleFor, singleIn, spreadAll'
    expect(read([body], { ...RIDES, ...files }, [`import { ${names} } from '@/lib/collect'`]).parts).toEqual(parts)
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

  it('are also found when a package keeps their result', () => {
    const files = { 'lib/kept.ts': ["import { unstable_cache } from 'next/cache'", "import { sql } from './db'", 'export const getKept = unstable_cache(async () => sql`select id from bikes`)'] }
    const result = read(['const kept = await getKept()', 'return <p>{kept.length}</p>'], files, ["import { getKept } from '@/lib/kept'"])
    expect(result.parts).toEqual(['reads getKept'])
  })

  it.each([
    ['in a function', 'getCachedRides()', 'reads getCachedRides'],
    ['in the page', "unstable_cache(() => getRides(), ['rides'])()", 'reads getRides'],
    ['in the page by name', "unstable_cache(getRides, ['rides'])()", 'reads getRides']
  ])('are also found when the function that a package gives back is called at once: %s', (_, call, part) => {
    const files = { 'lib/cached.ts': ["import { unstable_cache } from 'next/cache'", "import { getRides } from './rides'", "export const getCachedRides = () => unstable_cache(getRides, ['rides'])()"] }
    const top = [...RIDES_TOP, "import { unstable_cache } from 'next/cache'", "import { getCachedRides } from '@/lib/cached'"]
    expect(read([`const rides = await ${call}`, 'return <p>{rides.length}</p>'], { ...RIDES, ...files }, top).parts).toEqual([part])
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
    ['by name', 'params.ids.forEach(removeRide)', 'does removeRide'],
    ['in an arrow function', 'params.ids.forEach((id) => removeRide(id))', 'does removeRide'],
    ['in a list that is spread', 'await Promise.all([...params.ids.map(removeRide)])', 'does removeRide'],
    ['in a function of the project', 'removeAll(params.ids)', 'does removeAll'],
    ['in an arrow function in a function of the project', 'removeEach(params.ids)', 'does removeEach'],
    ['in a transaction in a function of the project', 'await removeTogether(params.ids)', 'does removeTogether']
  ])('has a function that runs for each entry of a list: %s', (_, code, part) => {
    const files = {
      'lib/all.ts': [
        "import { PrismaClient } from '@prisma/client'",
        "import { removeRide } from './rides'",
        'const prisma = new PrismaClient()',
        'export function removeAll(ids) { ids.forEach(removeRide) }',
        'export function removeEach(ids) { ids.forEach((id) => removeRide(id)) }',
        'export const removeTogether = (ids) => prisma.$transaction(ids.map((id) => prisma.ride.delete({ where: { id } })))'
      ]
    }
    const body = [`const remove = async () => { ${code}; close() }`, 'return <button onClick={remove}>Remove</button>']
    expect(read(body, { ...RIDES, ...files }, [...RIDES_TOP, "import { removeAll, removeEach, removeTogether } from '@/lib/all'"]).parts).toEqual([part])
  })

  it.each([
    ['a state update', 'setRides((rides) => sortRides(rides))', []],
    ['a list in a constant', 'const days = params.dates.map(formatDate); console.log(days)', []],
    ['a list that is joined', "await navigator.clipboard.writeText(params.dates.map(formatDate).join(', '))", []],
    ['a list that useMemo keeps', "await navigator.clipboard.writeText(days.join(', '))", []],
    ['a transition', 'startTransition(() => removeRide(1))', ['does removeRide']],
    ['a timer', 'const timer = setTimeout(() => removeRide(1), 100)', ['does removeRide']],
    ['a form', 'form.handleSubmit(removeRide)(event)', ['does removeRide']]
  ])('depends on what runs a function after a click: %s', (_, code, parts) => {
    const files = { 'lib/sort.ts': ["import { orderBy } from 'lodash'", "export const sortRides = (rides) => orderBy(rides, 'date')"] }
    const top = [...RIDES_TOP, "import { sortRides } from '@/lib/sort'", "import { startTransition } from 'react'", "import { useForm } from 'react-hook-form'"]
    const state = ['const [rides, setRides] = useState([])', 'const form = useForm()', 'const days = useMemo(() => params.dates.map(formatDate), [])']
    const body = [...state, `return <button onClick={async (event) => { ${code} }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['a method of a parameter', 'showErrors(form, params.errors)', []],
    ['a timer', 'hideLater(event.target)', []],
    ['a set', 'deselect(selected, params.ids)', []],
    ['then', 'resetAfter(form, params.saved)', []],
    ['a message', 'toastAll(params.errors)', []],
    ['a package that changes something', 'removeEach(params.ids)', ['does removeEach']]
  ])('depends on what a callback in a function gives back that nobody waits for: %s', (_, code, parts) => {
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
    expect(read(body, files, top).parts).toEqual(parts)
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
    ['a transaction', 'await addBike(params)', ['does addBike']],
    ['a transaction in a function that the click does not wait for', 'addBike(params); close()', ['does addBike']],
    ['a function that gives a client', 'await addWithDb(params)', ['does addWithDb']],
    ['a promise of a client', 'await removeBikeLater(1)', ['does removeBikeLater']],
    ['a promise of a client without waiting', 'removeBikesLater(params.ids); close()', ['does removeBikesLater']],
    ['a client in a then of its own', 'removeAfterPing(1); close()', ['does removeAfterPing']]
  ])('has a change that a callback gives back with what it gets: %s', (_, code, parts) => {
    const files = {
      'lib/store.ts': [
        "import { drizzle } from 'drizzle-orm/postgres-js'",
        "import { withDb } from 'with-db'",
        "import { MongoClient } from 'mongodb'",
        "const db = drizzle('')",
        "const clientPromise = new MongoClient('').connect()",
        'export async function addBike(bike) { await db.transaction((tx) => tx.insert(bikes).values(bike)) }',
        'export async function addWithDb(bike) { await withDb((db) => db.insert(bikes).values(bike)) }',
        "export const removeBikeLater = (id) => clientPromise.then((client) => client.db().collection('bikes').deleteOne({ _id: id }))",
        "export function removeBikesLater(ids) { clientPromise.then((client) => client.db().collection('bikes').deleteMany({ ids })) }",
        "export function removeAfterPing(id) { clientPromise.then((client) => client.ping().then(() => client.db().collection('bikes').deleteOne({ _id: id }))) }"
      ]
    }
    const top = ["import { addBike, addWithDb, removeAfterPing, removeBikeLater, removeBikesLater } from '@/lib/store'"]
    expect(read([`return <button onClick={async () => { ${code} }}>Go</button>`], files, top).parts).toEqual(parts)
  })

  it.each(['copyLink', 'copyInBlock', 'copySafely', 'copyAndWait'])('has no message in then or catch whose result nothing uses: %s', (name) => {
    const files = {
      'lib/copy.ts': [
        "import toast from 'react-hot-toast'",
        "export function copyLink(url) { navigator.clipboard.writeText(url).then(() => toast.success('Copied')) }",
        "export function copyInBlock(url) { navigator.clipboard.writeText(url).then(() => { toast.success('Copied') }) }",
        'export function copySafely(url) { navigator.clipboard.writeText(url).catch((error) => toast.error(error.message)) }',
        "export async function copyAndWait(url) { await navigator.clipboard.writeText(url).then(() => toast.success('Copied')).catch((error) => toast.error(error.message)) }"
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

  it.each([
    ['a package that the function waits for', 'removeAll(params.ids); close()', ['does removeAll']],
    ['a package that gets the list by its name', 'removeKept(params.ids); close()', ['does removeKept']],
    ['a package that gets the list by its name, with a click that waits', 'await removeKept(params.ids)', ['does removeKept']],
    ['a package in then', 'removeThen(params.loaded); close()', ['does removeThen']],
    ['a package in forEach', 'removeGroups(params.groups); close()', ['does removeGroups']],
    ['a state update', 'await showDays(params.dates, setDays)', []]
  ])('depends on what gets a list in a function after a click: %s', (_, code, parts) => {
    const files = {
      'lib/remove.ts': [
        "import pAll from 'p-all'",
        "import { formatDate, removeRide } from './rides'",
        'export async function removeAll(ids) { await pAll(ids.map((id) => () => removeRide(id))) }',
        'export async function removeKept(ids) { const tasks = ids.map((id) => () => removeRide(id)); await pAll(tasks, { concurrency: 3 }) }',
        'export function removeThen(loaded) { loaded.then((ids) => pAll(ids.map((id) => () => removeRide(id)))) }',
        'export function removeGroups(groups) { groups.forEach((group) => { pAll(group.ids.map((id) => () => removeRide(id))) }) }',
        'export async function showDays(dates, setDays) { const days = dates.map(formatDate); setDays(days) }'
      ]
    }
    const top = [...RIDES_TOP, "import { removeAll, removeGroups, removeKept, removeThen, showDays } from '@/lib/remove'"]
    const body = ['const [days, setDays] = useState([])', `return <button onClick={async () => { ${code} }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['push in forEach', 'removePushed(params.groups); close()', ['does removePushed']],
    ['push in a short forEach', 'removeShort(params.groups); close()', ['does removeShort']],
    ['push in a for loop', 'removeLooped(params.groups); close()', ['does removeLooped']],
    ['push that a package waits for', 'removeLimited(params.groups); close()', ['does removeLimited']],
    ['concat', 'removeJoined(params.groups); close()', ['does removeJoined']],
    ['a spread in a new list', 'removeSpread(params.groups); close()', ['does removeSpread']],
    ['push without waiting', 'keepDays(params.groups); close()', []]
  ])('has a change whose requests a function collects and waits for itself: %s', (_, code, parts) => {
    const files = {
      'lib/collect.ts': [
        "import pAll from 'p-all'",
        "import { formatDate, removeRide } from './rides'",
        'export async function removePushed(groups) { const requests = []; groups.forEach((group) => { requests.push(...group.ids.map((id) => removeRide(id))) }); await Promise.all(requests) }',
        'export async function removeShort(groups) { const requests = []; groups.forEach((group) => requests.push(...group.ids.map(removeRide))); await Promise.all(requests) }',
        'export async function removeLooped(groups) { const requests = []; for (const group of groups) { requests.push(...group.ids.map((id) => removeRide(id))) } await Promise.all(requests) }',
        'export async function removeLimited(groups) { const tasks = []; groups.forEach((group) => { tasks.push(...group.ids.map((id) => () => removeRide(id))) }); await pAll(tasks) }',
        'export async function removeJoined(groups) { let requests = []; groups.forEach((group) => { requests = requests.concat(group.ids.map((id) => removeRide(id))) }); await Promise.all(requests) }',
        'export async function removeSpread(groups) { let requests = []; for (const group of groups) { requests = [...requests, ...group.ids.map((id) => removeRide(id))] } await Promise.all(requests) }',
        'export async function keepDays(groups) { const days = []; groups.forEach((group) => { days.push(...group.dates.map((date) => formatDate(date))) }); await save(days.length) }'
      ]
    }
    const names = 'keepDays, removeJoined, removeLimited, removeLooped, removePushed, removeShort, removeSpread'
    const body = [`return <button onClick={() => { ${code} }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, [`import { ${names} } from '@/lib/collect'`]).parts).toEqual(parts)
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

  it.each([
    ['a function of the project', 'const days = await daysIn(params.query)', '', []],
    ['a function of the project, with an arrow function', 'const days = await arrowDaysIn(params.query)', '', []],
    ['a function of the project that waits', 'const rides = await ridesIn(params.ids)', '', ['reads ridesIn']],
    ['a function of the project that waits, with an arrow function', 'const rides = await arrowRidesIn(params.ids)', '', ['reads arrowRidesIn']],
    ['a global', '', 'keepDays(params.dates)', []],
    ['a global, with an arrow function', '', 'keepArrowDays(params.dates)', []],
    ['a package whose result has a method', '', 'joinDays(params.dates)', []],
    ['a parameter', '', 'tellDays(params.dates, params.onChange)', []]
  ])('has no formatter of a list that a call gets that cannot wait for it: %s', (_, code, click, parts) => {
    const files = {
      'lib/keep.ts': [
        "import { uniq } from 'lodash'",
        "import { formatDate, getRide } from './rides'",
        'const sortDays = (days) => days.toSorted()',
        'const all = (promises) => Promise.all(promises)',
        'export async function daysIn(query) { const { dates } = await query; return sortDays(dates.map(formatDate)) }',
        'export async function arrowDaysIn(query) { const { dates } = await query; return sortDays(dates.map((date) => formatDate(date))) }',
        'export async function ridesIn(ids) { return all(ids.map(getRide)) }',
        'export async function arrowRidesIn(ids) { return all(ids.map((id) => getRide(id))) }',
        "export function keepDays(dates) { localStorage.setItem('days', JSON.stringify(dates.map(formatDate))) }",
        "export function keepArrowDays(dates) { localStorage.setItem('days', JSON.stringify(dates.map((date) => formatDate(date)))) }",
        "export function joinDays(dates) { document.title = uniq(dates.map(formatDate)).join(', ') }",
        'export function tellDays(dates, onChange) { onChange(dates.map(formatDate)) }'
      ]
    }
    const names = 'arrowDaysIn, arrowRidesIn, daysIn, joinDays, keepArrowDays, keepDays, ridesIn, tellDays'
    const body = [code, `return <button onClick={() => ${click || 'close()'}}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, [`import { ${names} } from '@/lib/keep'`]).parts).toEqual(parts)
  })

  it.each([
    ['a transaction', 'await addBike(params)', ['does addBike']],
    ['a function that gives a client', 'await addWithDb(params)', ['does addWithDb']],
    ['a method of a parameter of the function', 'await resetLater(params.form)', []],
    ['a map that reduce fills', 'await byId(params.rides)', []],
    ['a state update', 'setIds((ids) => ids.delete(1))', []]
  ])('has a change in a callback when the function gives the call back: %s', (_, code, parts) => {
    const files = {
      'lib/store.ts': [
        "import { drizzle } from 'drizzle-orm/postgres-js'",
        "import { withDb } from 'with-db'",
        "const db = drizzle('')",
        'export const addBike = (bike) => db.transaction((tx) => tx.insert(bikes).values(bike))',
        'export function addWithDb(bike) { return withDb((db) => db.insert(bikes).values(bike)) }',
        "export const resetLater = (form) => form.setValue('name', '')",
        'export const byId = (rides) => rides.reduce((all, ride) => all.set(ride.id, ride), new Map())'
      ]
    }
    const body = ['const [ids, setIds] = useState(new Set())', `return <button onClick={async () => { ${code} }}>Go</button>`]
    expect(read(body, files, ["import { addBike, addWithDb, byId, resetLater } from '@/lib/store'"]).parts).toEqual(parts)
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

  it('has no message in then when the next then gets nothing', () => {
    const files = {
      'lib/copy.ts': [
        "import toast from 'react-hot-toast'",
        "export function copyLink(url) { navigator.clipboard.writeText(url).then(() => toast.success('Copied')).then(() => close()) }"
      ]
    }
    const body = ['return <button onClick={() => { copyLink(params.url); close() }}>Copy</button>']
    expect(read(body, files, ["import { copyLink } from '@/lib/copy'"]).parts).toEqual([])
  })

  it.each(['removeGroups', 'removeSoon', 'removeInTransition'])('has a change in a list that a short callback hands to a package: %s', (name) => {
    const files = {
      'lib/short.ts': [
        "import { startTransition } from 'react'",
        "import pAll from 'p-all'",
        "import { removeRide } from './rides'",
        'export function removeGroups(groups) { groups.forEach((group) => pAll(group.ids.map((id) => () => removeRide(id)))) }',
        'export function removeSoon(ids) { setTimeout(() => pAll(ids.map((id) => () => removeRide(id))), 100) }',
        'export function removeInTransition(ids) { startTransition(() => pAll(ids.map((id) => () => removeRide(id)))) }'
      ]
    }
    const body = [`return <button onClick={() => { ${name}(params.all); close() }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, [`import { ${name} } from '@/lib/short'`]).parts).toEqual([`does ${name}`])
  })

  it.each([
    ['then', 'copyLink(params.url); close()', []],
    ['catch', 'copySafely(params.url); close()', []],
    ['then in a function with return', 'copyAndReturn(params.url); close()', []],
    ['a read', 'await loadKey(params.ready)', ['unclear loadKey: only reads after an event']],
    ['a change', 'removeLater(params.ready); close()', ['does removeLater']],
    ['then in forEach', 'copyEach(params.urls); close()', []],
    ['a change in forEach', 'removeEach(params.ready, params.ids); close()', ['does removeEach']],
    ['a change of a client in forEach', 'removeWithClient(params.ids); close()', ['does removeWithClient']],
    ['a read in a list that the function waits for', 'loadEach(params.ready, params.ids); close()', ['unclear loadEach: only reads after an event']]
  ])('has a package in then of a chain that is given back only when the click waits or it changes something: %s', (_, code, parts) => {
    const files = {
      'lib/copy.ts': [
        "import toast from 'react-hot-toast'",
        "import axios from 'axios'",
        "import { MongoClient } from 'mongodb'",
        "const clientPromise = new MongoClient('').connect()",
        "export const copyLink = (url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied'))",
        "export const copySafely = (url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied')).catch((error) => toast.error(error.message))",
        "export function copyAndReturn(url) { return navigator.clipboard.writeText(url).then(() => toast.success('Copied')) }",
        "export const loadKey = (ready) => ready.then(() => axios.get('https://bikes.example.com/key'))",
        "export const removeLater = (ready) => ready.then(() => axios.delete('https://bikes.example.com/key'))",
        "export function copyEach(urls) { urls.forEach((url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied'))) }",
        'export function removeEach(ready, ids) { ids.forEach((id) => ready.then(() => axios.delete(`https://bikes.example.com/${id}`))) }',
        "export function removeWithClient(ids) { ids.forEach((id) => clientPromise.then((client) => client.db().collection('bikes').deleteOne({ _id: id }))) }",
        'export async function loadEach(ready, ids) { await Promise.all(ids.map((id) => ready.then(() => axios.get(`https://bikes.example.com/${id}`)))) }'
      ]
    }
    const body = [`return <button onClick={async () => { ${code} }}>Go</button>`]
    expect(read(body, files, ["import { copyAndReturn, copyEach, copyLink, copySafely, loadEach, loadKey, removeEach, removeLater, removeWithClient } from '@/lib/copy'"]).parts).toEqual(parts)
  })

  it.each([
    ['for of with await', 'removeInOrder', ['does removeInOrder']],
    ['catch on each request', 'removeSafely', ['does removeSafely']],
    ['a part of the list', 'removeFirst', ['does removeFirst']],
    ['a wait in a function that it calls', 'removeNested', ['does removeNested']],
    ['a list whose entries are known', 'loadCities', ['unclear loadCities: only reads after an event']],
    ['no wait', 'sortedDays', []],
    ['no wait, with a list whose entries are known', 'sortedCities', []],
    ['a part of the list in a constant', 'removeBatch', ['does removeBatch']],
    ['a list that it fills again', 'removeRefilled', ['does removeRefilled']],
    ['a package that it waits for', 'removeSettled', ['does removeSettled']],
    ['Promise.all around a function without a wait', 'removeCompact', ['does removeCompact']],
    ['a transaction of a database', 'removeTogether', ['does removeTogether']],
    ['a transaction of a database, with a list whose entries are known', 'removeCities', ['does removeCities']],
    ['a server action', 'submitDays', ['does saveDays']],
    ['a wait for an import', 'exportDays', []],
    ['a wait for a global', 'copyDays', []],
    ['a wait for another parameter', 'fillDays', []],
    ['a wait for another parameter in a function that it calls', 'fillNested', []],
    ['a wait for a file that gets the texts', 'writeDays', []],
    ['a callback next to the list', 'tellDays', []],
    ['a wait in a function that gets the list in an object', 'removeInObject', ['does removeInObject']],
    ['a wait for the rest of the arguments', 'removeRest', ['does removeRest']],
    ['functions that it runs', 'removeTasks', ['does removeTasks']],
    ['functions that it runs by their place', 'removeByPlace', ['does removeByPlace']],
    ['functions in objects that it runs', 'removeJobs', ['does removeJobs']]
  ])('depends on whether a function of the project waits for the list that it gets: %s', (_, name, parts) => {
    const files = {
      'lib/helpers.ts': [
        "import pSettle from 'p-settle'",
        "import { PrismaClient } from '@prisma/client'",
        'const prisma = new PrismaClient()',
        'export async function inOrder(requests) { for (const request of requests) await request }',
        'export const safely = (requests) => Promise.all(requests.map((request) => request.catch(report)))',
        'export const first = (requests) => Promise.all(requests.slice(0, 5))',
        'export const all = (requests) => Promise.all(requests)',
        'export const nested = (requests) => inOrder(requests)',
        'export const sortDays = (days) => days.toSorted()',
        'export async function batch(requests) { const some = requests.slice(0, 5); await Promise.all(some) }',
        'export async function refill(requests) { const some = []; for (const request of requests) some.push(request); await Promise.all(some) }',
        'export async function settle(requests) { await pSettle(requests) }',
        'export const compact = (list) => list.filter(Boolean)',
        'export const inTransaction = (queries) => prisma.$transaction(queries)',
        "export async function toCsv(days) { await import('papaparse'); return days.toSorted() }",
        "export async function copy(days) { await navigator.clipboard.writeText('Days'); return days.toSorted() }",
        "export async function fill(form, days) { form.setValue('days', days); await form.trigger('days') }",
        'export const fillLater = (form, days) => fill(form, days)',
        "export async function write(file, days) { await file.ready(); return days.join(', ') }",
        'export async function tell(days, onDone) { await onDone(); return days.toSorted() }',
        'const allOf = async ({ requests }) => { await Promise.all(requests) }',
        'export const inObject = (requests) => allOf({ requests })',
        'export const rest = (name, ...requests) => Promise.all(requests)',
        'export async function runInOrder(tasks) { for (const task of tasks) await task() }',
        'export async function runByPlace(tasks) { for (let index = 0; index < tasks.length; index++) await tasks[index]() }',
        'export async function runJobs(jobs) { for (const { run } of jobs) await run() }'
      ],
      'lib/days.ts': ["'use server'", "import { sql } from './db'", 'export async function saveDays(days) { await sql`insert into days (day) values ${sql(days)}` }'],
      'lib/wait.ts': [
        "import { PrismaClient } from '@prisma/client'",
        "import { saveDays } from './days'",
        "import { all, batch, compact, copy, first, inOrder, inTransaction, nested, refill, safely, settle, sortDays, toCsv } from './helpers'",
        "import { fill, fillLater, inObject, rest, runByPlace, runInOrder, runJobs, tell, write } from './helpers'",
        "import { formatDate, getRide, removeRide } from './rides'",
        "const CITIES = ['Bern', 'Basel']",
        'const prisma = new PrismaClient()',
        'const removal = (id) => () => removeRide(id)',
        'export async function fillDays(dates, form) { await fill(form, dates.map((date) => formatDate(date))) }',
        'export async function fillNested(dates, form) { await fillLater(form, dates.map((date) => formatDate(date))) }',
        'export async function writeDays(dates, file) { await write(file, dates.map((date) => formatDate(date))) }',
        'export async function tellDays(dates, onDone) { await tell(dates.map((date) => formatDate(date)), onDone) }',
        'export async function removeInObject(ids) { await inObject(ids.map((id) => removeRide(id))) }',
        "export async function removeRest(ids) { await rest('rides', ...ids.map((id) => removeRide(id))) }",
        'export async function removeTasks(ids) { await runInOrder(ids.map(removal)) }',
        'export async function removeByPlace(ids) { await runByPlace(ids.map(removal)) }',
        'export async function removeJobs(ids) { await runJobs(ids.map((id) => ({ run: () => removeRide(id) }))) }',
        'export async function removeBatch(ids) { await batch(ids.map((id) => removeRide(id))) }',
        'export async function removeRefilled(ids) { await refill(ids.map((id) => removeRide(id))) }',
        'export async function removeSettled(ids) { await settle(ids.map((id) => removeRide(id))) }',
        'export async function removeCompact(ids) { await Promise.all(compact(ids.map((id) => removeRide(id)))) }',
        'export async function removeTogether(ids) { await inTransaction(ids.map((id) => prisma.ride.delete({ where: { id } }))) }',
        'export async function removeCities() { await inTransaction(CITIES.map((id) => prisma.ride.delete({ where: { id } }))) }',
        'export async function submitDays(dates) { await saveDays(dates.map((date) => formatDate(date))) }',
        'export async function exportDays(dates) { await toCsv(dates.map((date) => formatDate(date))) }',
        'export async function copyDays(dates) { await copy(dates.map((date) => formatDate(date))) }',
        'export async function removeInOrder(ids) { await inOrder(ids.map((id) => removeRide(id))) }',
        'export async function removeSafely(ids) { await safely(ids.map((id) => removeRide(id))) }',
        'export async function removeFirst(ids) { await first(ids.map((id) => removeRide(id))) }',
        'export async function removeNested(ids) { await nested(ids.map((id) => removeRide(id))) }',
        'export async function loadCities() { return await all(CITIES.map((city) => getRide(city))) }',
        'export async function sortedDays(dates) { return sortDays(dates.map((date) => formatDate(date))) }',
        'export async function sortedCities() { return sortDays(CITIES.map((city) => formatDate(city))) }'
      ]
    }
    const body = [`return <button onClick={() => ${name}(params.all, params.other)}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, [`import { ${name} } from '@/lib/wait'`]).parts).toEqual(parts)
  })

  it.each([
    ['selectAll', []],
    ['clearMap', []],
    ['clearGroups', []],
    ['clearStored', []],
    ['selectIn', []],
    ['addBike', ['does addBike']],
    ['addGlobal', ['does addGlobal']],
    ['addCached', ['does addCached']],
    ['addByReact', ['does addByReact']],
    ['addWithoutCallback', ['does addWithoutCallback']]
  ])('has a change in a callback that is given back only when no parameter hands out what changes: %s', (name, parts) => {
    const files = {
      'lib/grid.ts': [
        "import { drizzle } from 'drizzle-orm/postgres-js'",
        "import { create } from 'zustand'",
        "import React, { cache } from 'react'",
        "const db = drizzle('')",
        "const getDb = cache(() => drizzle(''))",
        "const getOther = React.cache(() => drizzle(''))",
        'export const addCached = (bike) => getDb().transaction((tx) => tx.insert(bikes).values(bike))',
        'export const addByReact = (bike) => getOther().transaction((tx) => tx.insert(bikes).values(bike))',
        'export async function addWithoutCallback(bike) { await getDb().insert(bikes).values(bike) }',
        'const useMapStore = create(() => ({ map: null }))',
        'const store = globalThis',
        'const kept = store.db',
        'export const clearStored = () => useMapStore.getState().map.eachLayer((layer) => layer.remove())',
        'export function selectIn(grid) { const { api } = grid.current; return api.forEachNode((node) => node.setSelected(true)) }',
        'export const addGlobal = (bike) => kept.transaction((tx) => tx.insert(bikes).values(bike))',
        'export const selectAll = (api) => api.forEachNode((node) => node.setSelected(true))',
        'export const clearMap = (map) => map.eachLayer((layer) => layer.remove())',
        'export const clearGroups = (map) => map.eachGroup((group) => group.eachLayer((layer) => layer.remove()))',
        'export const addBike = (bike) => db.transaction((tx) => tx.transaction((inner) => inner.insert(bikes).values(bike)))'
      ]
    }
    const body = [`return <button onClick={() => ${name}(params.target)}>Go</button>`]
    expect(read(body, files, [`import { ${name} } from '@/lib/grid'`]).parts).toEqual(parts)
  })

  it.each([
    ['forEach', 'removeAll(params.ids)', ['does removeAll']],
    ['a short forEach', 'removeShort(params.ids)', ['does removeShort']],
    ['a for loop', 'removeLooped(params.ids)', ['does removeLooped']],
    ['a promise that another call gets', 'removeTold(params.ids); close()', ['does removeTold']],
    ['a function of the project that waits', 'removeByHelper(params.ids)', ['does removeByHelper']],
    ['a function of the project that waits, in forEach', 'removeEachByHelper(params.ids)', ['does removeEachByHelper']],
    ['a package that waits', 'removeSettled(params.ids)', ['does removeSettled']],
    ['a list that the click waits for', 'Promise.all(requestsOf(params.ids)).then(close)', ['does requestsOf']],
    ['a function of the project that gives back what a package does', 'removeSettledByHelper(params.ids)', ['does removeSettledByHelper']],
    ['an async function that gives back what a package does', 'removeSettledLater(params.ids)', ['does removeSettledLater']],
    ['a function of the project with then behind a package', 'removeSettledThen(params.ids)', ['does removeSettledThen']],
    ['a function of the project with catch behind a package', 'removeSettledCatch(params.ids)', ['does removeSettledCatch']],
    ['a callback that a package runs again', 'removeRetried(params.ids)', ['does removeRetried']],
    ['queries of a database', 'deleteAll(params.ids)', ['does deleteAll']],
    ['formatted texts that a function of the project gives to a callback', 'submitByHelper(params.dates, params.onSave)', []],
    ['formatted texts that a function of the project gives to a callback in an object', 'submitPropsByHelper(params.dates, params)', []],
    ['queries that a client gets', 'runQueries(params.ids, params.client)', ['does runQueries']],
    ['formatted texts that a function of the project gets', 'sortDays(params.dates)', []],
    ['formatted texts that a function of the project formats again', 'formatTwice(params.dates)', []],
    ['formatted texts that a callback gets', 'submitDays(params.dates, params.onSave)', []],
    ['formatted texts that a callback gets in a form', 'submitForm(params.dates, params.onSave)', []],
    ['formatted texts that a callback in an object gets', 'submitProps(params.dates, params)', []],
    ['formatted texts', 'keepDays(params.dates)', []]
  ])('has a change whose requests a function collects one by one: %s', (_, code, parts) => {
    const files = {
      'lib/single.ts': [
        "import toast from 'react-hot-toast'",
        "import pSettle from 'p-settle'",
        "import { format } from 'date-fns'",
        "import { formatDate, removeRide } from './rides'",
        "import retry from 'p-retry'",
        "import { Pool } from 'pg'",
        'const pool = new Pool()',
        'const settleThen = (requests) => pSettle(requests).then((results) => results.filter((result) => result.isRejected))',
        'const settleCatch = (requests) => pSettle(requests).catch(report)',
        'async function submit(days, onSave) { await onSave(days) }',
        'async function submitTo(days, props) { await props.onSave(days) }',
        'export async function removeSettledThen(ids) { await settleThen(ids.map((id) => removeRide(id))) }',
        'export async function removeSettledCatch(ids) { const requests = []; for (const id of ids) requests.push(removeRide(id)); await settleCatch(requests) }',
        'export async function removeRetried(ids) { const requests = []; for (const id of ids) requests.push(retry(() => removeRide(id))); await pSettle(requests) }',
        "export async function deleteAll(ids) { const queries = []; for (const id of ids) queries.push(pool.query('delete from rides where id = $1', [id])); await all(queries) }",
        'export async function submitByHelper(dates, onSave) { const days = []; for (const date of dates) days.push(formatDate(date)); await submit(days, onSave) }',
        'export async function submitPropsByHelper(dates, props) { const days = []; for (const date of dates) days.push(formatDate(date)); await submitTo(days, props) }',
        'const all = (requests) => Promise.all(requests)',
        'const sorted = (days) => days.toSorted()',
        'const settle = (requests) => pSettle(requests, { concurrency: 3 })',
        'const settleLater = async (requests) => pSettle(requests)',
        "const again = (days) => days.map((day) => format(day, 'P'))",
        'export async function removeSettledByHelper(ids) { const requests = []; for (const id of ids) requests.push(removeRide(id)); await settle(requests) }',
        'export async function removeSettledLater(ids) { const requests = []; for (const id of ids) requests.push(removeRide(id)); await settleLater(requests) }',
        'export async function runQueries(ids, client) { const queries = []; for (const id of ids) queries.push(removeRide(id)); await client.run(queries) }',
        'export async function formatTwice(dates) { const days = []; for (const date of dates) days.push(formatDate(date)); await again(days) }',
        'export async function submitDays(dates, onSave) { const days = []; for (const date of dates) days.push(formatDate(date)); await onSave(days) }',
        "export async function submitForm(dates, onSave) { const data = new FormData(); for (const date of dates) data.set('day', formatDate(date)); await onSave(data) }",
        'export async function submitProps(dates, props) { const days = []; for (const date of dates) days.push(formatDate(date)); await props.onSave(days) }',
        'export async function removeByHelper(ids) { const requests = []; for (const id of ids) requests.push(removeRide(id)); await all(requests) }',
        'export async function removeEachByHelper(ids) { const requests = []; ids.forEach((id) => { requests.push(removeRide(id)) }); await all(requests) }',
        'export async function removeSettled(ids) { const requests = []; for (const id of ids) requests.push(removeRide(id)); await pSettle(requests) }',
        'export function requestsOf(ids) { const requests = []; ids.forEach((id) => { requests.push(removeRide(id)) }); return requests }',
        'export async function sortDays(dates) { const days = []; for (const date of dates) days.push(formatDate(date)); await sorted(days) }',
        'export async function removeAll(ids) { const requests = []; ids.forEach((id) => { requests.push(removeRide(id)) }); await Promise.all(requests) }',
        'export async function removeShort(ids) { const requests = []; ids.forEach((id) => requests.push(removeRide(id))); await Promise.all(requests) }',
        'export async function removeLooped(ids) { const requests = []; for (const id of ids) { requests.push(removeRide(id)) } await Promise.all(requests) }',
        "export function removeTold(ids) { const requests = []; requests.push(...ids.map((id) => removeRide(id))); toast.promise(Promise.all(requests), { loading: 'Removing' }) }",
        'export async function keepDays(dates) { const days = []; dates.forEach((date) => { days.push(formatDate(date)) }); await save(days.length) }'
      ]
    }
    const names = [
      'formatTwice, keepDays, removeAll, removeByHelper, removeEachByHelper, removeLooped, removeSettled, removeSettledByHelper',
      'removeSettledLater, removeShort, removeTold, requestsOf, runQueries, sortDays, submitDays, submitForm, submitProps',
      'deleteAll, removeRetried, removeSettledCatch, removeSettledThen, submitByHelper, submitPropsByHelper'
    ].join(', ')
    const body = [`return <button onClick={() => { ${code} }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, [`import { ${names} } from '@/lib/single'`]).parts).toEqual(parts)
  })

  it('reads with a function that collects its requests one by one', () => {
    const files = {
      'lib/single.ts': [
        "import { getRide } from './rides'",
        'export function loadAll(ids) { const requests = []; ids.forEach((id) => { requests.push(getRide(id)) }); return Promise.all(requests) }'
      ]
    }
    const body = ['const rides = await loadAll(params.ids)', 'return <p>{rides.length}</p>']
    expect(read(body, { ...RIDES, ...files }, ["import { loadAll } from '@/lib/single'"]).parts).toEqual(['reads loadAll'])
  })

  it('reads with a request that a page collects for a function of the project', () => {
    const top = [...RIDES_TOP, 'const all = (requests) => Promise.all(requests)']
    const body = ['const requests = []', 'for (const id of params.ids) requests.push(getRide(id))', 'const rides = await all(requests)', 'return <p>{rides.length}</p>']
    expect(read(body, RIDES, top).parts).toEqual(['reads getRide'])
  })

  it('reads no formatter of texts that a page collects for a query', () => {
    const top = [...RIDES_TOP, "import { createClient } from '@supabase/supabase-js'", "const supabase = createClient('', '')"]
    const body = [
      'const days = []',
      'for (const date of params.dates) days.push(formatDate(date))',
      "const { data } = await supabase.from('rides').select().in('day', days)",
      'return <p>{data.length}</p>'
    ]
    expect(read(body, RIDES, top).parts).toEqual([])
  })

  it('reads no formatter of texts that a page collects to save them', () => {
    const top = [...RIDES_TOP, "import { createClient } from '@supabase/supabase-js'", "const supabase = createClient('', '')"]
    const body = [
      'const days = []',
      'for (const date of params.dates) days.push(formatDate(date))',
      "await supabase.from('days').insert(days)",
      'return <p>Saved</p>'
    ]
    expect(read(body, RIDES, top).parts).toEqual([])
  })

  it('has a part for a list of functions that a component hands to an element', () => {
    const [files, top] = component('Ride', [
      ...RIDES_TOP,
      "import { Menu } from 'menu'",
      'export function Ride({ id }) {',
      '  const actions = []',
      '  actions.push(() => removeRide(id))',
      '  return <Menu actions={actions} />',
      '}'
    ])
    // The component fills the list while it is made, so the change counts as read then.
    expect(read(['return <Ride id={params.id} />'], { ...RIDES, ...files }, top).parts).toEqual(['reads removeRide', 'shows Ride'])
  })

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

  it.each([
    ['columns', 'columnsOf(params.ids)', []],
    ['a menu', 'menuOf(params.ids)', []],
    ['a menu that a callback gets', 'showMenu(params.ids, params.onChange)', []],
    ['functions that a package runs', 'removeAll(params.ids)', ['does removeAll']],
    ['functions that a package runs, without waiting', 'removeSoon(params.ids)', ['does removeSoon']],
    ['functions that a helper runs', 'removeByHelper(params.ids)', ['does removeByHelper']],
    ['functions that a loop runs', 'removeLooped(params.ids)', ['does removeLooped']],
    ['functions that map runs', 'removeMapped(params.ids)', ['does removeMapped']],
    ['functions that limit gets', 'removeLimited(params.ids)', ['does removeLimited']],
    ['functions that limit gets, written in push', 'removeWritten(params.ids)', ['does removeWritten']],
    ['functions that a helper gets one by one', 'removeJobs(params.ids)', ['does removeJobs']],
    ['functions that a helper gets by its name', 'removeEach(params.ids)', ['does removeEach']],
    ['functions that shift gives', 'removeShifted(params.ids)', ['does removeShifted']],
    ['functions that shift gives, with a name', 'removeNext(params.ids)', ['does removeNext']],
    ['functions that a package gets in an object', 'removeInObject(params.ids)', ['does removeInObject']],
    ['functions that a helper gets in an object', 'removeByOptions(params.ids)', ['does removeByOptions']],
    ['functions that a loop in a callback runs', 'removeInTransition(params.ids)', ['does removeInTransition']],
    ['functions that a package in a callback runs', 'removeAllInTransition(params.ids)', ['does removeAllInTransition']],
    ['functions that a helper runs without waiting', 'removeUnwaited(params.ids)', ['does removeUnwaited']],
    ['functions in a map that a loop runs', 'removeFromMap(params.ids)', ['does removeFromMap']],
    ['functions in a list of the file', 'removeWaiting(params.ids)', ['does removeWaiting']],
    ['functions that a queue runs', 'removeQueued(params.ids)', ['does removeQueued']],
    ['functions that a queue runs, with await', 'removeQueuedLater(params.ids)', ['does removeQueuedLater']],
    ['functions that only a function runs that is given back', 'undoOf(params.ids)', []],
    ['functions that go into another list', 'copyTasks(params.ids)', []],
    ['columns that a helper only reads', 'columnNamesOf(params.ids)', []],
    ['columns in a constant', 'namedColumnsOf(params.ids)', []],
    ['columns in a constant from a call', 'madeColumnsOf(params.ids)', []],
    ['arrow functions in a list that is given back', 'actionsOf(params.ids)', []],
    ['functions that run by their place', 'removeFirst(params.ids)', ['does removeFirst']]
  ])('has functions that push puts into a list only when something runs them: %s', (_, code, parts) => {
    const files = {
      'lib/pushed.ts': [
        "import pAll from 'p-all'",
        "import { formatDate, removeRide } from './rides'",
        'const removal = (id) => () => removeRide(id)',
        'const dateColumn = (id) => ({ id, cell: ({ row }) => formatDate(row[id]) })',
        'const inOrder = async (tasks) => { for (const task of tasks) await task() }',
        "import PQueue from 'p-queue'",
        "import pLimit from 'p-limit'",
        "import { startTransition } from 'react'",
        "import { run } from 'run-all'",
        'const queue = new PQueue({ concurrency: 3 })',
        'const limit = pLimit(3)',
        'const waiting = []',
        'const flush = async () => { for (const task of waiting) await task() }',
        'const jobOf = (id) => ({ run: () => removeRide(id) })',
        'const runJob = (job) => job.run()',
        'const runTask = (task) => { task() }',
        'const runAll = (tasks) => tasks.forEach((task) => task())',
        'const runOptions = async (options) => { options.tasks.forEach((task) => task()) }',
        'const nameOfColumn = (column) => `Column ${column.id}`',
        'export async function removeLimited(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); await Promise.all(tasks.map((task) => limit(task))) }',
        'export async function removeWritten(ids) { const tasks = []; for (const id of ids) tasks.push(() => removeRide(id)); await Promise.all(tasks.map((task) => limit(task))) }',
        'export async function removeJobs(ids) { const jobs = []; for (const id of ids) jobs.push(jobOf(id)); for (const job of jobs) await runJob(job) }',
        'export function removeEach(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); tasks.forEach(runTask) }',
        'export async function removeShifted(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); while (tasks.length > 0) await tasks.shift()() }',
        'export async function removeNext(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); while (tasks.length > 0) { const task = tasks.shift(); await task() } }',
        'export async function removeInObject(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); await run({ tasks }) }',
        'export async function removeByOptions(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); await runOptions({ tasks }) }',
        'export function removeInTransition(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); startTransition(async () => { for (const task of tasks) await task() }) }',
        'export function removeAllInTransition(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); startTransition(() => { pAll(tasks) }) }',
        'export function removeUnwaited(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); runAll(tasks) }',
        'export async function removeFromMap(ids) { const tasks = new Map(); for (const id of ids) tasks.set(id, () => removeRide(id)); for (const task of tasks.values()) await task() }',
        'export async function removeWaiting(ids) { for (const id of ids) waiting.push(removal(id)); await flush() }',
        'export async function removeQueued(ids) { for (const id of ids) queue.add(removal(id)); await queue.onIdle() }',
        'export async function removeQueuedLater(ids) { for (const id of ids) await queue.add(removal(id)) }',
        'export function undoOf(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); return () => tasks.forEach((task) => task()) }',
        'export function copyTasks(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); const copies = []; for (const task of tasks) copies.push(task); return copies }',
        'export function columnNamesOf(ids) { const columns = []; for (const id of ids) columns.push(dateColumn(id)); const names = []; for (const column of columns) names.push(nameOfColumn(column)); return names }',
        'export function namedColumnsOf(ids) { const columns = []; for (const id of ids) { const column = { id, cell: ({ row }) => formatDate(row[id]) }; columns.push(column) } return columns }',
        'export function madeColumnsOf(ids) { const columns = []; for (const id of ids) { const column = dateColumn(id); columns.push(column) } return columns }',
        'export function actionsOf(ids) { const actions = []; for (const id of ids) actions.push(() => removeRide(id)); return actions }',
        'export function columnsOf(fields) { const columns = []; for (const field of fields) columns.push(dateColumn(field)); return columns }',
        'export function menuOf(rides) { const items = []; items.push(...rides.map((ride) => ({ onSelect: () => removeRide(ride.id) }))); return items }',
        'export function showMenu(rides, onChange) { const items = []; items.push(...rides.map((ride) => ({ onSelect: () => removeRide(ride.id) }))); onChange(items) }',
        'export async function removeAll(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); await pAll(tasks) }',
        'export function removeSoon(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); pAll(tasks) }',
        'export async function removeByHelper(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); await inOrder(tasks) }',
        'export async function removeLooped(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); for (const task of tasks) await task() }',
        'export async function removeMapped(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); await Promise.all(tasks.map((task) => task())) }',
        'export async function removeFirst(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); await tasks[0]() }'
      ]
    }
    const names = [
      'columnsOf, menuOf, removeAll, removeByHelper, removeFirst, removeLooped, removeMapped, removeSoon, showMenu',
      'removeAllInTransition, removeByOptions, removeEach, removeFromMap, removeInObject, removeInTransition, removeJobs',
      'removeLimited, removeNext, removeQueued, removeQueuedLater, removeShifted, removeUnwaited, removeWaiting, removeWritten',
      'actionsOf, columnNamesOf, copyTasks, madeColumnsOf, namedColumnsOf, undoOf'
    ].join(', ')
    const body = [`return <button onClick={() => { ${code}; close() }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, [`import { ${names} } from '@/lib/pushed'`]).parts).toEqual(parts)
  })

  it.each([
    ['in batches that splice takes out', 'while (tasks.length > 0) await Promise.all(tasks.splice(0, 5).map((task) => task()))'],
    ['in batches with a name', 'while (tasks.length > 0) { const batch = tasks.splice(0, 5); await Promise.all(batch.map((task) => task())) }'],
    ['from a copy', 'await Promise.all([...tasks].map((task) => task()))'],
    ['from a copy of its values', 'await Promise.all([...tasks.values()].map((task) => task()))'],
    ['from a copy that Array.from makes', 'for (const task of Array.from(tasks)) await task()'],
    ['from a copy with a name', 'const queue = [...tasks]; while (queue.length > 0) await queue.shift()()'],
    ['by a name that gets each of them', 'let task; while ((task = tasks.shift())) await task()'],
    ['in batches of a package', 'for (const batch of chunk(tasks, 5)) await Promise.all(batch.map((task) => task()))'],
    ['in batches of a package, in a loop', 'for (const batch of chunk(tasks, 5)) for (const task of batch) await task()'],
    ['in batches of a package, with a name', 'const batches = chunk(tasks, 5); for (const batch of batches) await Promise.all(batch.map((task) => task()))'],
    ['in batches of the project', 'for (const batch of chunkOf(tasks, 5)) await Promise.all(batch.map((task) => task()))'],
    ['in batches of the project, with a name', 'const batches = chunkOf(tasks, 5); for (const batch of batches) await Promise.all(batch.map((task) => task()))'],
    ['for a package that waits for them', 'await pSettle(tasks.map((task) => task()))'],
    ['for a function of the project that waits for them', 'await all(tasks.map((task) => task()))']
  ])('has arrow functions in push that code runs %s', (_, code) => {
    const lines = ['const tasks = []', 'for (const id of ids) tasks.push(() => removeRide(id))', code]
    const files = {
      'lib/chunk.ts': [
        'export function chunkOf(list, size) {',
        '  const chunks = []',
        '  for (let start = 0; start < list.length; start += size) chunks.push(list.slice(start, start + size))',
        '  return chunks',
        '}'
      ],
      'lib/batches.ts': [
        "import { chunk } from 'lodash'",
        "import pSettle from 'p-settle'",
        "import { chunkOf } from './chunk'",
        "import { removeRide } from './rides'",
        'const all = (requests) => Promise.all(requests)',
        'export async function removeAll(ids) {',
        ...lines,
        '}'
      ]
    }
    const page = ['return <button onClick={() => removeAll(params.ids)}>Go</button>']
    expect(read(page, { ...RIDES, ...files }, ["import { removeAll } from '@/lib/batches'"]).parts).toEqual(['does removeAll'])
    const [inComponent, top] = component('Rides', [
      ...RIDES_TOP,
      "import { chunk } from 'lodash'",
      "import pSettle from 'p-settle'",
      "import { chunkOf } from '@/lib/chunk'",
      'const all = (requests) => Promise.all(requests)',
      'export function Rides({ ids }) {',
      `  async function removeAll() { ${lines.join('; ')} }`,
      '  return <button onClick={removeAll}>Remove</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files, ...inComponent }, top).parts).toEqual(['shows Rides', 'does removeRide'])
  })

  it.each([
    ['a queue that a function makes', 'for (const id of ids) getQueue().add(() => removeRide(id)); await getQueue().onIdle()', ['does run']],
    ['a queue that a function makes, with await', 'for (const id of ids) await getQueue().add(() => removeRide(id))', ['does run']],
    ['a queue of a class of the project', 'for (const id of ids) own.add(() => removeRide(id))', ['does run']],
    ['a set that is given back', 'const tasks = new Set(); for (const id of ids) tasks.add(() => removeRide(id)); return tasks', []]
  ])('has functions that add gets when it is no set: %s', (_, code, parts) => {
    const files = {
      'lib/queue.ts': [
        "import PQueue from 'p-queue'",
        "import { removeRide } from './rides'",
        'class TaskQueue { add(task) { return task() } }',
        'const own = new TaskQueue()',
        'let queue',
        'function getQueue() { queue ??= new PQueue({ concurrency: 3 }); return queue }',
        `export async function run(ids) { ${code} }`
      ]
    }
    const body = ['return <button onClick={() => run(params.ids)}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { run } from '@/lib/queue'"]).parts).toEqual(parts)
  })

  it.each([
    ['arrow functions', 'flush: async () => { for (const task of tasks) await task() }'],
    ['methods', 'async flush() { for (const task of tasks) await task() }']
  ])('has functions in a list of the file that an object of the file runs: %s', (_, flush) => {
    const files = {
      'lib/removals.ts': [
        "import { removeRide } from './rides'",
        'const tasks = []',
        `export const removals = { add: (id) => { tasks.push(() => removeRide(id)) }, ${flush} }`
      ]
    }
    const body = ['return <button onClick={() => { removals.add(params.id); removals.flush() }}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { removals } from '@/lib/removals'"]).parts).toEqual(['does add'])
  })

  it.each([
    ['merge', 'return columns.map((column) => merge({}, column))'],
    ['omit', "return columns.map((column) => omit(column, 'hidden'))"],
    ['filter', 'return columns.filter((column) => isPlainObject(column))'],
    ['a function by its name', 'return columns.map(cloneDeep)'],
    ['a copy of the list', 'const all = [...columns]; const merged = merge(all, {}); return merged']
  ])('has no part for columns that a package only copies: %s', (_, code) => {
    const files = {
      'lib/columns.ts': [
        "import { cloneDeep, isPlainObject, merge, omit } from 'lodash'",
        "import { formatDate } from './rides'",
        'const dateColumn = (id) => ({ id, cell: ({ row }) => formatDate(row[id]) })',
        `export function columnsOf(fields) { const columns = []; for (const field of fields) columns.push(dateColumn(field)); ${code} }`,
        `export function spreadColumnsOf(fields) { const columns = []; columns.push(...fields.map((field) => ({ cell: (row) => formatDate(row[field]) }))); ${code} }`
      ]
    }
    for (const name of ['columnsOf', 'spreadColumnsOf']) {
      const body = [`const columns = ${name}(params.fields)`, 'return <p>{columns.length}</p>']
      expect(read(body, { ...RIDES, ...files }, [`import { ${name} } from '@/lib/columns'`]).parts).toEqual([])
    }
  })

  it.each([
    ['a package runs them', 'await pAll(tasksFor(ids))', ['does run']],
    ['a package runs them, without waiting', 'pAll(tasksFor(ids))', ['does run']],
    ['a package runs them and the code gives that back', 'return pAll(tasksFor(ids))', ['does run']],
    ['a package runs them by their name', 'const tasks = tasksFor(ids); await pAll(tasks)', ['does run']],
    ['a loop runs them', 'for (const task of tasksFor(ids)) await task()', ['does run']],
    ['a loop runs them by their name', 'const tasks = tasksFor(ids); for (const task of tasks) await task()', ['does run']],
    ['map runs them', 'await Promise.all(tasksFor(ids).map((task) => task()))', ['does run']],
    ['they come from calls', 'await pAll(madeFor(ids))', ['does run']],
    ['they come from a list', 'await pAll(spreadFor(ids))', ['does run']],
    ['they have a name', 'await pAll(namedFor())', ['does run']],
    ['forEach collects them', 'await pAll(eachFor(ids))', ['does run']],
    ['forEach collects them for a loop', 'for (const task of eachFor(ids)) await task()', ['does run']],
    ['forEach collects them and nothing runs them', 'return eachFor(ids)', []],
    ['the helper is async', 'await pAll(await laterFor(ids))', ['does run']],
    ['nothing runs them', 'return tasksFor(ids)', []],
    ['nothing runs them and they come from calls', 'return madeFor(ids)', []],
    ['the code only counts them', 'console.log(madeFor(ids).length)', []],
    ['a package only copies columns', 'const all = columnsOf(ids).map((column) => merge({}, column)); console.log(all.length)', []],
    ['the list has texts', 'for (const day of daysOf(ids)) console.log(day.toUpperCase())', []]
  ])('has functions that a helper collects and gives back only when something runs them: %s', (_, code, parts) => {
    const files = {
      'lib/given.ts': [
        "import pAll from 'p-all'",
        "import { merge } from 'lodash'",
        "import { formatDate, removeRide } from './rides'",
        'const removal = (id) => () => removeRide(id)',
        'const removeFirst = async () => { await removeRide(1) }',
        'function namedFor() { const tasks = []; tasks.push(removeFirst); return tasks }',
        'function tasksFor(ids) { const tasks = []; for (const id of ids) tasks.push(() => removeRide(id)); return tasks }',
        'function madeFor(ids) { const tasks = []; for (const id of ids) tasks.push(removal(id)); return tasks }',
        'function spreadFor(ids) { const tasks = []; tasks.push(...ids.map((id) => () => removeRide(id))); return tasks }',
        'function eachFor(ids) { const tasks = []; ids.forEach((id) => { tasks.push(() => removeRide(id)) }); return tasks }',
        'async function laterFor(ids) { const tasks = []; for (const id of ids) tasks.push(() => removeRide(id)); return tasks }',
        'function columnsOf(ids) { const columns = []; for (const id of ids) columns.push({ id, cell: (row) => formatDate(row[id]) }); return columns }',
        'function daysOf(dates) { const days = []; for (const date of dates) days.push(formatDate(date)); return days }',
        `export ${code.includes('await') ? 'async ' : ''}function run(ids) { ${code} }`
      ]
    }
    const body = ['return <button onClick={() => run(params.ids)}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { run } from '@/lib/given'"]).parts).toEqual(parts)
  })

  it('has no part for a function that only gives back a list with a named function', () => {
    const files = {
      'lib/named.ts': [
        "import { removeRide } from './rides'",
        'const removeFirst = async () => { await removeRide(1) }',
        'export function tasksOf() { const tasks = []; tasks.push(removeFirst); return tasks }'
      ]
    }
    const body = ['return <button onClick={() => tasksOf()}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { tasksOf } from '@/lib/named'"]).parts).toEqual([])
  })

  it.each([
    ['gives to buttons', '{actionsOf(params.ids).map((action) => <button onClick={() => action()}>Go</button>)}', []],
    ['runs after a click', '<button onClick={async () => { for (const action of actionsOf(params.ids)) await action() }}>Go</button>', ['does actionsOf']]
  ])('has a part for actions of a helper only when something runs them: what a page %s', (_, shown, parts) => {
    const files = {
      'lib/actions-of.ts': [
        "import { removeRide } from './rides'",
        'export function actionsOf(ids) { const actions = []; for (const id of ids) actions.push(() => removeRide(id)); return actions }'
      ]
    }
    expect(read([`return <p>${shown}</p>`], { ...RIDES, ...files }, ["import { actionsOf } from '@/lib/actions-of'"]).parts).toEqual(parts)
  })

  it.each([
    ['filters', 'const filters = filtersOf(params)', '{params.rides.filter((ride) => filters.every((matches) => matches(ride))).length}', []],
    ['filters that filter gets by their name', 'let shown = params.rides; for (const matches of filtersOf(params)) shown = shown.filter(matches)', '{shown.length}', []],
    ['filters that reduce applies', 'const shown = filtersOf(params).reduce((rides, matches) => rides.filter(matches), params.rides)', '{shown.length}', []],
    ['cells of columns', 'const columns = columnsOf(params.fields)', '{columns.map((column) => column.cell(params.ride))}', []],
    ['cells that push gets', 'const cells = []; for (const column of columnsOf(params.fields)) cells.push(column.cell(params.ride))', "{cells.join(', ')}", []],
    ['cells in rows', 'const columns = columnsOf(params.fields); const rows = params.rides.map((ride) => columns.map((column) => column.cell(ride)))', '{rows.length}', []],
    ['cells that a function gives back', 'const cells = cellsOf(params.ride, params.fields)', '{cells.length}', []],
    ['cells that a function collects and gives back', '', '{pushedCellsOf(params.ride, params.fields)}', []],
    ['cells in pairs', 'const columns = columnsOf(params.fields); const cells = Object.fromEntries(columns.map((column) => [column.id, column.cell(params.ride)]))', '{cells.day}', []],
    ['cells in pairs of flatMap', 'const cells = columnsOf(params.fields).flatMap((column) => [column.id, column.cell(params.ride)])', '{cells.length}', []],
    ['cells of a named function', 'const columns = columnsOf(params.fields); const cellsFor = (ride) => columns.map((column) => column.cell(ride))', '{params.rides.map((ride) => <b>{cellsFor(ride)}</b>)}', []],
    ['cells of a declared function', 'const columns = columnsOf(params.fields); function cellsFor(ride) { return columns.map((column) => column.cell(ride)) }', '{params.rides.map(cellsFor).length}', []],
    ['cells of a function that calls itself', 'const columns = columnsOf(params.fields); const cellsFor = (ride) => ride.next ? cellsFor(ride.next) : columns.map((column) => column.cell(ride))', '{cellsFor(params.ride)}', []],
    ['cells in useMemo', 'const columns = columnsOf(params.fields); const cells = useMemo(() => columns.map((column) => column.cell(params.ride)), [params.ride])', '{cells}', []],
    ['requests of a named function', 'const loaders = loadersFor(params.ids); const start = () => loaders.map((load) => load()); const rides = await Promise.all(start())', '{rides.length}', ['reads loadersFor']],
    ['requests of a named function that map gets', 'const loaders = loadersFor(params.ids); const start = (place) => loaders[place](); const rides = await Promise.all(params.places.map(start))', '{rides.length}', ['reads loadersFor']],
    ['requests in useMemo', 'const loaders = loadersFor(params.ids); const requests = useMemo(() => loaders.map((load) => load()), [loaders]); const rides = await Promise.all(requests)', '{rides.length}', ['reads loadersFor']],
    ['cells of a function in useCallback', 'const columns = columnsOf(params.fields); const cellsFor = useCallback((ride) => columns.map((column) => column.cell(ride)), [columns])', '{params.rides.map((ride) => <b>{cellsFor(ride)}</b>)}', []],
    ['cells of a named function in useMemo', 'const columns = columnsOf(params.fields); const cellsFor = (ride) => columns.map((column) => column.cell(ride)); const rows = useMemo(() => params.rides.map(cellsFor), [params.rides, cellsFor])', '{rows.length}', []],
    ['cells of a function in useCallback in useMemo', 'const columns = columnsOf(params.fields); const cellsFor = useCallback((ride) => columns.map((column) => column.cell(ride)), [columns]); const rows = useMemo(() => params.rides.map(cellsFor), [params.rides, cellsFor])', '{rows.length}', []],
    ['requests of a function in useCallback', 'const loaders = loadersFor(params.ids); const start = useCallback(() => loaders.map((load) => load()), [loaders]); const rides = await Promise.all(start())', '{rides.length}', ['reads loadersFor']],
    ['requests of a named function for a cache',"const loaders = loadersFor(params.ids); const load = () => pSettle(loaders.map((start) => start())); const rides = await unstable_cache(load, ['rides'])()", '{rides.length}', ['reads loadersFor']],
    ['requests of a named function for a hook', "const loaders = loadersFor(params.ids); const load = () => pSettle(loaders.map((start) => start())); const { data } = useSWR('rides', load)", '{data.length}', ['reads loadersFor']],
    ['cells that a package gets first','','{compactCellsOf(params.ride, params.fields)}', []],
    ['cells that a function collects for a package', '', '{pushedCompactCellsOf(params.ride, params.fields)}', []],
    ['cells in rows that a package gets first', 'const columns = columnsOf(params.fields); const rows = params.rides.map((ride) => compact(columns.map((column) => column.cell(ride))))', '{rows.length}', []],
    ['cells in rows that a function collects from a package', '', '{rowsOf(params.rides, params.fields).length}', []],
    ['requests in groups that a function collects from a package', 'const rides = await Promise.all(startGroups(params.groups))', '{rides.length}', ['reads startGroups']],
    ['requests that a package gets first','const rides = await settleAll(params.ids)', '{rides.length}', ['reads settleAll']],
    ['requests in groups that a package gets first', 'const rides = await Promise.all(params.groups.map((ids) => pSettle(loadersFor(ids).map((load) => load()))))', '{rides.length}', ['reads loadersFor']],
    ['requests that a function collects and gives back','const rides = await Promise.all(pushedLoadsOf(params.ids))', '{rides.length}', ['reads pushedLoadsOf']],
    ['requests in pairs of flatMap', 'const rides = await Promise.all(loadersFor(params.ids).flatMap((load) => [load()]))', '{rides.length}', ['reads loadersFor']],
    ['requests in lists that flat opens', 'const rides = await Promise.all(loadersFor(params.ids).map((load) => [load()]).flat())', '{rides.length}', ['reads loadersFor']],
    ['requests that a function gives back','const rides = await Promise.all(startAll(params.ids))', '{rides.length}', ['reads startAll']],
    ['requests in a list of lists', 'const rides = await Promise.all(params.groups.flatMap((ids) => loadersFor(ids).map((load) => load())))', '{rides.length}', ['reads loadersFor']],
    ['requests that Promise.all waits for', 'const rides = await Promise.all(loadersFor(params.ids).map((load) => load()))', '{rides.length}', ['reads loadersFor']],
    ['requests that a package waits for', 'const rides = await pSettle(loadersFor(params.ids).map((load) => load()))', '{rides.length}', ['reads loadersFor']],
    ['requests with a name', 'const rides = []; for (const load of loadersFor(params.ids)) { const ride = await load(); rides.push(ride) }', '{rides.length}', ['reads loadersFor']],
    ['requests next to an attribute', 'const rides = []; for (const load of loadersFor(params.ids)) rides.push(await load())', '<b className="rides">{rides.length}</b>', ['reads loadersFor']],
    ['buttons with a named handler', '', '{actionsOf(params.ids).map((action) => { const run = () => action(); return <button onClick={run}>Go</button> })}', []],
    ['buttons with a handler that calls a named function', '', '{actionsOf(params.ids).map((action) => { const run = () => action(); return <button onClick={() => run()}>Go</button> })}', []],
    ['requests of a named function that a handler calls too', '', '{loadersFor(params.ids).map(async (load) => { const run = () => load(); return <b title={await run()} onClick={() => run()} /> })}', ['reads loadersFor']],
    ['buttons with a declared handler','', '{actionsOf(params.ids).map((action) => { function run() { action() } return <button onClick={run}>Go</button> })}', []],
    ['buttons with a handler that a call makes', '', '{actionsOf(params.ids).map((action) => <button onClick={debounce(action, 300)}>Go</button>)}', []],
    ['requests in batches for a function of the project', 'const rides = []; for (const batch of chunk(loadersFor(params.ids), 5)) rides.push(...(await settle(batch)))', '{rides.length}', ['reads loadersFor', 'reads settle']],
    ['requests in batches that a function of the project collects', 'const rides = []; for (const batch of chunk(loadersFor(params.ids), 5)) rides.push(...(await Promise.all(startBatch(batch))))', '{rides.length}', ['reads loadersFor']],
    ['cells of a group that a function gives back', 'const rows = []; for (const group of chunk(columnsOf(params.fields), 2)) rows.push(cellsIn(group, params.ride))', '{rows.length}', []],
    ['a cell that a function gives back after find', '', "{cellOf(params.ride, params.fields, 'day')}", []],
    ['a request that a function gives back after find', 'const ride = await firstRide(params.ids)', '{ride.name}', ['reads firstRide']],
    ['a request that a function runs for one entry', 'const rides = []; for (const load of loadersFor(params.ids)) rides.push(await startOne(load))', '{rides.length}', ['reads loadersFor']],
    ['cells of a function by its name','const cells = columnsOf(params.fields).map(firstCell)', '{cells.length}', []],
    ['requests of a function by its name', 'const rides = await Promise.all(loadersFor(params.ids).map(startOne))', '{rides.length}', ['reads loadersFor']],
    ['requests in an attribute', '', '{await Promise.all(loadersFor(params.ids).map(async (load) => <b title={await load()} />))}', ['reads loadersFor']],
    ['requests of a named function in an attribute', '', '{loadersFor(params.ids).map(async (load) => { const run = () => load(); return <b title={await run()} /> })}', ['reads loadersFor']],
    ['buttons of another function', 'const renderAction = (action) => <button onClick={() => action()}>Go</button>', '{actionsOf(params.ids).map(renderAction)}', []]
  ])('has a part for functions that a helper collects only when a page waits for them: %s', (_, code, shown, parts) => {
    const files = {
      'lib/collected.ts': [
        "import { isSameDay } from 'date-fns'",
        "import { compact } from 'lodash'",
        "import pSettle from 'p-settle'",
        "import { formatDate, getRide, removeRide } from './rides'",
        'export function filtersOf({ day }) { const filters = []; if (day) filters.push((ride) => isSameDay(ride.date, day)); return filters }',
        'export function columnsOf(fields) { const columns = []; for (const field of fields) columns.push({ id: field, cell: (row) => formatDate(row[field]) }); return columns }',
        'export const cellsOf = (ride, fields) => columnsOf(fields).map((column) => column.cell(ride))',
        'export function loadersFor(ids) { const loaders = []; for (const id of ids) loaders.push(() => getRide(id)); return loaders }',
        'export const startAll = (ids) => loadersFor(ids).map((load) => load())',
        'export function pushedCellsOf(ride, fields) { const cells = []; for (const column of columnsOf(fields)) cells.push(column.cell(ride)); return cells }',
        'export const compactCellsOf = (ride, fields) => compact(columnsOf(fields).map((column) => column.cell(ride)))',
        'export function pushedCompactCellsOf(ride, fields) { const cells = []; for (const column of columnsOf(fields)) cells.push(column.cell(ride)); return compact(cells) }',
        'export const settleAll = (ids) => pSettle(loadersFor(ids).map((load) => load()))',
        'export function rowsOf(rides, fields) { const columns = columnsOf(fields); const rows = []; for (const ride of rides) rows.push(compact(columns.map((column) => column.cell(ride)))); return rows }',
        'export function startGroups(groups) { const all = []; for (const ids of groups) all.push(pSettle(loadersFor(ids).map((load) => load()))); return all }',
        'export const settle =(batch) => pSettle(batch.map((load) => load()))',
        'export function startBatch(batch) { const loads = []; for (const load of batch) loads.push(load()); return loads }',
        'export function cellOf(ride, fields, id) { const column = columnsOf(fields).find((item) => item.id === id); return column.cell(ride) }',
        'export const firstRide = (ids) => loadersFor(ids).find(Boolean)()',
        'export const startOne =(load) => load()',
        'export const cellsIn = (group, ride) => group.map((column) => column.cell(ride))',
        'export const firstCell = (column) => column.cell({})',
        'export function pushedLoadsOf(ids) { const loads = []; for (const load of loadersFor(ids)) loads.push(load()); return loads }',
        'export function actionsOf(ids) { const actions = []; for (const id of ids) actions.push(() => removeRide(id)); return actions }'
      ]
    }
    const names = files['lib/collected.ts'].flatMap((line) => /^export (?:const|function) (\w+)/.exec(line)?.[1] ?? [])
    const top = ["import { chunk, compact, debounce } from 'lodash'", "import pSettle from 'p-settle'", "import useSWR from 'swr'", "import { unstable_cache } from 'next/cache'", `import { ${names.join(', ')} } from '@/lib/collected'`]
    expect(read([code, `return <p>${shown}</p>`], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['a timeout of a package gets them', 'for (const task of tasksFor(ids)) await pTimeout(task(), 500)'],
    ['the code gives back their requests', 'return tasksFor(ids).map((task) => task())']
  ])('has functions that a helper collects when %s', (_, code) => {
    const files = {
      'lib/started.ts': [
        "import pTimeout from 'p-timeout'",
        "import { removeRide } from './rides'",
        'function tasksFor(ids) { const tasks = []; for (const id of ids) tasks.push(() => removeRide(id)); return tasks }',
        `export ${code.includes('await') ? 'async ' : ''}function start(ids) { ${code} }`
      ]
    }
    const body = ['return <button onClick={async () => { await Promise.all(start(params.ids)) }}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { start } from '@/lib/started'"]).parts).toEqual(['does start'])
  })

  it.each([
    ['in a hook', 'const rides = useRides(ids)'],
    ['in a helper', 'const rides = useQueries({ queries: rideQueries(ids) })']
  ])('reads with queries that push collects for a hook %s', (_, code) => {
    const files = {
      'lib/use-rides.ts': [
        "import { useQueries } from '@tanstack/react-query'",
        "import { getRide } from './rides'",
        'export function rideQueries(ids) {',
        '  const queries = []',
        "  for (const id of ids) queries.push({ queryKey: ['ride', id], queryFn: () => getRide(id) })",
        '  return queries',
        '}',
        'export function useRides(ids) {',
        '  const queries = []',
        "  for (const id of ids) queries.push({ queryKey: ['ride', id], queryFn: () => getRide(id) })",
        '  return useQueries({ queries })',
        '}'
      ]
    }
    const [inComponent, top] = component('Rides', [
      "import { useQueries } from '@tanstack/react-query'",
      "import { rideQueries, useRides } from '@/lib/use-rides'",
      'export function Rides({ ids }) {',
      `  ${code}`,
      '  return <p>{rides.length}</p>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files, ...inComponent }, top).parts).toEqual(['reads getRide', 'shows Rides'])
  })

  it.each([
    ['a package that nobody waits for here', 'const tasks = []', "toast.promise(pAll(tasks), { loading: 'Removing' })", ['does removeAll']],
    ['a package that gets a copy', 'const tasks = []', "toast.promise(pAll([...tasks]), { loading: 'Removing' })", ['does removeAll']],
    ['the caller, in an object', 'const tasks = []', 'return { tasks, total: ids.length }', ['does removeAll']],
    ['the caller, in an array', 'const tasks = []', 'return [tasks, ids.length]', ['does removeAll']],
    ['a queue of the project', 'const tasks = new TaskQueue()', '', ['does removeAll']],
    ['a class of a package', 'const tasks = []', 'new Listr(tasks).run()', ['does removeAll']],
    ['a class of the project', 'const tasks = []', 'new TaskRunner(tasks).start()', ['does removeAll']],
    ['only a set', 'const tasks = []', 'console.log(new Set(tasks).size)', []],
    ['only the console', 'const tasks = []', 'console.log(tasks)', []],
    ['only a state setter', 'const tasks = []', 'setTasks(tasks)', []],
    ['only another list', 'const tasks = []', 'const others = []; others.push(...tasks); return others', []]
  ])('has functions with await in push when other code can run them: %s', (_, made, code, parts) => {
    const files = {
      'lib/handed.ts': [
        "import pAll from 'p-all'",
        "import { toast } from 'sonner'",
        "import { removeRide } from './rides'",
        "import { Listr } from 'listr2'",
        'class TaskQueue { push(task) { task() } }',
        'class TaskRunner { constructor(tasks) { this.tasks = tasks } start() { this.tasks.forEach((task) => task()) } }',
        `export function removeAll(ids, setTasks) { ${made}; for (const id of ids) tasks.push(async () => { await removeRide(id) }); ${code} }`
      ]
    }
    const body = ['return <button onClick={() => removeAll(params.ids, params.setTasks)}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { removeAll } from '@/lib/handed'"]).parts).toEqual(parts)
  })

  it('has a function with await that a handler in a component collects for a package without waiting', () => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import pAll from 'p-all'",
      "import { toast } from 'sonner'",
      'export function Rides({ ids }) {',
      '  function removeAll() {',
      '    const tasks = []',
      '    for (const id of ids) tasks.push(async () => { await removeRide(id) })',
      "    toast.promise(pAll(tasks), { loading: 'Removing' })",
      '  }',
      '  return <button onClick={removeAll}>Remove</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(['shows Rides', 'does removeRide'])
  })

  it.each([
    ['only the state gets', "setMenu({ title: 'Rides', items })", ['shows Rides']],
    ['only the state gets, without an object', 'setMenu(items)', ['shows Rides']],
    ['only the state gets from a callback', 'setMenu((menu) => ({ ...menu, items }))', ['shows Rides']],
    ['only the state gets from a callback with return', 'setMenu((menu) => { return { ...menu, items } })', ['shows Rides']],
    ['only the state gets in an array', "setMenu([...menu, { title: 'Rides', items }])", ['shows Rides']],
    ['only the state gets in an array from a callback', 'setMenu((groups) => [...groups, items])', ['shows Rides']],
    ['only the state gets in groups', "const groups = []; groups.push({ title: 'Rides', items }); setMenu(groups)", ['shows Rides']],
    ['only the state gets by the name of the object', 'const next = { items }; setMenu(next)', ['shows Rides']],
    ['the state and a package get in groups', 'const groups = []; groups.push({ items }); setMenu(groups); runMenu(groups)', ['shows Rides', 'does removeRide']],
    ['a package gets in an array', "runMenu([{ title: 'Rides', items }])", ['shows Rides', 'does removeRide']],
    ['a package gets in the callback of a setter', 'setMenu(() => { runMenu({ items }); return null })', ['shows Rides', 'does removeRide']],
    ['only the state gets, next to a property with its name', "setMenu(items); runMenu({ items: items.length })", ['shows Rides']],
    ['only the console gets', 'console.log({ items })', ['shows Rides']],
    ['a package gets', 'runMenu({ items })', ['shows Rides', 'does removeRide']],
    ['a package gets in groups', 'const groups = []; groups.push({ items }); runMenu(groups)', ['shows Rides', 'does removeRide']]
  ])('has functions in a list in an object when other code can run them: one that %s', (_, code, parts) => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import { runMenu } from 'run-menu'",
      'export function Rides({ ids }) {',
      '  const [menu, setMenu] = useState(null)',
      '  function openMenu() {',
      '    const items = []',
      "    for (const id of ids) items.push({ label: 'Remove', run: async () => { await removeRide(id) } })",
      `    ${code}`,
      '  }',
      '  return <button onClick={openMenu}>Menu</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['a function of a package gets', 'showContextMenu(items)(event)', ['shows Rides', 'does removeRide']],
    ['a runner of a package gets', 'const runner = createRunner(items); await runner.start()', ['shows Rides', 'does removeRide']],
    ['a class of a package gets', 'new ContextMenu(items).show(event)', ['shows Rides', 'does removeRide']],
    ['a class of a package gets in an object', 'new ContextMenu({ items }).show(event)', ['shows Rides', 'does removeRide']],
    ['only the state gets', 'setMenu(items)', ['shows Rides']]
  ])('has handlers in a list when other code can run them: one that %s', (_, code, parts) => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import { ContextMenu, createRunner, useContextMenu } from 'menus'",
      'export function Rides({ ids }) {',
      '  const [menu, setMenu] = useState(null)',
      '  const { showContextMenu } = useContextMenu()',
      '  async function openMenu(event) {',
      '    const items = []',
      "    for (const id of ids) items.push({ key: id, title: 'Remove', onClick: async () => { await removeRide(id) } })",
      `    ${code}`,
      '  }',
      '  return <button onContextMenu={openMenu}>Menu</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['only the state gets from a function', 'showMenu(items)', ['shows Rides']],
    ['only the state gets from a function that gets an object', "showOptions({ title: 'Rides', items })", ['shows Rides']],
    ['only the state gets from a function that gives it back', 'setMenu(visible(items))', ['shows Rides']],
    ['only the state gets with other entries', 'setMenu(menu.concat(items))', ['shows Rides']],
    ['only the state gets in another order', "setMenu(['Remove'].map((title) => items.find((item) => item.title === title)))", ['shows Rides']],
    ['a package gets handler by handler from a loop', 'addAll(items)', ['shows Rides', 'does removeRide']],
    ['a package gets handler by handler from forEach', 'addEach(items)', ['shows Rides', 'does removeRide']],
    ['a package only gets the titles of', 'trackAll(items)', ['shows Rides']],
    ['a package gets with icons', 'showContextMenu(withIcons(items))(event)', ['shows Rides', 'does removeRide']],
    ['only the state gets with icons', 'setMenu(withIcons(items))', ['shows Rides']],
    ['a package only gets a list of titles of', 'showContextMenu(titlesOf(items))(event)', ['shows Rides']],
    ['a package gets by another name in a function', 'showContextMenu(shownOf(items))(event)', ['shows Rides', 'does removeRide']],
    ['only the state gets by another name in a function', 'setMenu(shownOf(items))', ['shows Rides']],
    ['a package gets from a pattern in a function', 'openOptions({ items })', ['shows Rides', 'does removeRide']],
    ['a package gets in an element', 'openList(items)', ['shows Rides', 'does removeRide']],
    ['a package gets in an attribute', 'openElement(items)', ['shows Rides', 'does removeRide']],
    ['only the state gets in an element', 'keepElement(items)', ['shows Rides']],
    ['only a ref gets', 'keepInRef(items)', ['shows Rides']],
    ['a package gets from a rest parameter', 'openRest(items)', ['shows Rides', 'does removeRide']],
    ['a package gets from an array pattern', 'openFirst(items)', ['shows Rides', 'does removeRide']],
    ['a package gets from an async function that gives it back', 'showContextMenu(await visibleLater(items))(event)', ['shows Rides', 'does removeRide']],
    ['only the state gets from an async function that gives it back', 'setMenu(await visibleLater(items))', ['shows Rides']],
    ['the code runs after a function gives it back', 'for (const item of visible(items)) await item.METHOD()', ['shows Rides', 'does removeRide']],
    ['the code runs in batches of a function', 'for (const batch of batchesOf(items, 5)) await Promise.all(batch.map((item) => item.METHOD()))', ['shows Rides', 'does removeRide']],
    ['only the state gets in batches of a function', 'setMenu(batchesOf(items, 5))', ['shows Rides']],
    ['a list of the file gets', 'enqueue(items)', ['shows Rides', 'does removeRide']],
    ['only the state gets after a package sorts it', "setMenu(sortBy(items, 'title'))", ['shows Rides']],
    ['a package gets after another one sorts it', "showContextMenu(sortBy(items, 'title'))(event)", ['shows Rides', 'does removeRide']],
    ['only the state gets after an assignment', 'let entries = []; entries = entries.concat(items); setMenu(entries)', ['shows Rides']],
    ['a package gets after an assignment', 'let entries = []; entries = entries.concat(items); showContextMenu(entries)(event)', ['shows Rides', 'does removeRide']],
    ['only a reducer gets', "dispatch({ type: 'open', items })", ['shows Rides']],
    ['only the state gets in groups that code counts', "const groups = []; groups.push({ title: 'Rides', items }); if (groups.length > 0) setMenu(groups)", ['shows Rides']],
    ['a package gets from a function', 'openPackage({ items })', ['shows Rides', 'does removeRide']],
    ['a package gets one by one from a function', 'openEach(items)', ['shows Rides', 'does removeRide']],
    ['a package gets from a function that gives it back', 'showContextMenu(visible(items))(event)', ['shows Rides', 'does removeRide']],
    ['a package gets by the name of an object', 'const options = { items, x: event.clientX }; showContextMenu(options)(event)', ['shows Rides', 'does removeRide']],
    ['a package gets by another name', "const shown = items.filter((item) => item.title !== ''); showContextMenu(shown)(event)", ['shows Rides', 'does removeRide']],
    ['a class of a package gets by the name of an object', 'const options = { items }; new ContextMenu(options).show(event)', ['shows Rides', 'does removeRide']],
    ['only the state gets by another name', "const shown = items.filter((item) => item.title !== ''); setMenu(shown)", ['shows Rides']]
  ])('has functions in a list only when what really gets the list can run them: one that %s', (_, code, parts) => {
    for (const name of ['onClick', 'run']) {
      const [files, top] = component('Rides', [
        ...RIDES_TOP,
        "import { useReducer, useRef } from 'react'",
        "import { sortBy } from 'lodash'",
        "import { ContextMenu, openMenuOf, useContextMenu } from 'menus'",
        'const visible = (items) => items.filter((item) => item.title)',
        'const visibleLater = async (items) => items.filter((item) => item.title)',
        'const batchesOf = (list, size) => { const batches = []; for (let start = 0; start < list.length; start += size) batches.push(list.slice(start, start + size)); return batches }',
        'const waiting = []',
        'const enqueue = (items) => { waiting.push(...items) }',
        "import { contextMenu, dialogs, track } from 'menus'",
        `const addAll = (items) => { for (const item of items) contextMenu.add(item.title, item.${name}) }`,
        `const addEach = (items) => { items.forEach(({ title, ${name}: start }) => contextMenu.add(title, start)) }`,
        'const trackAll = (items) => { for (const item of items) track(item.title) }',
        "const withIcons = (items) => items.map((item) => ({ ...item, icon: 'trash' }))",
        'const titlesOf = (items) => items.map((item) => item.title)',
        'const shownOf = (items) => { const shown = items.filter((item) => item.title); return shown }',
        'const openOptions = (options) => { const { items } = options; openMenuOf(items) }',
        `const openList = (items) => { dialogs.show(<ul>{items.map((item) => <li onClick={item.${name}} />)}</ul>) }`,
        'const openElement = (items) => { dialogs.show(<Menu items={items} />) }',
        'const openRest = (...lists) => { openMenuOf(lists) }',
        'const openFirst = ([first]) => { openMenuOf(first) }',
        'export function Rides({ ids }) {',
        '  const [menu, setMenu] = useState([])',
        '  const [state, dispatch] = useReducer((before, action) => action, null)',
        '  const { showContextMenu } = useContextMenu()',
        "  const showMenu = (items) => setMenu({ title: 'Rides', items })",
        '  const showOptions = (options) => { document.title = options.title; setMenu(options.items) }',
        '  const menuRef = useRef(null)',
        '  const keepInRef = (items) => { menuRef.current = items }',
        '  const keepElement = (items) => { setMenu(<Menu items={items} />) }',
        '  const openPackage = ({ items }) => { openMenuOf(items) }',
        '  const openEach = (items) => { items.forEach((item) => openMenuOf(item)) }',
        '  async function openMenu(event) {',
        '    const items = []',
        `    for (const id of ids) items.push({ title: 'Remove', ${name}: async () => { await removeRide(id) } })`,
        `    ${code.replace('METHOD', name)}`,
        '  }',
        '  return <button onContextMenu={openMenu}>Menu</button>',
        '}'
      ])
      expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
    }
  })

  it.each([
    ['map makes', "ids.map((id) => ({ key: id, title: 'Open' }))", 'setMenu(items)', ['shows Rides']],
    ['filter makes', "menu.filter((item) => item.key !== 'all')", 'setMenu(items)', ['shows Rides']],
    ['a function of the project makes', 'itemsOf(ids)', 'setMenu(items)', ['shows Rides']],
    ['a function of the project collects', 'collectedOf(ids)', 'setMenu(items)', ['shows Rides']],
    ['map makes for a package', "ids.map((id) => ({ key: id, title: 'Open' }))", 'showContextMenu(items)(event)', ['shows Rides', 'does removeRide']],
    ['a function of the project does not make itself', 'openDialogs()', '', ['shows Rides', 'does removeRide']],
    ['a file keeps for all', 'getDialogs()', '', ['shows Rides', 'does removeRide']]
  ])('has a handler that push adds to a list only when other code can run it: one that %s', (_, made, code, parts) => {
    const files = {
      'lib/items.ts': [
        'export const itemsOf = (ids) => ids.map((id) => ({ key: id }))',
        'export function collectedOf(ids) { const found = []; for (const id of ids) found.push({ key: id }); return found }',
        'export const openDialogs = () => window.dialogs',
        'const dialogs = []',
        'export const getDialogs = () => dialogs'
      ]
    }
    const [inComponent, top] = component('Rides', [
      ...RIDES_TOP,
      "import { useContextMenu } from 'menus'",
      "import { collectedOf, getDialogs, itemsOf, openDialogs } from '@/lib/items'",
      'export function Rides({ ids }) {',
      '  const [menu, setMenu] = useState([])',
      '  const { showContextMenu } = useContextMenu()',
      '  function openMenu(event) {',
      `    const items = ${made}`,
      "    items.push({ key: 'all', title: 'Remove', onClick: async () => { await removeRide(ids[0]) } })",
      `    ${code}`,
      '  }',
      '  return <button onContextMenu={openMenu}>Menu</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files, ...inComponent }, top).parts).toEqual(parts)
  })

  it('has a handler in an object that a hook pushes to something that is no plain list', () => {
    const [inComponent, top] = component('Rides', [
      "import { useRemoval } from '@/lib/use-removal'",
      'export function Rides({ id }) { const ask = useRemoval(id); return <button onClick={() => ask()}>Remove</button> }'
    ])
    const files = {
      'lib/use-removal.ts': [
        "import { useContext } from 'react'",
        "import { Dialogs } from './dialogs'",
        "import { removeRide } from './rides'",
        'const useDialogs = () => useContext(Dialogs)',
        'export function useRemoval(id) {',
        '  const dialogs = useDialogs()',
        "  return () => { dialogs.push({ title: 'Remove?', onConfirm: () => removeRide(id) }) }",
        '}'
      ],
      'lib/dialogs.ts': ["import { createContext } from 'react'", 'export const Dialogs = createContext(null)']
    }
    expect(read(['return <Rides id={params.id} />'], { ...RIDES, ...files, ...inComponent }, top).parts).toEqual(['shows Rides', 'does removeRide'])
  })

  it('has the click of a button in a cell, but no part for the columns', () => {
    const files = {
      'lib/columns.tsx': [
        "import { removeRide } from './rides'",
        'const actionCell = (ride) => <button onClick={async () => { await removeRide(ride.id) }}>Remove</button>',
        "export function columnsOf() { const columns = []; columns.push({ id: 'actions', cell: actionCell }); return columns }"
      ]
    }
    const body = ['return <tr>{columnsOf().map((column) => <td>{column.cell(params.ride)}</td>)}</tr>']
    expect(read(body, { ...RIDES, ...files }, ["import { columnsOf } from '@/lib/columns'"]).parts).toEqual(['does removeRide'])
  })

  it('has no part for columns that code only reads in groups', () => {
    const files = {
      'lib/groups.ts': [
        "import { chunk } from 'lodash'",
        "import { formatDate } from './rides'",
        'export function groupsOf(fields) {',
        'const columns = []',
        'for (const field of fields) columns.push({ id: field, cell: (row) => formatDate(row[field]) })',
        'const rows = []',
        'for (const group of chunk(columns, 2)) rows.push(group.map((column) => column.id))',
        'return rows',
        '}'
      ]
    }
    const body = ['const rows = groupsOf(params.fields)', 'return <p>{rows.length}</p>']
    expect(read(body, { ...RIDES, ...files }, ["import { groupsOf } from '@/lib/groups'"]).parts).toEqual([])
  })

  it.each([
    ['in a for loop', 'for (const id of ids) tasks.push(() => removeRide(id))'],
    ['in forEach', 'ids.forEach((id) => { tasks.push(() => removeRide(id)) })']
  ])('has functions that a helper in a component collects %s', (_, code) => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import pAll from 'p-all'",
      'export function Rides({ ids }) {',
      `  const tasksFor = () => { const tasks = []; ${code}; return tasks }`,
      '  async function removeAll() { await pAll(tasksFor()) }',
      '  return <button onClick={removeAll}>Remove</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(['shows Rides', 'does removeRide'])
  })

  it.each([
    ['runs the first one of', 'tasksFor()[0]()', ['shows Rides', 'does removeRide']],
    ['gives to a package', 'pSettle(tasksFor().map((task) => task()))', ['shows Rides', 'does removeRide']],
    ['runs the first one of a list from forEach of', 'eachFor()[0]()', ['shows Rides', 'does removeRide']],
    ['starts by their method', 'jobsFor().map((job) => job.run())', ['shows Rides', 'does removeRide']],
    ['starts by the name of a handler', 'jobsFor().map((job) => job.onSelect())', ['shows Rides', 'unclear getRide: only reads after an event']],
    ['only reads another method of', 'jobsFor().map((job) => job.label(ids))', ['shows Rides']],
    ['starts by the name of a handler in a loop', '{ for (const job of jobsFor()) job.onSelect() }', ['shows Rides', 'unclear getRide: only reads after an event']],
    ['only makes', 'tasksFor()', ['shows Rides']],
    ['only counts', 'tasksFor().length', ['shows Rides']],
    ['starts with a package in', 'retriedFor().map((job) => job.run())', ['shows Rides', 'does removeRide']],
    ['starts in a transition in', 'transitionsFor().map((job) => job.run())', ['shows Rides', 'does removeRide']],
    ['only makes with a package in', 'retriedFor()', ['shows Rides']]
  ])('has functions with await that a helper in a component collects when a click %s them', (_, code, parts) => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import pSettle from 'p-settle'",
      "import pRetry from 'p-retry'",
      "import { startTransition } from 'react'",
      'export function Rides({ ids }) {',
      '  const tasksFor = () => { const tasks = []; for (const id of ids) tasks.push(async () => { await removeRide(id) }); return tasks }',
      '  const retriedFor = () => { const jobs = []; for (const id of ids) jobs.push({ run: () => pRetry(async () => { await removeRide(id) }) }); return jobs }',
      '  const transitionsFor = () => { const jobs = []; for (const id of ids) jobs.push({ run: () => startTransition(async () => { await removeRide(id) }) }); return jobs }',
      '  const eachFor = () => { const tasks = []; ids.forEach((id) => { tasks.push(async () => { await removeRide(id) }) }); return tasks }',
      '  const jobsFor = () => { const jobs = []; for (const id of ids) jobs.push({ label: (names) => names[id], run: async () => { await removeRide(id) }, onSelect: async () => { await getRide(id) } }); return jobs }',
      `  const start = () => ${code}`,
      '  return <button onClick={() => { start(); close() }}>Remove</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it('has functions with await that a helper in a component collects when a click hands their promises to a package', () => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import pSettle from 'p-settle'",
      'export function Rides({ ids }) {',
      '  const tasksFor = () => { const tasks = []; for (const id of ids) tasks.push(async () => { await removeRide(id) }); return tasks }',
      '  return <button onClick={() => { pSettle(tasksFor().map((task) => task())); close() }}>Remove</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(['shows Rides', 'does removeRide'])
  })

  it('has no part for a function that only makes columns for a page', () => {
    const files = {
      'lib/columns.ts': [
        "import { formatDate } from './rides'",
        'const dateColumn = (id) => ({ id, cell: ({ row }) => formatDate(row[id]) })',
        'export function columnsOf(fields) { const columns = []; for (const field of fields) columns.push(dateColumn(field)); return columns }'
      ]
    }
    const body = ['const columns = columnsOf(params.fields)', 'return <p>{columns.length}</p>']
    expect(read(body, { ...RIDES, ...files }, ["import { columnsOf } from '@/lib/columns'"]).parts).toEqual([])
  })

  it.each([
    ['a handler that only starts it', 'reset(); close()', ['does reset']],
    ['a function that only starts it', 'await refresh()', ['does refresh']]
  ])('has a named function in a list that a package runs and the code gives back: %s', (_, code, parts) => {
    const files = {
      'lib/reset.ts': [
        "import pAll from 'p-all'",
        "import { getRides, removeRide } from './rides'",
        'const removeFirst = async () => { await removeRide(1) }',
        'export function reset() { const tasks = []; tasks.push(removeFirst); return pAll(tasks) }',
        'export async function refresh() { reset(); await getRides() }'
      ]
    }
    const body = [`return <button onClick={async () => { ${code} }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, ["import { refresh, reset } from '@/lib/reset'"]).parts).toEqual(parts)
  })

  it.each([
    ['gives them to a package', '(ids) => pSettle(tasksFor(ids).map((task) => task()))'],
    ['gives back their promises', '(ids) => tasksFor(ids).map((task) => task())'],
    ['gives back the promise of one', '(ids) => tasksFor(ids)[0]()']
  ])('has functions with await that a click only starts when a helper %s', (_, code) => {
    const files = {
      'lib/started.ts': [
        "import pSettle from 'p-settle'",
        "import { removeRide } from './rides'",
        'export function tasksFor(ids) { const tasks = []; for (const id of ids) tasks.push(async () => { await removeRide(id) }); return tasks }',
        `export const removeAll = ${code}`
      ]
    }
    const top = ["import { removeAll, tasksFor } from '@/lib/started'", "import pSettle from 'p-settle'"]
    const body = ['return <button onClick={() => { removeAll(params.ids); close() }}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, top).parts).toEqual(['does removeAll'])
    const inPage = [`const startAll = ${code}`, 'return <button onClick={() => { startAll(params.ids); close() }}>Go</button>']
    expect(read(inPage, { ...RIDES, ...files }, top).parts).toEqual(['does tasksFor'])
  })

  it.each([
    ['gives to buttons after a package sorts them', '{sortedMenuOf(params.ids).map((action) => <button onClick={() => action.run()}>Go</button>)}', []],
    ['sorts itself and gives to buttons', "{useMemo(() => sortBy(menuOf(params.ids), 'name'), [params.ids]).map((action) => <button onClick={() => action.run()}>Go</button>)}", []],
    ['only reads another method of', '{labelsOf(params.ids, params.t)}', []],
    ['only reads another method of after a click', '<button onClick={() => { labelsOf(params.ids, params.t); close() }}>Go</button>', []],
    ['starts after a click', '<button onClick={() => { runAll(params.ids); close() }}>Go</button>', ['does runAll']],
    ['starts with a helper after a click', '<button onClick={() => { runByHelper(params.ids); close() }}>Go</button>', ['does runByHelper']],
    ['starts by their name after a click', '<button onClick={() => { runNamed(params.ids); close() }}>Go</button>', ['does runNamed']],
    ['starts from a spread after a click', '<button onClick={() => { runSpread(params.ids); close() }}>Go</button>', ['does runSpread']],
    ['waits for another method of', '{await Promise.all(asyncMenuOf(params.ids).map((action) => action.label(params.t)))}', []],
    ['waits for another method of in a helper', '{await Promise.all(asyncLabelsOf(params.ids, params.t))}', []],
    ['waits for another method of in a loop', '{await loopLabelsOf(params.ids, params.t)}', []],
    ['waits for the changing method of', '{await Promise.all(asyncMenuOf(params.ids).map((action) => action.run()))}', ['reads asyncMenuOf']],
    ['waits for another method of after a click', '<button onClick={async () => { for (const action of asyncMenuOf(params.ids)) await action.label(params.t) }}>Go</button>', []],
    ['gives to a package that it waits for after a click', '<button onClick={async () => { await runJobs(asyncMenuOf(params.ids)) }}>Go</button>', ['does asyncMenuOf']],
    ['reads and gives to a package that it waits for after a click', '<button onClick={async () => { const actions = asyncMenuOf(params.ids); await actions[0].label(params.t); await runJobs(actions) }}>Go</button>', ['does asyncMenuOf']],
    ['gives to a package in a helper that it waits for after a click', '<button onClick={async () => { await runByPackage(params.ids) }}>Go</button>', ['does runByPackage']],
    ['starts in another order after a click', '<button onClick={() => { runSorted(params.ids); close() }}>Go</button>', ['does runSorted']],
    ['starts in batches of a package after a click', '<button onClick={() => { runBatches(params.ids); close() }}>Go</button>', ['does runBatches']],
    ['starts in batches itself after a click', '<button onClick={() => { chunk(menuOf(params.ids), 5).map((batch) => batch.map((action) => action.run())); close() }}>Go</button>', ['does menuOf']],
    ['starts by another name after a click', '<button onClick={() => { runRenamed(params.ids); close() }}>Go</button>', ['does runRenamed']],
    ['only reads in batches of a package after a click', '<button onClick={() => { labelBatches(params.ids, params.t); close() }}>Go</button>', []],
    ['starts for a package after a click', '<button onClick={() => { settleAll(params.ids); close() }}>Go</button>', ['does settleAll']]
  ])('has a part for actions with several methods only when something runs the one that changes something: what a page %s', (_, shown, parts) => {
    const files = {
      'lib/menu-of.ts': [
        "import { chunk, sortBy } from 'lodash'",
        "import { runJobs } from 'run-jobs'",
        "import pSettle from 'p-settle'",
        "import { removeRide } from './rides'",
        "export function menuOf(ids) { const actions = []; for (const id of ids) actions.push({ name: id, label: (t) => t('remove'), run: async () => { await removeRide(id) } }); return actions }",
        'const removeFirst = async () => { await removeRide(1) }',
        'function namedOf() { const actions = []; actions.push({ run: removeFirst }); return actions }',
        'function spreadOf(ids) { const actions = []; actions.push(...ids.map((id) => ({ run: async () => { await removeRide(id) } }))); return actions }',
        'const start = (actions) => actions.map(({ run }) => run())',
        "export const sortedMenuOf = (ids) => sortBy(menuOf(ids), 'name')",
        'export const labelsOf = (ids, t) => menuOf(ids).map((action) => action.label(t))',
        'export const runAll = (ids) => menuOf(ids).map((action) => action.run())',
        "export function asyncMenuOf(ids) { const actions = []; for (const id of ids) actions.push({ label: async (t) => t('remove'), run: async () => { await removeRide(id) } }); return actions }",
        'export const asyncLabelsOf = (ids, t) => asyncMenuOf(ids).map((action) => action.label(t))',
        'export async function loopLabelsOf(ids, t) { const labels = []; for (const action of asyncMenuOf(ids)) labels.push(await action.label(t)); return labels }',
        'export const runByPackage = (ids) => runJobs(asyncMenuOf(ids))',
        "export const runSorted = (ids) => sortBy(menuOf(ids), 'name').map((action) => action.run())",
        'export const runBatches = (ids) => chunk(menuOf(ids), 5).map((batch) => batch.map((action) => action.run()))',
        'export const labelBatches = (ids, t) => chunk(menuOf(ids), 5).map((batch) => batch.map((action) => action.label(t)))',
        'export const runRenamed = (ids) => menuOf(ids).map(({ run: start }) => start())',
        'export const runByHelper = (ids) => start(menuOf(ids))',
        'export const runNamed = () => namedOf().map((action) => action.run())',
        'export const runSpread = (ids) => spreadOf(ids).map((action) => action.run())',
        'export const settleAll = (ids) => pSettle(menuOf(ids).map((action) => action.run()))'
      ]
    }
    const top = ["import { chunk, sortBy } from 'lodash'", "import { runJobs } from 'run-jobs'", "import { asyncLabelsOf, asyncMenuOf, loopLabelsOf, runByPackage } from '@/lib/menu-of'", "import { labelBatches, labelsOf, menuOf, runAll, runBatches, runByHelper, runNamed, runRenamed, runSorted, runSpread, settleAll, sortedMenuOf } from '@/lib/menu-of'"]
    expect(read([`return <p>${shown}</p>`], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each([
    ['gives to buttons', '{actionsOf(params.ids).map((action) => <button onClick={() => action()}>Go</button>)}', []],
    ['only makes after a click', '<button onClick={() => { actionsOf(params.ids) }}>Go</button>', []],
    ['runs after a click', '<button onClick={async () => { for (const action of actionsOf(params.ids)) await action() }}>Go</button>', ['does actionsOf']]
  ])('has a part for actions with await only when something runs them: what a page %s', (_, shown, parts) => {
    const files = {
      'lib/actions-of.ts': [
        "import { removeRide } from './rides'",
        'export function actionsOf(ids) { const actions = []; for (const id of ids) actions.push(async () => { await removeRide(id) }); return actions }'
      ]
    }
    expect(read([`return <p>${shown}</p>`], { ...RIDES, ...files }, ["import { actionsOf } from '@/lib/actions-of'"]).parts).toEqual(parts)
  })

  it.each([
    ['gives to buttons', '{menuOf(params.ids).map((action) => <button onClick={() => action.run()}>Go</button>)}', []],
    ['only makes after a click', '<button onClick={() => { menuOf(params.ids) }}>Go</button>', []],
    ['runs after a click', '<button onClick={() => { for (const action of menuOf(params.ids)) action.run() }}>Go</button>', ['does menuOf']],
    ['runs by its name after a click', '<button onClick={() => { for (const action of namedMenuOf()) action.run() }}>Go</button>', ['does namedMenuOf']],
    ['only makes by its name after a click', '<button onClick={() => { namedMenuOf() }}>Go</button>', []],
    ['makes with a request next to them','{(await loadedMenuOf(params.ids)).length}', ['reads loadedMenuOf']],
    ['makes as columns in forEach', '{columnsOf(params.fields).length}', []],
    ['makes with a request that a package repeats', '{(await retriedMenuOf(params.ids)).length}', ['reads retriedMenuOf']],
    ['makes with a list of requests', '{(await groupsOf(params.groups)).length}', ['reads groupsOf']],
    ['changes with a package after a click', '<button onClick={() => removeAll(params.ids)}>Go</button>', ['does removeAll']],
    ['gives to buttons by the same name', '{menuOf(params.ids).map((action) => { const run = () => action.run(); return <button onClick={() => run()}>Go</button> })}', []],
    ['makes with a menu in it', '{nestedMenuOf(params.groups).length}', []],
    ['makes with a menu in it behind a condition', '{choiceMenuOf(params.groups).length}', []],
    ['makes with a menu in it by the name of an item', '{namedItemsOf(params.groups).length}', []],
    ['makes with a menu in it whose functions a package wraps', '{wrappedMenuOf(params.groups).length}', []],
    ['makes with functions that a package wraps', '{debouncedMenuOf(params.ids).length}', []],
    ['makes with a menu in it whose items get options', '{openMenuOf(params.groups, params.options).length}', []],
    ['makes with objects in it that wait for a package', '{retriedGroupsOf(params.groups).length}', ['reads retriedGroupsOf']],
    ['starts with a list of changes after a click', '<button onClick={() => { startGroups(params.groups) }}>Go</button>', ['does startGroups']]
  ])('has a part for functions in an object that push gets only when something runs them: what a page %s', (_, shown, parts) => {
    const files = {
      'lib/menus.ts': [
        "import { debounce } from 'lodash'",
        "import pRetry from 'p-retry'",
        "import { formatDate, getRide, removeRide } from './rides'",
        'const removeFirst = async () => { await removeRide(1) }',
        'export function wrappedMenuOf(groups) { const menus = []; for (const ids of groups) menus.push({ items: ids.map((id) => ({ run: debounce(async () => { await removeRide(id) }, 300) })) }); return menus }',
        'export function debouncedMenuOf(ids) { const actions = []; for (const id of ids) actions.push({ run: debounce(async () => { await removeRide(id) }, 300) }); return actions }',
        'export function openMenuOf(groups, options) { const menus = []; for (const ids of groups) menus.push({ items: ids.map((id) => ({ run: async () => { await removeRide(id) }, ...options })) }); return menus }',
        'export function retriedGroupsOf(groups) { const found = []; for (const ids of groups) found.push({ rides: ids.map(async (id) => ({ id, ride: await pRetry(() => getRide(id)) })) }); return found }',
        'export function namedMenuOf() { const actions = []; actions.push({ run: removeFirst }); return actions }',
        'export async function retriedMenuOf(ids) { const rides = []; for (const id of ids) rides.push({ id, ride: await pRetry(() => getRide(id)) }); return rides }',
        'export async function groupsOf(groups) { const found = []; for (const group of groups) found.push({ name: group.name, rides: await Promise.all(group.ids.map((id) => getRide(id))) }); return found }',
        'export async function removeAll(ids) { const results = []; for (const id of ids) results.push({ id, result: await pRetry(() => removeRide(id)) }); return results }',
        'export function nestedMenuOf(groups) { const menus = []; for (const ids of groups) menus.push({ items: ids.map((id) => ({ run: async () => { await removeRide(id) } })) }); return menus }',
        'export function choiceMenuOf(groups) { const menus = []; for (const group of groups) menus.push({ items: group.ids.map((id) => id === group.main ? { id } : { id, run: async () => { await removeRide(id) } }) }); return menus }',
        'export function namedItemsOf(groups) { const menus = []; for (const group of groups) menus.push({ items: group.ids.map((id) => { const item = { id, run: async () => { await removeRide(id) } }; return item }) }); return menus }',
        'export function startGroups(groups) { const results = []; for (const group of groups) results.push({ id: group.id, requests: group.ids.map(async (id) => { await removeRide(id) }) }); return results }',
        "export function menuOf(ids) { const actions = []; for (const id of ids) actions.push({ label: 'Remove', run: async () => { await removeRide(id) } }); return actions }",
        'export async function loadedMenuOf(ids) { const actions = []; for (const id of ids) actions.push({ ride: await getRide(id), run: async () => { await removeRide(id) } }); return actions }',
        'export function columnsOf(fields) { const columns = []; fields.forEach((field) => { columns.push({ id: field, cell: (row) => formatDate(row[field]) }) }); return columns }'
      ]
    }
    expect(read([`return <p>${shown}</p>`], { ...RIDES, ...files }, ["import { choiceMenuOf, columnsOf, debouncedMenuOf, groupsOf, loadedMenuOf, menuOf, namedItemsOf, namedMenuOf, nestedMenuOf, openMenuOf, removeAll, retriedGroupsOf, retriedMenuOf, startGroups, wrappedMenuOf } from '@/lib/menus'"]).parts).toEqual(parts)
  })

  it.each([
    ['find gives', "await jobs.find((job) => job.name === 'remove')?.run()", ['does runJobs']],
    ['find gives, with a name', "const job = jobs.find((item) => item.name === 'remove'); await job.run()", ['does runJobs']],
    ['find gives for its name', "console.log(jobs.find((job) => job.name === 'remove')?.name)", []],
    ['sort gives', 'for (const job of jobs.sort((left, right) => left.order - right.order)) await job.run()', ['does runJobs']],
    ['toSorted gives', 'await Promise.all(jobs.toSorted((left, right) => left.order - right.order).map((job) => job.run()))', ['does runJobs']],
    ['sort gives for their names', 'console.log(jobs.sort((left, right) => left.order - right.order).map((job) => job.name))', []]
  ])('has functions in an object that push gets only when code runs what %s', (_, code, parts) => {
    const files = {
      'lib/jobs.ts': [
        "import { removeRide } from './rides'",
        `export async function runJobs(id) { const jobs = []; jobs.push({ name: 'remove', order: 1, run: async () => { await removeRide(id) } }); ${code} }`
      ]
    }
    const body = ['return <button onClick={() => runJobs(params.id)}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { runJobs } from '@/lib/jobs'"]).parts).toEqual(parts)
  })

  it.each([
    ['sort', 'jobs.sort((left, right) => left.order - right.order)'],
    ['toSorted', 'jobs.toSorted((left, right) => left.order - right.order)'],
    ['slice', 'jobs.slice(0, 3)'],
    ['filter', 'jobs.filter((job) => job.order > 0)'],
    ['a copy', '[...jobs]'],
    ['concat to another list', '[].concat(jobs)'],
    ['a sorted copy', '[...jobs].sort((left, right) => left.order - right.order)'],
    ['a sorted copy with a name', 'sorted', 'const sorted = [...jobs].sort((left, right) => left.order - right.order)'],
    ['find in another order', '[2, 1].map((order) => jobs.find((job) => job.order === order))']
  ])('has a part for jobs that a helper gives back after %s only when something runs them', (_, result, before = '') => {
    const files = {
      'lib/jobs-for.ts': [
        "import { removeRide } from './rides'",
        `export function jobsFor(ids) { const jobs = []; for (const id of ids) jobs.push({ order: id, run: async () => { await removeRide(id) } }); ${before}; return ${result} }`
      ]
    }
    const partsWith = (click: string) =>
      read([`return <button onClick={async () => { ${click} }}>Go</button>`], { ...RIDES, ...files }, ["import { jobsFor } from '@/lib/jobs-for'"]).parts
    expect(partsWith('for (const job of jobsFor(params.ids)) await job.run()')).toEqual(['does jobsFor'])
    expect(partsWith('jobsFor(params.ids)')).toEqual([])
  })

  it.each([
    ['find', 'const jobs = []', 'jobs.push(JOB)', 'return jobs.find((job) => job.name === name)'],
    ['find, with a name', 'const jobs = []', 'jobs.push(JOB)', "const job = jobs.find((item) => item.name === name); if (!job) throw new Error('No job'); return job"],
    ['its place', 'const jobs = []', 'jobs.push(JOB)', 'return jobs[0]'],
    ['get of a map', 'const jobs = new Map()', 'jobs.set(id, JOB)', 'return jobs.get(name)']
  ])('has a part for one job that a helper gives back with %s only when something runs it', (_, made, filling, result) => {
    const job = '{ name: id, run: async () => { await removeRide(id) } }'
    const files = {
      'lib/job-of.ts': [
        "import { removeRide } from './rides'",
        `export function jobOf(ids, name) { ${made}; for (const id of ids) ${filling.replace('JOB', job)}; ${result} }`,
        'export const runJob = (item) => item.run()'
      ]
    }
    const partsWith = (...body: string[]) => read(body, { ...RIDES, ...files }, ["import { jobOf, runJob } from '@/lib/job-of'"]).parts
    for (const click of ['await jobOf(params.ids, 1).run()', 'const job = jobOf(params.ids, 1); await job.run()', 'jobOf(params.ids, 1)?.run(); close()', 'await runJob(jobOf(params.ids, 1))']) {
      expect(partsWith(`return <button onClick={async () => { ${click} }}>Go</button>`)).toEqual(['does jobOf'])
    }
    expect(partsWith('const job = jobOf(params.ids, 1)', 'return <button onClick={() => job.run()}>Go</button>')).toEqual([])
    expect(partsWith('const job = jobOf(params.ids, 1)', 'const run = () => job.run()', 'return <button onClick={run}>Go</button>')).toEqual([])
    expect(partsWith('return <button onClick={() => { console.log(jobOf(params.ids, 1).name) }}>Go</button>')).toEqual([])
  })

  it.each([
    ['a loop after a helper', 'for (const job of enabled(jobs)) await job.run()', ['does removeAll']],
    ['a loop after an async helper', 'for (const job of await enabledLater(jobs)) await job.run()', ['does removeAll']],
    ['a loop over batches of a helper', 'for (const batch of batchesOf(jobs, 5)) await Promise.all(batch.map((job) => job.run()))', ['does removeAll']],
    ['a helper after another helper', 'await runEnabled(jobs)', ['does removeAll']],
    ['a list of the file that another function runs', 'enqueue(jobs)', ['does removeAll']],
    ['nothing after a helper', 'console.log(enabled(jobs).length)', []]
  ])('has a part for jobs that a helper gets before %s', (_, code, parts) => {
    const files = {
      'lib/enabled.ts': [
        "import { removeRide } from './rides'",
        'const waiting = []',
        'const enabled = (jobs) => jobs.filter((job) => job.isEnabled)',
        'const enabledLater = async (jobs) => jobs.filter((job) => job.isEnabled)',
        'const batchesOf = (list, size) => { const batches = []; for (let start = 0; start < list.length; start += size) batches.push(list.slice(start, start + size)); return batches }',
        'const runEnabled = async (jobs) => { for (const job of enabled(jobs)) await job.run() }',
        'const enqueue = (jobs) => { waiting.push(...jobs) }',
        'export async function runWaiting() { for (const job of waiting) await job.run() }',
        `export async function removeAll(ids) { const jobs = []; for (const id of ids) jobs.push({ isEnabled: true, run: async () => { await removeRide(id) } }); ${code} }`
      ]
    }
    const body = ['return <button onClick={() => removeAll(params.ids)}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { removeAll } from '@/lib/enabled'"]).parts).toEqual(parts)
  })

  it.each([
    ['jobs in a loop', 'jobs.push({ run: async () => { await removeRide(id) } })', 'for (const job of others.concat(jobs)) await job.run()'],
    ['functions in a loop', 'jobs.push(async () => { await removeRide(id) })', 'for (const task of others.concat(jobs)) await task()'],
    ['jobs by another name', 'jobs.push({ run: async () => { await removeRide(id) } })', 'let all = others; all = all.concat(jobs); for (const job of all) await job.run()']
  ])('has a part for a function that runs %s after concat joins them with others', (_, filling, code) => {
    const files = {
      'lib/joined.ts': ["import { removeRide } from './rides'", `export async function removeAll(ids, others) { const jobs = []; for (const id of ids) ${filling}; ${code} }`]
    }
    const body = ['return <button onClick={() => removeAll(params.ids, params.others)}>Go</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { removeAll } from '@/lib/joined'"]).parts).toEqual(['does removeAll'])
  })

  it.each([
    ['of the helper', 'await runByName(params.ids, params.names)', ['does runByName']],
    ['of the file', 'addJob(params.id); await jobOf(params.id).run()', ['does addJob']]
  ])('has a part for a job that an inner function finds in a list %s', (_, click, parts) => {
    const files = {
      'lib/named-jobs.ts': [
        "import { removeRide } from './rides'",
        'const waiting = []',
        'export const addJob = (id) => { waiting.push({ name: id, run: async () => { await removeRide(id) } }) }',
        'export const jobOf = (name) => waiting.find((job) => job.name === name)',
        'export async function runByName(ids, names) {',
        '  const jobs = []',
        '  for (const id of ids) jobs.push({ name: id, run: async () => { await removeRide(id) } })',
        '  const named = (name) => jobs.find((job) => job.name === name)',
        '  for (const name of names) await named(name)?.run()',
        '}'
      ]
    }
    const body = [`return <button onClick={async () => { ${click} }}>Go</button>`]
    expect(read(body, { ...RIDES, ...files }, ["import { addJob, jobOf, runByName } from '@/lib/named-jobs'"]).parts).toEqual(parts)
  })

  it.each([
    ['a package opens', 'return showMenu(items, event)', 'openMenu(event)', ['shows Rides', 'does removeRide']],
    ['a package opens for another function', 'return showMenu(items, event)', 'openAt(event)', ['shows Rides', 'does removeRide']],
    ['a package opens for each one', 'return showMenu(items, event)', 'ids.forEach(() => openMenu(event))', ['shows Rides', 'does removeRide']],
    ['the state gets from a package', "return withIcons(items, 'small')", 'setMenu(openMenu(event))', ['shows Rides']],
    ['nothing gets', 'return items', 'openMenu(event)', ['shows Rides']]
  ])('has handlers in a menu that a helper gives back only when nothing else decides: one that %s', (_, result, click, parts) => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import { showMenu, withIcons } from 'menus'",
      'export function Rides({ ids }) {',
      '  const [menu, setMenu] = useState([])',
      '  const openMenu = (event) => {',
      '    const items = []',
      "    for (const id of ids) items.push({ title: 'Remove', onClick: () => removeRide(id) })",
      `    ${result}`,
      '  }',
      '  const openAt = (event) => openMenu(event)',
      `  return <li onContextMenu={(event) => { event.preventDefault(); ${click} }}>Menu</li>`,
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it('has a part for a job that a helper finds and gives back, but not for a column', () => {
    const files = {
      'lib/found.ts': [
        "import { formatDate, removeRide } from './rides'",
        'export function jobOf(ids, name) { const jobs = []; for (const id of ids) jobs.push({ name: id, run: async () => { await removeRide(id) } }); return jobs.find((job) => job.name === name) }',
        'export function columnOf(fields, id) { const columns = []; for (const field of fields) columns.push({ id: field, cell: (row) => formatDate(row[field]) }); return columns.find((column) => column.id === id) }'
      ]
    }
    const body = ["const column = columnOf(params.fields, 'day')", 'return <button onClick={async () => { await jobOf(params.ids, 1).run() }}>{column.cell(params.ride)}</button>']
    expect(read(body, { ...RIDES, ...files }, ["import { columnOf, jobOf } from '@/lib/found'"]).parts).toEqual(['does jobOf'])
  })

  it.each([
    ['gives to buttons', 'return <p>{menuOf(ids).map((item) => <button onClick={item.onSelect}>{item.label}</button>)}</p>', ['shows Rides']],
    ['only makes after a click', 'return <button onClick={() => setItems(menuOf(ids))}>{items.length}</button>', ['shows Rides']],
    ['gets from a hook', 'const menu = useMenu(ids); return <p>{menu.items.length}</p>', ['shows Rides']],
    ['gives to buttons after a package sorts them', 'return <p>{sortedMenuOf(ids).map((item) => <button onClick={item.onSelect}>{item.label}</button>)}</p>', ['shows Rides']],
    ['only makes after a click when a package sorts them', 'return <button onClick={() => setItems(sortedMenuOf(ids))}>{items.length}</button>', ['shows Rides']],
    ['gives to buttons after a package sorts the ones with await', 'return <p>{sortedJobsOf(ids).map((item) => <button onClick={item.onSelect}>{item.label}</button>)}</p>', ['shows Rides']],
    ['only makes after a click when a package sorts the ones with await', 'return <button onClick={() => setItems(sortedJobsOf(ids))}>{items.length}</button>', ['shows Rides']],
    ['runs after a click when a package sorts the ones with await', 'return <button onClick={async () => { for (const item of sortedJobsOf(ids)) await item.onSelect() }}>Go</button>', ['shows Rides', 'does sortedJobsOf']],
    ['gets from a hook that gives them to another hook', 'const menu = usePackageMenu(ids); return <p>{menu.length}</p>', ['shows Rides']],
    ['runs after a click', 'return <button onClick={() => { for (const item of menuOf(ids)) item.onSelect() }}>Go</button>', ['shows Rides', 'does menuOf']]
  ])('has a part for handlers in an object that push gets only when something runs them: what a component %s', (_, code, parts) => {
    const files = {
      'lib/menus.ts': [
        "import { sortBy } from 'lodash'",
        "import { useContextMenu } from 'menus'",
        "import { removeRide } from './rides'",
        "export function sortedMenuOf(ids) { const items = []; for (const id of ids) items.push({ label: 'Remove', onSelect: () => removeRide(id) }); return sortBy(items, 'label') }",
        "export function sortedJobsOf(ids) { const items = []; for (const id of ids) items.push({ label: 'Remove', onSelect: async () => { await removeRide(id) } }); return sortBy(items, 'label') }",
        "export function usePackageMenu(ids) { const items = []; for (const id of ids) items.push({ label: 'Remove', onSelect: () => removeRide(id) }); return useContextMenu(items) }",
        "export function menuOf(ids) { const items = []; for (const id of ids) items.push({ label: 'Remove', onSelect: () => removeRide(id) }); return items }",
        "export function useMenu(ids) { const items = []; for (const id of ids) items.push({ label: 'Remove', onSelect: () => removeRide(id) }); return { items } }"
      ]
    }
    const [inComponent, top] = component('Rides', [
      "import { menuOf, sortedJobsOf, sortedMenuOf, useMenu, usePackageMenu } from '@/lib/menus'",
      `export function Rides({ ids }) { const [items, setItems] = useState([]); ${code} }`
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files, ...inComponent }, top).parts).toEqual(parts)
  })

  it.each([
    ['in a for loop', 'for (const id of ids) { requests.push(removeRide(id)) } await Promise.all(requests)', ['shows Rides', 'does removeRide']],
    ['in forEach', 'ids.forEach((id) => { requests.push(removeRide(id)) }); await Promise.all(requests)', ['shows Rides', 'does removeRide']],
    ['as a list', 'requests.push(...ids.map((id) => removeRide(id))); await Promise.all(requests)', ['shows Rides', 'does removeRide']],
    ['for a function of the project', 'for (const id of ids) requests.push(removeRide(id)); await all(requests)', ['shows Rides', 'does removeRide']],
    ['for a package', 'for (const id of ids) requests.push(removeRide(id)); await pSettle(requests)', ['shows Rides', 'does removeRide']],
    ['as functions that limit gets', 'for (const id of ids) requests.push(() => removeRide(id)); await Promise.all(requests.map((task) => limit(task)))', ['shows Rides', 'does removeRide']],
    ['in a callback for a package','for (const id of ids) requests.push(retry(() => removeRide(id))); await pSettle(requests)', ['shows Rides', 'does removeRide']],
    ['as a text in a form for a package', "const data = new FormData(); data.set('day', formatDate(ids[0])); await axios.post('/api/rides', data)", ['shows Rides', 'does removeAll']],
    ['as a text in a form for a function of the project', "const data = new FormData(); data.set('day', formatDate(ids[0])); await createRide(data)", ['shows Rides', 'does createRide']],
    ['as texts for a hook', 'for (const id of ids) requests.push(formatDate(id)); await mutateAsync(requests)', ['shows Rides']],
    ['as texts', "requests.push(...ids.map((id) => formatDate(id))); await navigator.clipboard.writeText(requests.join(', '))", ['shows Rides']]
  ])('has a change whose requests a handler in a component collects %s', (_, code, parts) => {
    const [files, top] = component('Rides', [
      ...RIDES_TOP,
      "import axios from 'axios'",
      "import pLimit from 'p-limit'",
      "import retry from 'p-retry'",
      'const limit = pLimit(3)',
      "import pSettle from 'p-settle'",
      "import { useMutation } from '@tanstack/react-query'",
      "const createRide = (data) => axios.post('/api/rides', data)",
      'const all = (requests) => Promise.all(requests)',
      'export function Rides({ ids }) {',
      '  const { mutateAsync } = useMutation({})',
      `  async function removeAll() { const requests = []; ${code} }`,
      '  return <button onClick={removeAll}>Remove</button>',
      '}'
    ])
    expect(read(['return <Rides ids={params.ids} />'], { ...RIDES, ...files }, top).parts).toEqual(parts)
  })

  it.each(['copyDays', 'copyArrowDays', 'keepDays', 'keepArrowDays', 'keepShort', 'keepFiltered'])(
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
          "export function keepFiltered(dates, city) { localStorage.setItem('days', JSON.stringify({ ...city, days: dates.map(formatDate) })) }"
        ]
      }
      const body = [`return <button onClick={() => ${name}(params.dates)}>Go</button>`]
      expect(read(body, { ...RIDES, ...files }, [`import { ${name} } from '@/lib/days'`]).parts).toEqual([])
    }
  )

  it.each(['formatDate', '(date) => formatDate(date)'])('has no formatter of a list that a package changes for a query: %s', (format) => {
    const top = [...RIDES_TOP, "import { uniq } from 'lodash'", "import { createClient } from '@supabase/supabase-js'", "const supabase = createClient('', '')"]
    const body = [`const { data } = await supabase.from('rides').select().in('day', uniq(params.dates.map(${format})))`, 'return <p>{data.length}</p>']
    expect(read(body, RIDES, top).parts).toEqual([])
  })

  it.each(['removeTasks', 'removeShort', 'removeJobs', 'removeUnique', 'removeNamed', 'removeMixed'])(
    'has a change whose functions a package gets in an object or through another package: %s',
    (name) => {
      const files = {
        'lib/run.ts': [
          "import { run } from 'run-all'",
          "import { uniq } from 'lodash'",
          "import { removeRide } from './rides'",
          'export async function removeTasks(ids) { const options = { tasks: ids.map((id) => () => removeRide(id)) }; await run(options) }',
          'export async function removeShort(ids) { const tasks = ids.map((id) => () => removeRide(id)); const options = { tasks }; await run(options) }',
          'export async function removeJobs(ids) { const options = { jobs: ids.map((id) => ({ start: () => removeRide(id) })) }; await run(options) }',
          'export async function removeUnique(ids) { await run(uniq(ids.map((id) => () => removeRide(id)))) }',
          'const removal = (id) => () => removeRide(id)',
          'export async function removeNamed(ids) { const options = { tasks: ids.map(removal) }; await run(options) }',
          'export async function removeMixed(ids) { const tasks = uniq(ids.map((id) => () => removeRide(id))); await run(tasks) }'
        ]
      }
      const body = [`return <button onClick={() => { ${name}(params.ids); close() }}>Go</button>`]
      expect(read(body, { ...RIDES, ...files }, [`import { ${name} } from '@/lib/run'`]).parts).toEqual([`does ${name}`])
    }
  )

  it('has a function in the objects that a fixed list makes for a hook', () => {
    const files = { 'lib/query.ts': ["import { getRide } from './rides'", 'export const rideQuery = (city) => ({ queryKey: [city], queryFn: () => getRide(city) })'] }
    const top = ["import { useQueries } from '@tanstack/react-query'", "import { rideQuery } from '@/lib/query'", "const CITIES = ['Bern', 'Basel']"]
    const body = ['const rides = useQueries({ queries: CITIES.map((city) => rideQuery(city)) })', 'return <p>{rides.length}</p>']
    expect(read(body, { ...RIDES, ...files }, top).parts).toEqual(['unclear getRide: handed over'])
  })

  it('has a function that a spread brings into an object with a formatted list', () => {
    const top = [...RIDES_TOP, "import { retry } from 'again'"]
    const body = ['const rides = await retry({ ...{ load: getRides }, days: params.dates.map(formatDate) })', 'return <p>{rides.length}</p>']
    expect(read(body, RIDES, top).parts).toContain('reads getRides')
  })

  it('has a function that a package wraps for another package', () => {
    const top = [...RIDES_TOP, "import { retry, wrap } from 'again'"]
    expect(read(['const rides = await retry(wrap(getRides))', 'return <p>{rides.length}</p>'], RIDES, top).parts).toEqual(['reads getRides'])
  })

  it.each([
    ['an arrow function', 'copyLink(params.url); close()', []],
    ['a function with return', 'copyAndReturn(params.url); close()', []],
    ['a function with return await', 'copyAndWait(params.url); close()', []],
    ['forEach', 'copyEach(params.urls); close()', []],
    ['a read that the click waits for', 'await loadKey(params.ready)', ['unclear loadKey: only reads after an event']],
    ['a change', 'removeLater(params.ready); close()', ['does removeLater']],
    ['a read in a list that the function waits for', 'loadEach(params.ready, params.ids); close()', ['unclear loadEach: only reads after an event']]
  ])('has a package in then of a chain that an async function gives back only when the click waits or it changes something: %s', (_, code, parts) => {
    const files = {
      'lib/copy.ts': [
        "import toast from 'react-hot-toast'",
        "import axios from 'axios'",
        "export const copyLink = async (url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied'))",
        "export async function copyAndReturn(url) { return navigator.clipboard.writeText(url).then(() => toast.success('Copied')) }",
        "export async function copyAndWait(url) { return await navigator.clipboard.writeText(url).then(() => toast.success('Copied')) }",
        "export function copyEach(urls) { urls.forEach(async (url) => navigator.clipboard.writeText(url).then(() => toast.success('Copied'))) }",
        "export const loadKey = async (ready) => ready.then(() => axios.get('https://bikes.example.com/key'))",
        "export const removeLater = async (ready) => ready.then(() => axios.delete('https://bikes.example.com/key'))",
        'export async function loadEach(ready, ids) { await Promise.all(ids.map(async (id) => ready.then(() => axios.get(`https://bikes.example.com/${id}`)))) }'
      ]
    }
    const body = [`return <button onClick={async () => { ${code} }}>Go</button>`]
    expect(read(body, files, ["import { copyAndReturn, copyAndWait, copyEach, copyLink, loadEach, loadKey, removeLater } from '@/lib/copy'"]).parts).toEqual(parts)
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
    ['a promise', ['const bike = getBike(1)', 'return <Bike bike={bike} />']]
  ])('goes through %s', (_, body) => {
    expect(gives(body)).toEqual(['getBike gives Bike'])
  })

  it('goes through the entries of a list', () => {
    expect(gives(['const bikes = await getBikes()', 'return bikes.filter(Boolean).map((bike) => <Bike name={bike.name} />)'])).toEqual(['getBikes gives Bike'])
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

  it('does not hide that the function also changes something after a click', () => {
    const body = ['const { mutate } = useMutation({ mutationFn: saveBike })', 'return <button onClick={() => mutate({})}>Save</button>']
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
