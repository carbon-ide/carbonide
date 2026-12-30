import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FilePreview } from '../shared/chat'
import { readPreview } from './preview'

/** An archive with empty files. Only its table of contents matters here. */
function zip(names: string[]): Buffer {
  const directory = Buffer.concat(
    names.map((name) => {
      const header = Buffer.alloc(46)
      header.writeUInt32LE(0x02014b50, 0)
      header.writeUInt32LE(7, 24)
      header.writeUInt16LE(Buffer.byteLength(name), 28)
      return Buffer.concat([header, Buffer.from(name)])
    })
  )
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(directory.length, 12)
  return Buffer.concat([directory, end])
}

function setup() {
  const project = mkdtempSync(join(tmpdir(), 'carbonide-preview-'))
  const run = mkdtempSync(join(tmpdir(), 'carbonide-preview-run-'))
  const preview = async (path: string): Promise<FilePreview> => {
    const result = await readPreview({ path, bases: [run, project] })
    if (!result.ok) {
      throw new Error(result.error)
    }
    return result.preview
  }
  return { project, run, preview }
}

describe('readPreview', () => {
  it('ends a read between two parts of the file when nobody needs it any more', async () => {
    const { project } = setup()
    writeFileSync(join(project, 'large.png'), Buffer.alloc(3 * 1024 * 1024))
    const request = { path: 'large.png', bases: [project] }
    const stop = new AbortController()
    // Aborts at the third look at the signal, which is after the first part.
    let looks = 0
    const { signal } = stop
    signal.throwIfAborted = () => {
      looks += 1
      if (looks === 3) {
        throw new Error('Stopped.')
      }
    }
    await expect(readPreview(request, signal)).resolves.toMatchObject({ ok: false })
    expect(looks).toBe(3)
    await expect(readPreview(request, AbortSignal.abort())).resolves.toMatchObject({ ok: false })
    await expect(readPreview(request, new AbortController().signal)).resolves.toMatchObject({ ok: true })
  })

  it.each([
    ['shot.png', 'image'],
    ['clip.webm', 'video'],
    ['paper.pdf', 'pdf'],
    ['notes.md', 'markdown'],
    ['page.html', 'html'],
    ['table.csv', 'csv'],
    ['main.ts', 'text']
  ])('reads %s as %s', async (name, kind) => {
    const { project, preview } = setup()
    writeFileSync(join(project, name), 'content')
    const shown = await preview(name)
    expect(shown).toMatchObject({ kind, name, outside: false })
    const text = 'data' in shown ? Buffer.from(shown.data).toString() : 'text' in shown ? shown.text : ''
    expect(text).toBe('content')
  })

  it('lists the files of a ZIP and says when it cannot', async () => {
    const { project, preview } = setup()
    writeFileSync(join(project, 'all.zip'), zip(['a.ts', 'lib/b.ts']))
    writeFileSync(join(project, 'broken.zip'), 'no archive, but long enough to look for its end')
    await expect(preview('all.zip')).resolves.toMatchObject({
      kind: 'zip',
      truncated: false,
      entries: [
        { name: 'a.ts', size: 7 },
        { name: 'lib/b.ts', size: 7 }
      ]
    })
    await expect(preview('broken.zip')).resolves.toMatchObject({ kind: 'unsupported' })
  })

  it('takes the file of the run before the same file of the project', async () => {
    const { project, run, preview } = setup()
    writeFileSync(join(project, 'a.md'), 'before')
    writeFileSync(join(run, 'a.md'), 'after')
    await expect(preview('a.md')).resolves.toMatchObject({ text: 'after' })
  })

  it('marks a file outside the project, also behind a link', async () => {
    const { project, preview } = setup()
    const outside = join(mkdtempSync(join(tmpdir(), 'carbonide-outside-')), 'notes.md')
    writeFileSync(outside, 'text')
    symlinkSync(outside, join(project, 'link.md'))
    await expect(preview(outside)).resolves.toMatchObject({ outside: true, text: 'text' })
    await expect(preview('link.md')).resolves.toMatchObject({ outside: true })
  })

  it('opens no link that leads to a network path, directly, through another link, or through a folder', async () => {
    const { project, preview } = setup()
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    writeFileSync(join(outside, 'shot.png'), 'content')
    // Linux takes two slashes for one, so these would open here without the check.
    symlinkSync(`/${join(outside, 'shot.png')}`, join(project, 'direct.png'))
    symlinkSync('direct.png', join(project, 'chained.png'))
    symlinkSync(`/${outside}`, join(project, 'folder'))
    symlinkSync('loop.png', join(project, 'loop.png'))
    for (const path of ['direct.png', 'chained.png', 'folder/shot.png', 'loop.png']) {
      await expect(preview(path)).rejects.toThrow('could not be opened')
    }
    symlinkSync(outside, join(project, 'local'))
    await expect(preview('local/shot.png')).resolves.toMatchObject({ kind: 'image', outside: true })
  })

  // Elsewhere a backslash is part of a name, so every target is a real file that would open without the check.
  describe.skipIf(process.platform === 'win32')('a link on Windows', () => {
    const { platform } = process

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' })
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform })
    })

    function link(target: string) {
      const { project, preview } = setup()
      writeFileSync(join(project, target), 'content')
      symlinkSync(target, join(project, 'shot.png'))
      return preview('shot.png')
    }

    it.each([
      String.raw`\Device\Mup\evil\share\shot.png`,
      String.raw`\GLOBAL??\UNC\evil\share\shot.png`,
      String.raw`\\evil\share\shot.png`,
      String.raw`\??\UNC\evil\share\shot.png`,
      String.raw`\\?\UNC\evil\share\shot.png`,
      String.raw`\??\GLOBALROOT\Device\Mup\evil\share\shot.png`,
      String.raw`\\?\GLOBALROOT\Device\Mup\evil\share\shot.png`,
      String.raw`\\.\GLOBALROOT\Device\Mup\evil\share\shot.png`,
      String.raw`\images\shot.png`,
      String.raw`C:shot.png`,
      String.raw`\??\C:shot.png`,
      String.raw`\??\C:\..\UNC\evil\share\shot.png`
    ])('does not open for %s', async (target) => {
      await expect(link(target)).rejects.toThrow('could not be opened')
    })

    it.each([String.raw`C:\images\shot.png`, String.raw`\??\C:\images\shot.png`, String.raw`images\shot.png`])(
      'opens for the local path %s',
      async (target) => {
        await expect(link(target)).resolves.toMatchObject({ kind: 'image' })
      }
    )

    describe('with a project on a network share', () => {
      /** Linux takes two slashes for one, so every target is a real file that would open without the check. */
      function share() {
        const { project, run } = setup()
        const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
        for (const folder of [project, outside]) {
          writeFileSync(join(folder, 'shot.png'), 'content')
        }
        const open = (target: string, path = '') => {
          symlinkSync(target, join(run, 'link'))
          return readPreview({ path: join(run, 'link', path), bases: [`/${project}`] })
        }
        return { project, outside, open }
      }

      it('opens a link into the project', async () => {
        const { project, open } = share()
        await expect(open(`/${join(project, 'shot.png')}`)).resolves.toMatchObject({ ok: true })
      })

      it('opens a file through a folder link to the project', async () => {
        const { project, open } = share()
        await expect(open(`/${project}`, 'shot.png')).resolves.toMatchObject({ ok: true })
      })

      it('opens a link with .. that stays in the project', async () => {
        const { project, open } = share()
        mkdirSync(join(project, 'images'))
        await expect(open(`/${project}/images/../shot.png`)).resolves.toMatchObject({ ok: true })
      })

      it('does not open a link to another share on the same server', async () => {
        const { outside, open } = share()
        await expect(open(`/${join(outside, 'shot.png')}`)).resolves.toMatchObject({ ok: false })
      })

      it('does not open a link that leaves the project with ..', async () => {
        const { project, outside, open } = share()
        await expect(open(`/${project}/../${basename(outside)}/shot.png`)).resolves.toMatchObject({ ok: false })
      })

      it('does not open a link that climbs above its share, even if it comes back', async () => {
        const { project, open } = share()
        const [, ...folders] = project.split('/').filter(Boolean)
        const target = `/${project}/${'../'.repeat(folders.length)}${folders.join('/')}/shot.png`
        await expect(open(target)).resolves.toMatchObject({ ok: false })
      })
    })
  })

  it('shows no folder, missing file, network path, or unknown binary file', async () => {
    const { project, preview } = setup()
    mkdirSync(join(project, 'src'))
    writeFileSync(join(project, 'data.bin'), Buffer.from([1, 0, 2]))
    await expect(preview('src')).rejects.toThrow('could not be opened')
    await expect(preview('gone.md')).rejects.toThrow('could not be opened')
    await expect(preview('//server/share/data.bin')).rejects.toThrow('could not be opened')
    await expect(preview('data.bin')).resolves.toMatchObject({ kind: 'unsupported' })
  })
})
