import { describe, expect, it } from 'vitest'
import { isGraph, type Graph } from '../../../shared/graph'
import { assemble } from './assemble'

function graphOf(files: Record<string, string[]>): Graph {
  const sources = Object.entries(files).map(([path, lines]): [string, string] => [path, lines.join('\n')])
  const graph = assemble(Object.keys(files), sources, '{}')
  expect(isGraph(graph)).toBe(true)
  return graph
}

/** Each way to code that runs somewhere else, as `function kind what -> file function`. */
const waysOf = ({ nodes }: Graph): string[] =>
  nodes
    .flatMap(({ label, code }) =>
      (code?.uses ?? [])
        .filter(({ kind }) => kind === 'requests' || kind === 'starts')
        .map(({ kind, text, to }) => {
          const target = nodes.find(({ id }) => id === to)!
          return `${label} ${kind} ${text} -> ${target.file} ${target.label}`
        })
    )
    .sort()

const handler = (...methods: string[]): string[] => methods.map((name) => `export async function ${name}() {}`)
const API = {
  'app/api/bikes/route.ts': handler('GET', 'POST'),
  'app/api/bikes/[id]/route.ts': handler('GET', 'DELETE'),
  'app/api/bikes/new/route.ts': handler('GET')
}
const calling = (...lines: string[]): string[] =>
  waysOf(graphOf({ ...API, 'lib/call.ts': ['export async function call(id, query, method) {', ...lines, '}'] }))

