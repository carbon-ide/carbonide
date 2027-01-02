// Starts Codex in the place of itself and passes everything on. It also writes the lines with the tokens and the model to
// a file: node codex-tee.mjs <file> <command> [arguments]. No other line is kept, because those have code in them.
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [file, command, ...args] = process.argv.slice(2)
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] })
process.stdin.pipe(child.stdin)
child.stdin.on('error', () => undefined)
child.stdout.pipe(process.stdout)
createInterface({ input: child.stdout }).on('line', (line) => {
  try {
    const { method, params, result } = JSON.parse(line)
    if (method === 'thread/tokenUsage/updated') {
      appendFileSync(file, `${JSON.stringify({ method, params: { threadId: params.threadId, tokenUsage: params.tokenUsage } })}\n`)
    } else if (result?.thread && result.model) {
      appendFileSync(file, `${JSON.stringify({ result: { thread: { id: result.thread.id }, model: result.model } })}\n`)
    }
  } catch {
    // Not a message.
  }
})
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => child.kill(signal))
}
child.on('error', (error) => {
  console.error(error.message)
  process.exit(127)
})
child.on('close', (code) => process.exit(code ?? 1))
