/** Drives the window of a running app through the DevTools protocol of Chromium, which needs no other package. */

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Tries until `read` gives something. Says what it waited for when it never does. */
export async function until(what, read, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let problem = ''
  for (;;) {
    try {
      const found = await read()
      if (found) {
        return found
      }
      problem = ''
    } catch (error) {
      problem = ` Last error: ${error instanceof Error ? error.message : error}`
    }
    if (Date.now() > deadline) {
      throw new Error(`Waited ${timeoutMs / 1000} seconds for ${what}.${problem}`)
    }
    await wait(150)
  }
}

/** Connects to the page of the main window, once there is one. `address` is what Chromium prints as it starts. */
export async function connect(address) {
  const list = new URL('/json/list', address.replace(/^ws:/, 'http:'))
  const page = await until('the window', async () => {
    const targets = await (await fetch(list)).json()
    return targets.find(({ type, url }) => type === 'page' && url.includes('index.html'))
  })
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('The window could not be reached.')), { once: true })
  })
  const pending = new Map()
  let lastId = 0
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    pending.get(id)?.(error ? { error } : { result })
    pending.delete(id)
  })
  socket.addEventListener('close', () => {
    pending.forEach((settle) => settle({ error: { message: 'The window was closed.' } }))
    pending.clear()
  })

  async function send(method, params = {}) {
    lastId += 1
    const id = lastId
    const answer = new Promise((resolve) => pending.set(id, resolve))
    socket.send(JSON.stringify({ id, method, params }))
    const { result, error } = await answer
    if (error) {
      throw new Error(`${method}: ${error.message}`)
    }
    return result
  }

  /** Runs a function in the page. It sees nothing of this file but its arguments. */
  async function run(action, ...args) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `(${action})(...${JSON.stringify(args)})`,
      awaitPromise: true,
      returnByValue: true
    })
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    }
    return result.value
  }

  return {
    url: page.url,
    run,
    screenshot: async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
    /** Closes the app like its user would. */
    quit: async () => {
      await send('Browser.close').catch(() => undefined)
      socket.close()
    }
  }
}