describe('requests to endpoints', () => {
  it('finds the function for the address and the method', () => {
    expect(calling("await fetch('/api/bikes')", "await fetch('/api/bikes', { method: 'POST' })")).toEqual([
      'call requests GET /api/bikes -> app/api/bikes/route.ts GET',
      'call requests POST /api/bikes -> app/api/bikes/route.ts POST'
    ])
  })

  it('reads addresses with parts that are only known later', () => {
    expect(calling("await apiFetch(`/api/bikes/${id}`, { method: 'DELETE' })", 'await fetch(`/api/bikes${query}`)')).toEqual([
      'call requests DELETE /api/bikes/[id] -> app/api/bikes/[id]/route.ts DELETE',
      'call requests GET /api/bikes -> app/api/bikes/route.ts GET'
    ])
  })

  it('prefers a fixed name, and follows a constant', () => {
    expect(calling("const url = '/api/bikes/new?from=list'", 'await fetch(url)')).toEqual([
      'call requests GET /api/bikes/new -> app/api/bikes/new/route.ts GET'
    ])
  })

  it('prefers a fixed name also with a query behind it', () => {
    expect(calling('await fetch(`/api/bikes/new${query}`)', 'await fetch(`/api/bikes/${id}${query}`)')).toEqual([
      'call requests GET /api/bikes/[id] -> app/api/bikes/[id]/route.ts GET',
      'call requests GET /api/bikes/new -> app/api/bikes/new/route.ts GET'
    ])
  })

  it('reads options that have a name', () => {
    expect(calling("const init = { method: 'POST', body: query }", "await fetch('/api/bikes', init)")).toEqual([
      'call requests POST /api/bikes -> app/api/bikes/route.ts POST'
    ])
    expect(calling("await fetch('/api/bikes', { cache: 'no-store' })", "useSWR('/api/bikes', load)")).toEqual([
      'call requests GET /api/bikes -> app/api/bikes/route.ts GET',
      'call requests GET /api/bikes -> app/api/bikes/route.ts GET'
    ])
  })

  it('follows the methods of axios', () => {
    expect(calling("await axios.get('/api/bikes', query)", "await axios.post('/api/bikes', query)", "cache.get('/api/bikes')")).toEqual([
      'call requests GET /api/bikes -> app/api/bikes/route.ts GET',
      'call requests POST /api/bikes -> app/api/bikes/route.ts POST'
    ])
  })

  it('finds the one function of an endpoint in pages/api', () => {
    const files = {
      'pages/api/hello.ts': ['export default function hello(req, res) {}'],
      'pages/api/save.ts': ['const save = async (req, res) => {}', 'export default save'],
      'pages/api/list.ts': ['export default async (req, res) => {}'],
      'lib/call.ts': [
        'export async function call(init) {',
        "  await fetch('/api/hello')",
        "  await fetch('/api/save', { method: 'POST' })",
        "  await fetch('/api/list', init)",
        '}'
      ]
    }
    expect(waysOf(graphOf(files))).toEqual([
      'call requests /api/list -> pages/api/list.ts default',
      'call requests GET /api/hello -> pages/api/hello.ts hello',
      'call requests POST /api/save -> pages/api/save.ts save'
    ])
  })

  it('finds the function of an endpoint that is wrapped, renamed or in another file', () => {
    const auth = "import { withAuth, withLog } from '@/lib/auth'"
    const files = {
      'pages/api/save.ts': [auth, 'async function handler(req, res) {}', 'export default withLog(withAuth(handler))'],
      'pages/api/load.ts': [auth, 'export default withAuth(async function load(req, res) {})'],
      'app/api/bikes/route.ts': [
        auth,
        "import { change } from '../../../lib/change'",
        'const list = async () => {}',
        'async function add() {}',
        'const remove = withAuth(change)',
        'export const GET = withAuth(list)',
        'export { add as POST }',
        "export { change as PUT } from '../../../lib/change'",
        'export const DELETE = withLog(remove)'
      ],
      'lib/change.ts': ['export async function change() {}'],
      'lib/call.ts': [
        'export async function call() {',
        "  await fetch('/api/save')",
        "  await fetch('/api/load')",
        ...['GET', 'POST', 'PUT', 'DELETE'].map((method) => `  await fetch('/api/bikes', { method: '${method}' })`),
        '}'
      ]
    }
    expect(waysOf(graphOf(files))).toEqual([
      'call requests DELETE /api/bikes -> lib/change.ts change',
      'call requests GET /api/bikes -> app/api/bikes/route.ts list',
      'call requests GET /api/load -> pages/api/load.ts load',
      'call requests GET /api/save -> pages/api/save.ts handler',
      'call requests POST /api/bikes -> app/api/bikes/route.ts add',
      'call requests PUT /api/bikes -> lib/change.ts change'
    ])
  })

  it('takes no request with unclear options for a GET', () => {
    expect(
      calling(
        "await fetch('/api/bikes', query)",
        "await fetch('/api/bikes', { ...query })",
        "await fetch('/api/bikes', { method: 'POST', ...query })",
        "const later = { body: query }",
        "later.method = 'POST'",
        "await fetch('/api/bikes', later)",
        "await apiRequest('/api/bikes', 'POST', { name: query })",
        "useSWRMutation('/api/bikes', save)",
        "useSWRMutation('/api/bikes', save, { revalidate: false })"
      )
    ).toEqual([])
  })

  it('takes the method of a helper from the request inside it', () => {
    const asking = (helper: string, ...calls: string[]): string[] =>
      waysOf(
        graphOf({
          ...API,
          'lib/http.ts': [
            `export const askRequest = ${helper}`,
            "export function sendRequest(url, init) { return fetch(url, { ...init, credentials: 'include' }) }",
            "export function passRequest(url, method = 'GET', options) { return fetch(url, { ...options, method }) }",
            'function getRequestHeaders() { return {} }',
            "function fetchToken() { return fetch('/api/token', { method: 'POST' }) }",
            "function fetchNewToken() { return fetch(`${process.env.NEXT_PUBLIC_API_URL}/token`, { method: 'POST' }) }"
          ],
          'lib/call.ts': ["import { askRequest } from './http'", 'export async function call(name, bike) {', ...calls, '}']
        })
      )
        .filter((way) => way.startsWith('call'))
        .map((way) => way.split(' ')[2]!)
    const body = "method: 'POST', body: JSON.stringify(body)"
    // Its own method counts, whatever it is called with.
    for (const helper of [
      `(url, body) => fetch(url, { ${body} })`,
      "async (url, body) => { await fetch('/api/token'); return fetch(url, { ...(body ? { body } : {}), method: 'POST' }) }",
      '(url, body) => axios.post(url, body)',
      `(url, body) => sendRequest(url, { ${body} })`
    ]) {
      expect(asking(helper, "askRequest('/api/bikes', { name })"), helper).toEqual(['POST'])
      expect(asking(helper, "askRequest('/api/bikes')"), helper).toEqual(['POST'])
      expect(asking(helper, "askRequest('/api/bikes', bike)"), helper).toEqual(['POST'])
    }
    // One that hands its options on is a GET without a method.
    for (const helper of [
      '(url, options) => fetch(url, options)',
      '(url, { headers, ...others } = {}) => fetch(url, { ...others, headers })',
      '(url, options) => { const { headers, ...others } = options ?? {}; return fetch(url, { ...others, headers }) }',
      '(url, options = {}) => sendRequest(url, { ...options, headers: {} })',
      "(url, { method = 'GET', body } = {}) => fetch(url, { method, body })",
      "(url, options) => fetch(url, { method: options?.method ?? 'GET' })"
    ]) {
      expect(asking(helper, "askRequest('/api/bikes')", "askRequest('/api/bikes', { method: 'POST' })"), helper).toEqual(['GET', 'POST'])
      expect(asking(helper, "askRequest('/api/bikes', { cache: 'no-store' })"), helper).toEqual(['GET'])
      expect(asking(helper, "askRequest('/api/bikes', bike)"), helper).toEqual([])
    }
    expect(asking("(url, method = 'POST') => fetch(url, { method })", "askRequest('/api/bikes')")).toEqual(['POST'])
    // Only the argument that the helper takes its method from counts.
    for (const helper of [
      "(url, method = 'GET', body) => fetch(url, { method, body: JSON.stringify(body) })",
      '(url, method, body) => fetch(url, { method, body })'
    ]) {
      expect(asking(helper, "askRequest('/api/bikes', 'POST', { name })", "askRequest('/api/bikes', bike, { name })"), helper).toEqual(['POST'])
    }
    const withToken = '(url, options, token) => fetch(url, { ...options, headers: { Authorization: token } })'
    expect(asking(withToken, "askRequest('/api/bikes', { cache: 'no-store' }, bike)")).toEqual(['GET'])
    expect(asking(withToken, "askRequest('/api/bikes', {}, 3)")).toEqual(['GET'])
    const withData = '(url, data, options) => fetch(url, { body: JSON.stringify(data), ...options })'
    expect(asking(withData, "askRequest('/api/bikes', { name }, { method: 'POST' })")).toEqual(['POST'])
    expect(asking(withData, "askRequest('/api/bikes', bike)")).toEqual(['GET'])
    expect(asking("(url, body) => passRequest(url, 'POST', { body })", "askRequest('/api/bikes', { name })")).toEqual(['POST'])
    // A call of itself, or of a function that sends nothing for it, changes no method.
    for (const helper of [
      'async (url, options = {}, retries = 3) => { try { return await fetch(url, options) } catch { return askRequest(url, options, retries - 1) } }',
      'async (url, options) => { await getRequestHeaders(); return fetch(url, options) }',
      'async (url, options) => { await fetchToken(); return fetch(url, options) }',
      'async (url, options) => { await fetchNewToken(); return fetch(url, options) }',
      "async (url, options) => { await fetch(`${process.env.NEXT_PUBLIC_API_URL}/token`, { method: 'POST' }); return fetch(url, options) }"
    ]) {
      expect(asking(helper, "askRequest('/api/bikes')", "askRequest('/api/bikes', { method: 'POST' })"), helper).toEqual(['GET', 'POST'])
    }
    expect(asking('(url) => getRequestHeaders()', "askRequest('/api/bikes')")).toEqual([])
    // It is not clear which method these have.
    for (const helper of [
      "(url, body) => fetch(url, { method: body ? 'POST' : 'GET' })",
      '(url, body) => fetch(url, optionsFor(body))',
      "(url, body) => { const all = [url, { method: 'POST', body }]; return fetch(...all) }",
      "(url, body) => body ? fetch(url, { method: 'POST' }) : fetch(url)",
      "(url, options = { method: 'POST' }) => fetch(url, options)",
      '(...args) => fetch(...args)',
      '(url, ...others) => fetch(url, ...others)'
    ]) {
      expect(asking(helper, "askRequest('/api/bikes', { name })", "askRequest('/api/bikes')"), helper).toEqual([])
      // A method that stands in the call still counts.
      expect(asking(helper, "askRequest('/api/bikes', { method: 'POST' })"), helper).toEqual(['POST'])
    }
  })

  it('reads a helper that gets a new token through another one', () => {
    const files = {
      ...API,
      'lib/a.ts': ["import { request } from './http'", "export const listBikes = () => request('/api/bikes')"],
      'lib/b.ts': ["import { postRequest } from './http'", "export const addBike = (name) => postRequest('/api/bikes', { name })"],
      'lib/http.ts': [
        'export async function request(url, options) {',
        '  const response = await fetch(url, options)',
        "  if (response.status === 401) await postRequest('/api/auth/refresh')",
        '  return response',
        '}',
        "export function postRequest(url, body) { return request(url, { method: 'POST', body }) }"
      ]
    }
    const ways = [
      'addBike requests POST /api/bikes -> app/api/bikes/route.ts POST',
      'listBikes requests GET /api/bikes -> app/api/bikes/route.ts GET'
    ]
    expect(waysOf(graphOf(files))).toEqual(ways)
    expect(waysOf(graphOf(Object.fromEntries(Object.entries(files).reverse())))).toEqual(ways)
  })

  it('takes no method for a function that is not in the project and not known', () => {
    expect(calling("await sendRequest('/api/bikes', { name: query })", "await sendRequest('/api/bikes')")).toEqual([])
  })

  it('reads a file with a very long sum', () => {
    const sum = Array<string>(20000).fill('1').join(' + ')
    expect(calling("await fetch('/api/bikes')", `return ${sum}`)).toEqual(['call requests GET /api/bikes -> app/api/bikes/route.ts GET'])
  })

  it('does not take a name from a pattern for a constant with the same name', () => {
    const lines = ["export function first() { const url = '/api/bikes'; return url }", 'export const second = ({ url }) => fetch(url)']
    expect(waysOf(graphOf({ ...API, 'lib/call.ts': lines }))).toEqual([])
    expect(waysOf(graphOf({ ...API, 'lib/call.ts': lines.reverse() }))).toEqual([])
  })

  it('needs the base path of the project', () => {
    const config = { 'next.config.js': ["module.exports = { basePath: '/shop' }"] }
    const waysTo = (address: string): string[] =>
      waysOf(graphOf({ ...API, ...config, 'lib/call.ts': [`export const call = () => fetch('${address}')`] }))
    expect(waysTo('/shop/api/bikes')).toEqual(['call requests GET /api/bikes -> app/api/bikes/route.ts GET'])
    expect(waysTo('/api/bikes')).toEqual([])
  })

  it('looks a name up where it is used', () => {
    const lines = [
      "export function listBikes() { const url = '/api/bikes'; return fetch(url) }",
      "export function addBike() { const url = '/api/bikes'; const options = { method: 'POST' }; return fetch(url, options) }",
      'export function request(url, options) { return fetch(url, options) }',
      'export function all(urls) { for (const url of urls) fetch(url) }',
      "const url = '/api/bikes/new'"
    ]
    expect(waysOf(graphOf({ ...API, 'lib/call.ts': lines }))).toEqual([
      'addBike requests POST /api/bikes -> app/api/bikes/route.ts POST',
      'listBikes requests GET /api/bikes -> app/api/bikes/route.ts GET'
    ])
  })

  it('links nothing that is not clear', () => {
    expect(
      calling(
        "await fetch('/api/bikes', { method })",
        "await fetch('https://example.com/api/bikes')",
        "await fetch('/api/cars')",
        "await fetch('/api/bikes', { method: 'PUT' })",
        "open('/api/bikes')",
        'await fetch(query)'
      )
    ).toEqual([])
  })
})

