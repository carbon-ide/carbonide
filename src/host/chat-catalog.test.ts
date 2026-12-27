import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MAX_CATALOG_FILES } from '../shared/chat'
import { readChatCatalog } from './chat-catalog'

const newFolder = (): string => mkdtempSync(join(tmpdir(), 'carbonide-catalog-'))

// Windows has no such permissions, and they do not hold back an administrator.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names the folders that it cannot read', async () => {
  const root = newFolder()
  mkdirSync(join(root, 'data'))
  writeFileSync(join(root, 'data/a.txt'), '')
  chmodSync(join(root, 'data'), 0)
  try {
    expect(await readChatCatalog(root, newFolder())).toMatchObject({ files: ['data/'], full: false, unreadable: ['data/'] })
  } finally {
    chmodSync(join(root, 'data'), 0o700)
  }
  expect(await readChatCatalog(root, newFolder())).toMatchObject({ files: ['data/', 'data/a.txt'], unreadable: [] })
})

it('says when the project folder is gone', async () => {
  expect(await readChatCatalog(join(newFolder(), 'gone'), newFolder())).toMatchObject({ files: [], unreadable: [''] })
})

it('says when the list is full', async () => {
  const root = newFolder()
  for (let index = 0; index <= MAX_CATALOG_FILES; index += 1) {
    writeFileSync(join(root, `${index}.txt`), '')
  }
  const { files, full } = await readChatCatalog(root, newFolder())
  expect(files).toHaveLength(MAX_CATALOG_FILES)
  expect(full).toBe(true)
})
