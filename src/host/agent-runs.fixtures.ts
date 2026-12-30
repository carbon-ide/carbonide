import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }).trim()
}

export function writeNextFiles(root: string, marker: string): void {
  mkdirSync(join(root, 'app'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
  writeFileSync(join(root, 'app/page.tsx'), `export default function ${marker}() { return null }\n`)
}

export function commitAll(root: string): void {
  git(root, ['init'])
  git(root, ['config', 'user.email', 'carbonide@example.com'])
  git(root, ['config', 'user.name', 'Carbonide'])
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'init'])
}

export function initGitProject(marker: string): string {
  const root = mkdtempSync(join(tmpdir(), `carbonide-git-${marker}-`))
  writeNextFiles(root, marker)
  commitAll(root)
  return root
}

export function folderBytes(root: string): Record<string, string> {
  return {
    'package.json': readFileSync(join(root, 'package.json'), 'utf8'),
    'app/page.tsx': readFileSync(join(root, 'app/page.tsx'), 'utf8')
  }
}

export function canCreateSymlink(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'carbonide-symlink-probe-'))
  try {
    symlinkSync(dir, join(dir, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
