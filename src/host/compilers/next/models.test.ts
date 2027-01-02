import { describe, expect, it } from 'vitest'
import { isGraph, type Graph, type ProjectData } from '../../../shared/graph'
import { assemble } from './assemble'

const SCHEMA = {
  'amplify/data/resource.ts': [
    "import { a, defineData } from '@aws-amplify/backend'",
    'const schema = a.schema({',
    '  /** Something to ride. */',
    '  Bike: a.model({ name: a.string().required(), tags: a.string().array(), rides: a.hasMany("Ride", "bikeId") }),',
    '  Ride: a.model({ bikeId: a.id().required(), endedAt: a.datetime() }).authorization((allow) => [allow.owner()]),',
    '  Color: a.enum(["red"])',
    '})'
  ],
  'amplify/backend.ts': [
    'const backend = defineBackend({ data })',
    'const tables = backend.data.resources.tables',
    'const bindings = { BIKE_TABLE: tables.Bike }',
    'for (const [name, table] of Object.entries(bindings)) backend.worker.addEnvironment(name, table.tableName)',
    'const rides = override ?? tables.Ride.tableName',
    "backend.worker.addEnvironment('RIDE_TABLE', rides)"
  ],
  'amplify/db.ts': [
    'export async function getItem(tableName, id) { return client.send(new GetCommand({ TableName: tableName, Key: { id } })) }',
    'export async function queryPage(input) { return client.send(new QueryCommand({ ...input, Limit: 10 })) }',
    'export async function queryAll(input) { return queryPage({ ...input }) }',
    'export async function putItem(tableName, item) { return client.send(new PutCommand({ TableName: tableName, Item: item })) }'
  ]
}

function dataOf(files: Record<string, string[]>): ProjectData {
  const all = Object.entries({ ...SCHEMA, ...files })
  const graph: Graph = assemble(all.map(([path]) => path), all.map(([path, lines]): [string, string] => [path, lines.join('\n')]), '{}')
  expect(isGraph(graph)).toBe(true)
  return graph.data!
}

const IMPORT = "import { getItem, putItem, queryAll } from './db'"
const TABLE = ['const table = {', "  get bikes() { return needed('BIKE_TABLE') },", "  rides: needed('RIDE_TABLE')", '}']
const usesIn = (...lines: string[]): string[] =>
  dataOf({ 'amplify/worker.ts': [IMPORT, ...TABLE, ...lines] })
    .uses.filter(({ from }) => from.startsWith('fn:amplify/worker.ts'))
    .map(({ from, kind, model }) => `${from.split(':').at(-2)} ${kind} ${model}`)