describe('cloud functions and queues of AWS Amplify', () => {
  const AMPLIFY = {
    'amplify/functions/data/resource.ts': ["export const data = defineFunction({ name: 'data', entry: './handler.ts' })"],
    'amplify/functions/data/handler.ts': [
      'export const handler = async (event) => {',
      '  switch (event.action) {',
      "    case 'move': return move(event)",
      "    case 'list': return list(event)",
      '  }',
      '}',
      'async function move(event) {',
      '  const url = process.env.MOVE_QUEUE_URL',
      '  await sqs.send(new SendMessageCommand({ QueueUrl: url }))',
      '}',
      'async function list(event) {}'
    ],
    'amplify/functions/mover/resource.ts': ["export const mover = defineFunction({ name: 'mover' })"],
    'amplify/functions/mover/handler.ts': ['export const handler = async (event) => {}'],
    'amplify/backend.ts': [
      "import { data } from './functions/data/resource'",
      "import { mover } from './functions/mover/resource'",
      'const backend = defineBackend({ data, mover })',
      "const moves = new Queue(stack, 'moves')",
      "backend.data.addEnvironment('MOVE_QUEUE_URL', moves.queueUrl)",
      'backend.mover.resources.lambda.addEventSource(new SqsEventSource(moves))',
      'backend.addOutput({ custom: { dataFunctionName: backend.data.resources.lambda.functionName } })'
    ],
    'lib/data.ts': [
      'async function invoke(payload) {',
      '  return client.send(new InvokeCommand({ FunctionName: outputs.custom.dataFunctionName, Payload: payload }))',
      '}',
      "export async function startMove() { return invoke({ action: 'move' }) }",
      "export async function listAll() { return invoke({ action: 'list' }) }"
    ]
  }
  const WAYS = [
    'listAll requests list -> amplify/functions/data/handler.ts list',
    'move starts handler -> amplify/functions/mover/handler.ts handler',
    'startMove requests move -> amplify/functions/data/handler.ts move'
  ]

  it('finds the function for an action, and who takes the jobs of a queue', () => {
    expect(waysOf(graphOf(AMPLIFY))).toEqual(WAYS)
  })

  it('finds a queue whose address is in a constant of the file', () => {
    const [first, second, third, fourth, fifth, sixth, seventh, , ...others] = AMPLIFY['amplify/functions/data/handler.ts']
    const waysWith = (...above: string[]): string[] =>
      waysOf(
        graphOf({
          ...AMPLIFY,
          'amplify/functions/data/handler.ts': [...above, first!, second!, third!, fourth!, fifth!, sixth!, seventh!, ...others],
          'amplify/backend.ts': [...AMPLIFY['amplify/backend.ts'], "backend.data.addEnvironment('OTHER_QUEUE_URL', others.queueUrl)"]
        })
      )
    const url = 'const url = process.env.MOVE_QUEUE_URL'
    expect(waysWith(url)).toEqual(WAYS)
    // With two queues it is not clear which one is meant.
    expect(waysWith(url, 'const other = process.env.OTHER_QUEUE_URL')).toEqual(WAYS.filter((way) => !way.includes('starts')))
  })

  it('asks the whole handler for a call that does not show its action, also when another one does', () => {
    const asking = ['export async function save(bike) {', "  const input = { action: 'save', bike }", '  return invoke(input)', '}']
    expect(waysOf(graphOf({ ...AMPLIFY, 'lib/data.ts': [...AMPLIFY['lib/data.ts'], ...asking] }))).toEqual(
      [...WAYS, 'save requests handler -> amplify/functions/data/handler.ts handler'].sort()
    )
  })

  it('leaves a job with a call that does not wait', () => {
    const sendWith = (type: string, payload: string): string[] => {
      const options = `FunctionName: outputs.custom.dataFunctionName, InvocationType: ${type}, Payload: ${payload}`
      const code = ['async function invoke(payload) {', `  return client.send(new InvokeCommand({ ${options} }))`, '}']
      const asking = payload === 'payload' ? ["export async function startMove() { return invoke({ action: 'move' }) }"] : []
      return waysOf(graphOf({ ...AMPLIFY, 'lib/data.ts': [...code, ...asking] })).filter((way) => !way.startsWith('move '))
    }
    const file = 'amplify/functions/data/handler.ts'
    expect(sendWith("'Event'", 'payload')).toEqual([`startMove starts move -> ${file} move`])
    expect(sendWith('InvocationType.Event', "JSON.stringify({ action: 'list' })")).toEqual([`invoke starts list -> ${file} list`])
    expect(sendWith("'Event'", 'null')).toEqual([`invoke starts handler -> ${file} handler`])
    expect(sendWith("'RequestResponse'", 'null')).toEqual([`invoke requests handler -> ${file} handler`])
  })

  it('takes an action that the handler has no case for as a request without an action', () => {
    const file = 'amplify/functions/data/handler.ts'
    const code = [
      'export const handler = async (event) => respond(200, await charge(event))',
      'function respond(status, body) {}',
      'async function charge(event) {}'
    ]
    const options = "FunctionName: outputs.custom.dataFunctionName, Payload: JSON.stringify({ type: 'card' })"
    for (const asking of [
      [...AMPLIFY['lib/data.ts'].slice(0, 3), "export async function pay() { return invoke({ type: 'card' }) }"],
      [`export async function pay() { return client.send(new InvokeCommand({ ${options} })) }`]
    ]) {
      expect(waysOf(graphOf({ ...AMPLIFY, [file]: code, 'lib/data.ts': asking }))).toEqual([`pay requests handler -> ${file} handler`])
    }
  })

  it('does not take a helper for what an action does', () => {
    const withCases = (...cases: string[]): string[] => {
      const [first, second, , , ...others] = AMPLIFY['amplify/functions/data/handler.ts']
      const code = [first!, second!, ...cases, ...others, 'function respond(status, body) {}', 'function assertAdmin(event) {}']
      return waysOf(graphOf({ ...AMPLIFY, 'amplify/functions/data/handler.ts': code })).filter((way) => way.startsWith('startMove'))
    }
    const list = "    case 'list': return respond(200, await list(event))"
    expect(withCases("    case 'move': return respond(200, await move(event))", list)).toEqual([
      'startMove requests move -> amplify/functions/data/handler.ts move'
    ])
    // With two functions left, the action runs both.
    expect(withCases("    case 'move': assertAdmin(event); return move(event)", list)).toEqual([
      'startMove requests move -> amplify/functions/data/handler.ts assertAdmin',
      'startMove requests move -> amplify/functions/data/handler.ts move'
    ])
    // Two actions can share one function.
    expect(withCases("    case 'move': return move(event, true)", "    case 'list': return move(event, false)")).toEqual([
      'startMove requests move -> amplify/functions/data/handler.ts move'
    ])
    // Next to a helper, the case can do its work in the handler itself.
    expect(withCases("    case 'move': return respond(200, await client.send(event))", list)).toEqual([
      'startMove requests move -> amplify/functions/data/handler.ts handler',
      'startMove requests move -> amplify/functions/data/handler.ts respond'
    ])
    // The same when it gives its command to a helper that other cases call too.
    expect(
      withCases("    case 'move': return respond(new DeleteCommand(event))", "    case 'list': return respond(new PutCommand(event))")
    ).toEqual([
      'startMove requests move -> amplify/functions/data/handler.ts handler',
      'startMove requests move -> amplify/functions/data/handler.ts respond'
    ])
    // The same when a helper is left that no other case calls.
    for (const work of ['await client.models.Bike.delete(event)', 'await client.send(new DeleteCommand(event))']) {
      expect(withCases(`    case 'move': assertAdmin(event); ${work}; return respond(200)`, list)).toEqual([
        'startMove requests move -> amplify/functions/data/handler.ts assertAdmin',
        'startMove requests move -> amplify/functions/data/handler.ts handler'
      ])
    }
    // A case without statements runs those of the next one.
    expect(withCases("    case 'move':", "    case 'copy': return move(event)", list)).toEqual([
      'startMove requests move -> amplify/functions/data/handler.ts move'
    ])
  })

  it('leaves out what a case for several actions calls only for another one', () => {
    const waysWith = (only: string): string[] =>
      waysOf(
        graphOf({
          ...AMPLIFY,
          'amplify/functions/data/handler.ts': [
            'export const handler = async (event) => {',
            '  switch (event.action) {',
            "    case 'addRide':",
            "    case 'saveRide':",
            '      await storeRide(event.ride)',
            '      await checkRide(event.ride)',
            `      if (event.action === 'addRide') await ${only}(event.ride)`,
            '      return null',
            '  }',
            '}',
            ...['storeRide', 'checkRide', 'notifyOwner'].map((name) => `async function ${name}(ride) {}`)
          ],
          'lib/data.ts': [
            ...AMPLIFY['lib/data.ts'].slice(0, 3),
            "export async function add() { return invoke({ action: 'addRide' }) }",
            "export async function save() { return invoke({ action: 'saveRide' }) }"
          ]
        })
      )
    const way = (from: string, to: string): string => `${from} -> amplify/functions/data/handler.ts ${to}`
    const save = [way('save requests saveRide', 'checkRide'), way('save requests saveRide', 'storeRide')]
    const add = [way('add requests addRide', 'checkRide'), way('add requests addRide', 'storeRide')]
    expect(waysWith('notifyOwner')).toEqual([add[0], way('add requests addRide', 'notifyOwner'), add[1], ...save])
    // What the action calls itself stays, also when the other one calls it once more.
    expect(waysWith('storeRide')).toEqual([...add, ...save])
  })

  it('tells what a case does for one action from what it does for the others', () => {
    const file = 'amplify/functions/data/handler.ts'
    const waysWith = (...code: string[]): string[] =>
      waysOf(
        graphOf({
          ...AMPLIFY,
          [file]: [
            'export const handler = async (event) => {',
            '  switch (event.action) {',
            "    case 'addRide':",
            "    case 'saveRide':",
            ...code,
            '      return null',
            '  }',
            '}',
            'async function insertRide(ride) {}',
            'async function replaceRide(ride) {}',
            'async function deleteRide(ride) {}'
          ],
          'lib/data.ts': [
            ...AMPLIFY['lib/data.ts'].slice(0, 3),
            "export async function add() { return invoke({ action: 'addRide' }) }",
            "export async function save() { return invoke({ action: 'saveRide' }) }"
          ]
        })
      )
    const ways = [`add requests addRide -> ${file} insertRide`, `save requests saveRide -> ${file} replaceRide`]
    const isAdd = "if (event.action === 'addRide')"
    expect(waysWith(`${isAdd} {`, 'await insertRide(event.ride)', '} else {', 'await replaceRide(event.ride)', '}')).toEqual(ways)
    expect(waysWith(`${isAdd} return insertRide(event.ride)`, 'await replaceRide(event.ride)')).toEqual(ways)
    // What comes after an `else if` that returns is only for the actions that are left.
    const isSave = "else if (event.action === 'saveRide')"
    expect(
      waysWith("case 'removeRide':", `${isAdd} { return insertRide(event.ride) }`, `${isSave} { return replaceRide(event.ride) }`, 'await deleteRide(event.ride)')
    ).toEqual(ways)
    // What the handler does itself for one action is no step of the other one.
    for (const work of ['client.models.Notification.create(event.ride)', 'client.send(new PutCommand(event.ride))']) {
      expect(waysWith('await replaceRide(event.ride)', `${isAdd} await ${work}`)).toEqual([
        `add requests addRide -> ${file} handler`,
        `add requests addRide -> ${file} replaceRide`,
        `save requests saveRide -> ${file} replaceRide`
      ])
    }
  })

  it('takes no `if` about something else for the action when the action has another name', () => {
    const file = 'amplify/functions/data/handler.ts'
    const graphWith = (...code: string[]): Graph =>
      graphOf({
        ...AMPLIFY,
        'amplify/data/resource.ts': ['const schema = a.schema({ Bike: a.model({ name: a.string() }), Battery: a.model({ name: a.string() }) })'],
        [file]: [
          'export const handler = async (event) => {',
          '  const { action: name, bike } = event',
          ...code,
          '}',
          'async function storeBattery(battery) {}'
        ],
        'lib/data.ts': [...AMPLIFY['lib/data.ts'].slice(0, 3), "export async function add() { return invoke({ action: 'addBike' }) }"]
      })
    const waysWith = (...code: string[]): string[] => waysOf(graphWith(...code))
    const isElectric = "  if (bike.type === 'electric') {"
    const create = ['  switch (name) {', "    case 'addBike': return client.models.Bike.create(bike)", '  }']
    // The request keeps its action, and what the `if` does counts for it too.
    const both = graphWith(isElectric, '    await client.models.Battery.create(bike.battery)', '    await storeBattery(bike.battery)', '  }', ...create)
    expect(waysOf(both)).toEqual([`add requests addBike -> ${file} handler`])
    expect(both.data!.uses.map(({ model, actions }) => [model, actions])).toEqual([
      ['Battery', ['addBike', 'electric']],
      ['Bike', undefined]
    ])
    expect(both.data!.calls).toEqual([{ from: `fn:${file}::handler:0`, to: `fn:${file}::storeBattery:0`, actions: ['addBike', 'electric'] }])
    expect(waysWith(...create)).toEqual([`add requests addBike -> ${file} handler`])
    expect(waysWith(isElectric, '  switch (name) {', "    case 'addBike': return storeBattery(bike.battery)", '  }', '  }')).toEqual([
      `add requests addBike -> ${file} storeBattery`
    ])
  })

  it('asks a handler that another one calls for everything when it has no case for the action', () => {
    const waysWith = (type: string): string[] =>
      waysOf(
        graphOf({
          ...AMPLIFY,
          'amplify/functions/data/handler.ts': [
            "import * as rides from './rides/handler'",
            "import * as bikes from './bikes/handler'",
            'export const handler = async (event) => {',
            '  switch (event.type) {',
            `    case '${type}': return rides.handler(event)`,
            "    case 'bikes': return bikes.handler(event)",
            '  }',
            '}'
          ],
          'amplify/functions/data/rides/handler.ts': [
            'export const handler = async (event) => {',
            '  switch (event.action) {',
            "    case 'create': return client.models.Ride.create(event.ride)",
            '  }',
            '}'
          ],
          'amplify/functions/data/bikes/handler.ts': ['export const handler = async (event) => {}'],
          'lib/data.ts': [
            ...AMPLIFY['lib/data.ts'].slice(0, 3),
            `export async function createRide(ride) { return invoke({ type: '${type}', action: 'create', ride }) }`
          ]
        })
      )
    const file = 'amplify/functions/data/rides/handler.ts'
    expect(waysWith('rides')).toEqual([`createRide requests handler -> ${file} handler`])
    expect(waysWith('create')).toEqual([`createRide requests create -> ${file} handler`])
  })

  it('leads to the handler too when a case gives its table to a helper', () => {
    const withCases = (...cases: string[]): string[] =>
      waysOf(
        graphOf({
          ...AMPLIFY,
          'amplify/data/resource.ts': ['const schema = a.schema({ Bike: a.model({ name: a.string() }), Ride: a.model({ name: a.string() }) })'],
          'amplify/backend.ts': [
            ...AMPLIFY['amplify/backend.ts'],
            'const tables = backend.store.resources.tables',
            "backend.data.addEnvironment('BIKE_TABLE', tables.Bike.tableName)",
            "backend.data.addEnvironment('RIDE_TABLE', tables.Ride.tableName)"
          ],
          'amplify/functions/data/handler.ts': [
            'export const handler = async (event) => {',
            '  switch (event.action) {',
            ...cases,
            '  }',
            '}',
            'async function getItem(table, id) { return db.send(new GetCommand({ TableName: table, Key: { id } })) }',
            'async function list(event) {}'
          ],
          'lib/data.ts': [...AMPLIFY['lib/data.ts'].slice(0, 3), "export async function loadBike() { return invoke({ action: 'bike' }) }"]
        })
      )
    const bike = "    case 'bike': return getItem(process.env.BIKE_TABLE, event.id)"
    const ride = "    case 'ride': return getItem(process.env.RIDE_TABLE, event.id)"
    const both = [
      'loadBike requests bike -> amplify/functions/data/handler.ts getItem',
      'loadBike requests bike -> amplify/functions/data/handler.ts handler'
    ]
    expect(withCases(bike, ride)).toEqual(both)
    expect(withCases(bike, "    case 'list': return list(event)")).toEqual(both)
    // The table of another case says nothing about this one.
    expect(withCases("    case 'bike': return list(event)", ride)).toEqual(['loadBike requests bike -> amplify/functions/data/handler.ts list'])
  })

  it('finds what an action calls through the name of a whole file', () => {
    const files = {
      ...AMPLIFY,
      'amplify/functions/data/handler.ts': [
        "import * as bikes from './bikes'",
        'export const handler = async (event) => {',
        '  switch (event.action) {',
        "    case 'move': return bikes.move(event)",
        "    case 'list': return bikes.list(event)",
        '  }',
        '}'
      ],
      'amplify/functions/data/bikes.ts': ['export async function move(event) {}', 'export async function list(event) {}']
    }
    expect(waysOf(graphOf(files))).toEqual([
      'listAll requests list -> amplify/functions/data/bikes.ts list',
      'startMove requests move -> amplify/functions/data/bikes.ts move'
    ])
  })

  it('finds what an action does in another file', () => {
    const code = [
      "import { move } from './move'",
      'export const handler = async (event) => {',
      '  switch (event.action) {',
      "    case 'move': assertAdmin(event); return move(event)",
      "    case 'list': assertAdmin(event); return list(event)",
      '  }',
      '}',
      'function assertAdmin(event) {}',
      'async function list(event) {}'
    ]
    const files = {
      ...AMPLIFY,
      'amplify/functions/data/handler.ts': code,
      'amplify/functions/data/move.ts': ['export async function move(event) {}']
    }
    expect(waysOf(graphOf(files))).toEqual([
      'listAll requests list -> amplify/functions/data/handler.ts list',
      'startMove requests move -> amplify/functions/data/move.ts move'
    ])
  })

  it('tells the functions of one resource file apart', () => {
    const files = (entry: string): Record<string, string[]> => ({
      'amplify/jobs/resource.ts': [
        "export const createOrder = defineFunction({ entry: './create.ts' })",
        `export const sendMail = defineFunction({ entry: ${entry} })`
      ],
      'amplify/jobs/create.ts': ['export const handler = async () => {}'],
      'amplify/jobs/mail.ts': ['export const handler = async () => {}'],
      'amplify/jobs/handler.ts': ['export const handler = async () => {}'],
      'amplify/backend.ts': [
        "import { createOrder, sendMail as mail } from './jobs/resource'",
        'const backend = defineBackend({ createOrder, mail })',
        'backend.addOutput({ custom: { mailName: backend.mail.resources.lambda.functionName } })'
      ],
      'lib/mail.ts': ['export async function send() { await client.send(new InvokeCommand({ FunctionName: outputs.custom.mailName })) }']
    })
    expect(waysOf(graphOf(files("'./mail.ts'")))).toEqual(['send requests handler -> amplify/jobs/mail.ts handler'])
    expect(waysOf(graphOf(files('path')))).toEqual([])
  })

  it('gives the same ways when the files come in another order', () => {
    expect(waysOf(graphOf(Object.fromEntries(Object.entries(AMPLIFY).reverse())))).toEqual(WAYS)
  })

  it('links nothing when a setting has two meanings', () => {
    const backend = [...AMPLIFY['amplify/backend.ts'], "backend.data.addEnvironment('MOVE_QUEUE_URL', others.queueUrl)"]
    expect(waysOf(graphOf({ ...AMPLIFY, 'amplify/backend.ts': backend }))).toEqual(WAYS.filter((way) => !way.includes('starts')))
  })
})
