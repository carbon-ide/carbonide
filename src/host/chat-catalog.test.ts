import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MAX_CATALOG_FILES } from '../shared/chat'
import { readChatCatalog, readProjectFolder } from './chat-catalog'

const newFolder = (): string => mkdtempSync(join(tmpdir(), 'carbonide-catalog-'))

// Windows has no such permissions, and they do not hold back an administrator.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names the folders that it cannot read', async () => {
  const root = newFolder()
  mkdirSync(join(root, 'data'))
  writeFileSync(join(root, 'data/a.txt'), '')
  chmodSync(join(root, 'data'), 0)
  try {
    expect(await readChatCatalog(root, newFolder())).toMatchObject({ files: ['data/'], partial: [], unreadable: ['data/'] })
    expect(await readProjectFolder(root, 'data/', 10)).toMatchObject({ files: [], unreadable: true })
  } finally {
    chmodSync(join(root, 'data'), 0o700)
  }
  expect(await readChatCatalog(root, newFolder())).toMatchObject({ files: ['data/', 'data/a.txt'], unreadable: [] })
})

it('says when the project folder is gone', async () => {
  expect(await readChatCatalog(join(newFolder(), 'gone'), newFolder())).toMatchObject({ files: [], unreadable: [''] })
})

it('names the folders that a full list does not reach, and reads them one by one', async () => {
  const root = newFolder()
  mkdirSync(join(root, 'a'))
  mkdirSync(join(root, 'z/node_modules'), { recursive: true })
  mkdirSync(join(root, 'z/deep'))
  writeFileSync(join(root, 'z/target.ts'), '')
  // With the two folders at the top, the list is full before the last file.
  for (let index = 0; index < MAX_CATALOG_FILES - 1; index += 1) {
    writeFileSync(join(root, 'a', `${index}.txt`), '')
  }
  const { files, partial } = await readChatCatalog(root, newFolder())
  expect(files).toHaveLength(MAX_CATALOG_FILES)
  expect(partial).toEqual(['a/', 'z/'])
  expect(await readProjectFolder(root, 'z/', 10)).toEqual({ files: ['z/deep/', 'z/target.ts'], more: false })
  expect(await readProjectFolder(root, 'z/', 1)).toEqual({ files: ['z/deep/'], more: true })
  expect(await readProjectFolder(root, '', 10)).toEqual({ files: ['a/', 'z/'], more: false })
  expect((await readProjectFolder(root, 'a/', MAX_CATALOG_FILES)).files).toHaveLength(MAX_CATALOG_FILES - 1)
})

it('reads no folder outside the project, and a folder that is gone is empty', async () => {
  const root = newFolder()
  expect(await readProjectFolder(root, '../', 10)).toEqual({ files: [], more: false, unreadable: true })
  expect(await readProjectFolder(root, 'gone/', 10)).toEqual({ files: [], more: false, unreadable: false })
})