describe('the models of AWS Amplify', () => {
  it('have their fields, what they say, and what they lead to', () => {
    const { models } = dataOf({})
    expect(models.map(({ name }) => name)).toEqual(['Bike', 'Ride'])
    expect(models[0]).toEqual({
      name: 'Bike',
      file: 'amplify/data/resource.ts',
      line: 4,
      doc: 'Something to ride.',
      fields: [
        { name: 'name', type: 'string', required: true, to: null },
        { name: 'tags', type: 'string[]', required: false, to: null },
        { name: 'rides', type: 'Ride[]', required: false, to: 'Ride' }
      ]
    })
    expect(models[1]!.fields[0]).toEqual({ name: 'bikeId', type: 'id', required: true, to: 'Bike' })
  })

  it('are found where they have a constant of their own, also in another file', () => {
    const { models, uses } = dataOf({
      'amplify/data/resource.ts': [
        "import { batteryModel } from './battery'",
        "import { rideModels } from './rides'",
        '/** Something to ride. */',
        'const Bike = a.model({ name: a.string() })',
        'const schema = a.schema({',
        '  Bike,',
        '  /** Runs empty. */',
        '  Battery: batteryModel.authorization((allow) => [allow.owner()]),',
        '  ...rideModels,',
        '  Color,',
        '  ...others',
        '})'
      ],
      'amplify/data/battery.ts': ['export const batteryModel = a.model({ bikeId: a.id() })'],
      'amplify/data/rides.ts': ['const stops = { Stop: a.model({ rideId: a.id() }) }', 'export const rideModels = {', '  ...stops,', '  Ride: a.model({ bikeId: a.id() })', '}'],
      'amplify/worker.ts': ['export async function list() { return client.models.Ride.list() }']
    })
    expect(models.map(({ name, file, line, doc }) => [name, file, line, doc])).toEqual([
      ['Battery', 'amplify/data/battery.ts', 1, 'Runs empty.'],
      ['Bike', 'amplify/data/resource.ts', 4, 'Something to ride.'],
      ['Ride', 'amplify/data/rides.ts', 4, null],
      ['Stop', 'amplify/data/rides.ts', 1, null]
    ])
    expect(models[2]!.fields).toEqual([{ name: 'bikeId', type: 'id', required: false, to: 'Bike' }])
    expect(uses.map(({ model }) => model)).toEqual(['Ride'])
  })

  it('are read and changed through helpers, settings and lists of tables', () => {
    expect(usesIn('async function load(id) { return getItem(table.bikes, id) }')).toEqual(['load reads Bike'])
    expect(usesIn('async function save(ride) { await putItem(table.rides, ride) }')).toEqual(['save changes Ride'])
    expect(usesIn("async function save(ride) { const name = needed('RIDE_TABLE'); await putItem(name, ride) }")).toEqual(['save changes Ride'])
  })

  it('are found through a constant directly in a case, which wins over one further out', () => {
    expect(
      usesIn(
        "const name = needed('RIDE_TABLE')",
        'async function load(kind, id) {',
        '  switch (kind) {',
        "    case 'bike':",
        "      const name = needed('BIKE_TABLE')",
        '      return getItem(name, id)',
        '  }',
        '}'
      )
    ).toEqual(['load reads Bike'])
  })

  it('are found through a helper of a helper that gets a whole request', () => {
    expect(usesIn('async function list() { const input = { TableName: table.rides }; return queryAll({ ...input, Limit: 5 }) }')).toEqual([
      'list reads Ride'
    ])
  })

  it('are read and changed with the client of Amplify', () => {
    expect(usesIn('async function run() {', '  await client.models.Bike.list()', '  await client.models.Ride.create({})', '  client.models.Car.list()', '}')).toEqual([
      'run reads Bike',
      'run changes Ride'
    ])
  })

  it('are found when the backend names their table in brackets', () => {
    const { uses } = dataOf({
      'amplify/backend.ts': [
        'const backend = defineBackend({ data })',
        "backend.worker.addEnvironment('BIKE_TABLE', backend.data.resources.tables['Bike'].tableName)"
      ],
      'amplify/worker.ts': [IMPORT, "async function load(id) { return getItem(needed('BIKE_TABLE'), id) }"]
    })
    expect(uses.map(({ from, kind, model }) => `${from} ${kind} ${model}`)).toEqual(['fn:amplify/worker.ts::load:0 reads Bike'])
  })

  describe('in the handler of a cloud function', () => {
    const inHandler = (...lines: string[]): string[] =>
      dataOf({ 'amplify/worker.ts': [IMPORT, ...TABLE, 'export const handler = async (event) => {', ...lines, '}'] })
        .uses.filter(({ from }) => from === 'fn:amplify/worker.ts::handler:0')
        .map(({ kind, model, actions }) => `${kind} ${model} for ${actions?.join(', ') ?? 'all'}`)
        .sort()

    it('have the actions that they are used for', () => {
      expect(
        inHandler(
          '  switch (event.action) {',
          "    case 'bike': return getItem(table.bikes, event.id)",
          "    case 'addRide':",
          "    case 'saveRide': { await putItem(table.rides, event.ride); break }",
          '    default: return queryAll({ TableName: table.rides })',
          '  }'
        )
      ).toEqual(['changes Ride for addRide, saveRide', 'reads Bike for bike', 'reads Ride for all'])
      expect(
        inHandler(
          "  if (event.action === 'bike') { return getItem(table.bikes, event.id) } else { await putItem(table.rides, event.ride) }",
          '  return client.models.Bike.delete(event)'
        )
      ).toEqual(['changes Bike for all', 'changes Ride for all', 'reads Bike for bike'])
      expect(
        inHandler(
          '  switch (event.action) {',
          "    case 'addRide':",
          "    case 'saveRide':",
          '      await putItem(table.rides, event.ride)',
          "      if (event.action === 'addRide') await putItem(table.bikes, event.bike)",
          '      return null',
          '  }'
        )
      ).toEqual(['changes Bike for addRide', 'changes Ride for addRide, saveRide'])
    })

    it('keep the actions of cases that go on into the next one, and of one line', () => {
      expect(
        inHandler(
          '  switch (event.action) {',
          "    case 'save': await putItem(table.bikes, event.bike)",
          "    case 'load': return getItem(table.bikes, event.id)",
          "    case 'ride': return getItem(table.rides, event.id); case 'last': return getItem(table.rides, 'last')",
          '  }'
        )
      ).toEqual(['changes Bike for save', 'reads Bike for load, save', 'reads Ride for last, ride'])
    })

    it.each([
      ['try { return getItem(table.bikes, event.id) } catch { return null }', 'ride'],
      ['try { await getItem(table.bikes, event.id) } finally { return null }', 'ride'],
      ['if (event.id) { return getItem(table.bikes, event.id) } else { throw new Error() }', 'ride'],
      ['try { return getItem(table.bikes, event.id) } catch { console.error(event) }', 'bike, ride'],
      ['if (event.id) { return getItem(table.bikes, event.id) }', 'bike, ride']
    ])('know whether a case goes on after `%s`', (code, actions) => {
      const ride = "    case 'ride': return putItem(table.rides, event.ride)"
      expect(inHandler('  switch (event.action) {', `    case 'bike': ${code}`, ride, '  }')).toEqual([`changes Ride for ${actions}`, 'reads Bike for bike'])
    })

    it('have no actions when it is not clear what the action is', () => {
      const ride = "    case 'ride': return getItem(table.rides, event.id)"
      expect(inHandler('  switch (event.size) {', ride, '  }')).toEqual(['reads Ride for all'])
      expect(inHandler("  if (event.item.type === 'bike') await putItem(table.bikes, event.item)", '  switch (event.action) {', ride, '  }')).toEqual([
        'changes Bike for all',
        'reads Ride for all'
      ])
      // The action can have another name, and then an `if` inside its case is about something else. Both texts count.
      const named = '  const { action: name, bike } = event'
      const inCase = ['      await putItem(table.bikes, bike)', "      if (bike.type === 'electric') await putItem(table.rides, bike.ride)"]
      const both = ['changes Bike for all', 'changes Ride for addBike, electric']
      expect(inHandler(named, '  switch (name) {', "    case 'addBike':", ...inCase, '  }')).toEqual(both)
      expect(inHandler(named, "  if (name === 'addBike') {", ...inCase, '  }')).toEqual(both)
    })

    it('keep the action around a case that looks at something else', () => {
      expect(
        inHandler(
          '  switch (event.action) {',
          "    case 'addRide':",
          '      switch (event.size) {',
          "        case 'big': if (event.action === 'addRide') await putItem(table.rides, event.ride)",
          '      }',
          '  }'
        )
      ).toEqual(['changes Ride for addRide'])
      expect(
        inHandler(
          '  switch (event.action) {',
          "    case 'addRide':",
          "    case 'saveRide':",
          "      if (event.ride.status === 'open') {",
          "        if (event.action === 'addRide') await putItem(table.rides, event.ride)",
          '      }',
          '  }'
        )
      ).toEqual(['changes Ride for addRide'])
    })

    it.each([
      [
        "if (event.action === 'addRide') { await putItem(table.rides, event.ride) } else { await putItem(table.bikes, event.bike) }",
        'saveRide'
      ],
      ["if (event.action === 'addRide') return putItem(table.rides, event.ride); await putItem(table.bikes, event.bike)", 'saveRide'],
      ["if (event.action === 'addRide') await putItem(table.rides, event.ride); await putItem(table.bikes, event.bike)", 'addRide, saveRide'],
      [
        "if (event.action === 'addRide') { await putItem(table.rides, event.ride) } else { return null } await putItem(table.bikes, event.bike)",
        'addRide'
      ],
      [
        "switch (event.size) { default: if (event.action === 'addRide') return putItem(table.rides, event.ride); await putItem(table.bikes, event.bike) }",
        'saveRide'
      ],
      [
        "if (!event.ride) { return null } else if (event.action === 'addRide') { return putItem(table.rides, event.ride) } await putItem(table.bikes, event.bike)",
        'saveRide'
      ],
      [
        "if (event.action === 'addRide') { await putItem(table.rides, event.ride) } else { if (event.action === 'saveRide') return null } await putItem(table.bikes, event.bike)",
        'addRide'
      ],
      [
        "try { if (event.action === 'addRide') return putItem(table.rides, event.ride) } catch (error) { throw error } await putItem(table.bikes, event.bike)",
        'saveRide'
      ],
      [
        "try { if (event.action === 'addRide') return putItem(table.rides, event.ride) } catch (error) { console.error(error) } await putItem(table.bikes, event.bike)",
        'addRide, saveRide'
      ],
      [
        "try { console.log(event.ride) } finally { if (event.action === 'addRide') return putItem(table.rides, event.ride) } await putItem(table.bikes, event.bike)",
        'saveRide'
      ],
      [
        "try { if (event.action === 'addRide') return putItem(table.rides, event.ride) } finally { console.log(event.ride) } await putItem(table.bikes, event.bike)",
        'saveRide'
      ],
      [
        "if (event.ride) { if (event.action === 'addRide') return putItem(table.rides, event.ride); console.log(event.ride) } else { return null } await putItem(table.bikes, event.bike)",
        'saveRide'
      ]
    ])('know which actions are left after an `if` in `%s`', (code, actions) => {
      expect(inHandler('  switch (event.action) {', "    case 'addRide':", "    case 'saveRide':", `      ${code}`, '      return null', '  }')).toEqual([
        `changes Bike for ${actions}`,
        'changes Ride for addRide'
      ])
    })

    it('know which actions are left after each `else if`', () => {
      expect(
        inHandler(
          '  switch (event.action) {',
          "    case 'addRide':",
          "    case 'saveRide':",
          "    case 'removeRide':",
          "      if (event.action === 'addRide') {",
          '        return putItem(table.rides, event.ride)',
          "      } else if (event.action === 'saveRide') {",
          '        return getItem(table.rides, event.id)',
          '      }',
          '      await putItem(table.bikes, event.bike)',
          '  }'
        )
      ).toEqual(['changes Bike for removeRide', 'changes Ride for addRide', 'reads Ride for saveRide'])
    })

    it('keep the action inside a check of something else', () => {
      const cases = [
        '    switch (event.action) {',
        "      case 'list': return getItem(table.rides, event.id)",
        "      case 'save': return putItem(table.rides, event.ride)",
        '    }'
      ]
      expect(inHandler('  switch (event.entity) {', "    case 'ride':", ...cases, '  }')).toEqual([
        'changes Ride for ride, save',
        'reads Ride for list, ride'
      ])
      expect(inHandler("  if (typeof event.action === 'string') {", ...cases, '  }')).toEqual([
        'changes Ride for save, string',
        'reads Ride for list, string'
      ])
      // A number or an enum is no name of an action.
      for (const check of ['  switch (event.version) { case 2:', '  switch (event.entity) { case Entity.Ride:']) {
        expect(inHandler(check, ...cases, '  }')).toEqual(['changes Ride for save', 'reads Ride for list'])
      }
    })
  })

  it('come with what a handler calls only for some actions', () => {
    const { calls } = dataOf({
      'amplify/log.ts': ['export function note() {}', 'export function writeLog() {}', 'export function respond() {}'],
      'amplify/worker.ts': [
        "import * as logs from './log'",
        "import { respond } from './log'",
        'export const handler = async (event) => {',
        '  switch (event.action) {',
        "    case 'bike': return respond(200)",
        "    case 'addRide': logs.note(event); return respond(200)",
        "    case 'removeRide': await logs.writeLog(event); logs.note(event)",
        '  }',
        '  return respond(500)',
        '}'
      ]
    })
    const from = 'fn:amplify/worker.ts::handler:0'
    expect(calls).toEqual([
      { from, to: 'fn:amplify/log.ts::note:0', actions: ['addRide', 'removeRide'] },
      { from, to: 'fn:amplify/log.ts::writeLog:0', actions: ['removeRide'] }
    ])
  })

  it('have no actions in an endpoint of `pages/api`, because a request to it names none', () => {
    const { uses } = dataOf({
      'pages/api/rides.ts': [
        'export default async function handler(req, res) {',
        '  switch (req.body.action) {',
        "    case 'cancel': return res.json(await client.models.Ride.update(req.body.ride))",
        '  }',
        '}'
      ]
    })
    expect(uses).toEqual([{ from: 'fn:pages/api/rides.ts::handler:0', model: 'Ride', kind: 'changes', line: 3 }])
  })

  it('have no use where the table is not clear', () => {
    expect(
      usesIn(
        'async function load(id, name) {',
        '  let other = table.bikes',
        '  await getItem(name, id)',
        '  await getItem(other, id)',
        "  await getItem('bikes', id)",
        '  await getItem(table.cars, id)',
        '}'
      )
    ).toEqual([])
  })

  it('are the same when the files come in another order', () => {
    const worker = { 'amplify/worker.ts': [IMPORT, ...TABLE, 'async function load(id) { return getItem(table.bikes, id) }'] }
    const all = { ...SCHEMA, ...worker }
    const turned = Object.entries(all).reverse()
    const graph = assemble(turned.map(([path]) => path), turned.map(([path, lines]): [string, string] => [path, lines.join('\n')]), '{}')
    expect(graph.data).toEqual(dataOf(worker))
  })
})

it('is missing for a project without models', () => {
  expect(assemble(['app/page.tsx'], [['app/page.tsx', 'export default function Page() { return null }']], '{}').data).toBeUndefined()
})
