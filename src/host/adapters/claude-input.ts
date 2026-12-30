import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { isInlineAttachment, type AdapterAttachment, type InstructionFile } from '../../shared/adapters'

type UserContent = Exclude<SDKUserMessage['message']['content'], string>
type UserBlock = UserContent[number]
type InlineAttachment = Extract<AdapterAttachment, { data: string }>

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

const IMAGE_EXTENSIONS: Record<string, (typeof IMAGE_TYPES)[number]> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

export type PromptInput = AsyncIterable<SDKUserMessage> & {
  push: (message: SDKUserMessage) => void
  end: () => void
}

/** A prompt stream that stays open, so the host can steer and answer while Claude works. */
export function createPromptInput(): PromptInput {
  const queued: SDKUserMessage[] = []
  let wake: (() => void) | null = null
  let ended = false

  function notify(): void {
    wake?.()
    wake = null
  }

  return {
    push: (message) => {
      if (!ended) {
        queued.push(message)
        notify()
      }
    },
    end: () => {
      ended = true
      notify()
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        const next = queued.shift()
        if (next) {
          yield next
        } else if (ended) {
          return
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
      }
    }
  }
}

function unreadable(name: string): Error {
  return new Error(`Claude cannot read ${name}. Attach an image, a PDF, or a text file.`)
}

function attachmentBlock(attachment: InlineAttachment): UserBlock {
  const image = IMAGE_TYPES.find((type) => type === attachment.mimeType)
  if (image) {
    return { type: 'image', source: { type: 'base64', media_type: image, data: attachment.data } }
  }
  if (attachment.mimeType === 'application/pdf') {
    return {
      type: 'document',
      title: attachment.name,
      source: { type: 'base64', media_type: 'application/pdf', data: attachment.data }
    }
  }
  if (attachment.mimeType.startsWith('text/') || attachment.mimeType === 'application/json') {
    return {
      type: 'document',
      title: attachment.name,
      source: {
        type: 'text',
        media_type: 'text/plain',
        data: Buffer.from(attachment.data, 'base64').toString('utf8')
      }
    }
  }
  throw unreadable(attachment.name)
}

async function imageBlock(path: string): Promise<UserBlock> {
  const mimeType = IMAGE_EXTENSIONS[extname(path).toLowerCase()]
  if (!mimeType) {
    throw unreadable(basename(path))
  }
  return attachmentBlock({ name: basename(path), mimeType, data: await readFile(path, { encoding: 'base64' }) })
}

export async function userMessage(
  prompt: string,
  attachments: AdapterAttachment[],
  uuid: NonNullable<SDKUserMessage['uuid']>,
  priority?: SDKUserMessage['priority']
): Promise<SDKUserMessage> {
  const lines = [prompt]
  const blocks = (
    await Promise.all(
      attachments.map(async (attachment) => {
        if (isInlineAttachment(attachment)) {
          return attachmentBlock(attachment)
        }
        if (attachment.kind === 'image') {
          return imageBlock(attachment.path)
        }
        // Claude opens the file itself, under the session's own permission rules.
        lines.push(`Attached file: ${attachment.path}`)
        return null
      })
    )
  ).filter((block) => block !== null)
  const text = lines.join('\n')
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    ...(priority ? { priority } : {}),
    message: {
      role: 'user',
      content: blocks.length === 0 ? text : [...blocks, { type: 'text', text }]
    }
  }
}

/** Claude reads its own instruction files itself in a trusted project. This carries the ones it does not read. */
export function extraInstructions(files: InstructionFile[], trustProject: boolean): string | undefined {
  const native = files.find((file) => file.path === 'CLAUDE.md')?.text ?? ''
  const extra = files.filter(
    (file) =>
      !trustProject ||
      (file.path !== 'CLAUDE.md' &&
        file.path !== 'CLAUDE.local.md' &&
        !file.path.startsWith('.claude/') &&
        !native.includes(`@${file.path}`) &&
        !native.includes(`@./${file.path}`))
  )
  if (extra.length === 0) {
    return undefined
  }
  return ['Project instruction files:', ...extra.map((file) => `# ${file.path}\n\n${file.text}`)].join('\n\n')
}
