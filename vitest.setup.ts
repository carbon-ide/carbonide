import '@testing-library/jest-dom/vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

// Each test file gets a folder of its own in the temporary folder of the run, which vitest.global-setup.ts makes. It is
// removed as soon as the file is done, so that a run never keeps the folders of all files at once.
const runFolder = tmpdir()
const fileFolder = mkdtempSync(join(runFolder, 'file-'))
for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
  process.env[name] = fileFolder
}

afterAll(() => {
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
    process.env[name] = runFolder
  }
  try {
    rmSync(fileFolder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch {
    // A process that a test started can still be writing here. The end of the run removes what is left.
  }
})
