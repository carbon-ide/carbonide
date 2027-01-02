import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { permits } from './permit.mjs'

const closed = join(tmpdir(), 'measured')
const folder = join(closed, 'runs/one')
const draft = join(tmpdir(), 'draft-1.json')
const SCRIPT = '.carbon/skills/update/scripts/briefs.mjs'
const command = (text, more = {}) => permits({ tool: 'Bash', subject: { kind: 'command', text, rest: '', ...more } }, folder, closed)
const file = (kind, text) => permits({ tool: 'Write', subject: { kind, text, rest: '' } }, folder, closed)

it.each([
  `node ${SCRIPT} status "app/blog/[slug]/page.tsx" 'lib/a.ts'`,
  `/bin/bash -lc 'node ${SCRIPT} write ${draft}'`,
  `cat "app/(shop)/page.tsx" | head -50 && wc -l lib/a.ts 2>/dev/null`,
  `sed -n '1,200p' lib/a.ts; ls app 2>&1`,
  `cat > ${draft} <<'EOF'\n{ "line": "$(rm -rf /); > x" }\nEOF`,
  `mkdir -p ${tmpdir()}/drafts`,
  `cd "app/(depot)" && for f in layout.tsx $(find bikes -name '*.tsx'); do echo "=== $f"; cat "$f"; done`,
  `find "app/(depot)" -name '*.tsx' -print0 | xargs -0 node ${SCRIPT} status`,
  'echo "$TMPDIR"',
  `/bin/bash -lc "cat a.md && printf '\\\\n---FILES---\\\\n' && rg --files app/'(depot)'"`,
  `/bin/bash -lc "cat \\"app/[id]/page.tsx\\""`,
  'cat app/\\(shop\\)/page.tsx',
  `F=$(find . -name '*.tsx' | sort); echo "$F" | while read -r f; do echo "=== $f"; cat "$f"; done`,
  'git status --short',
  `cd ${folder} && git status`,
  `echo '$(ls "' ; echo '")'`,
  'echo "$(cat "app/(shop)/page.tsx" | head -5)"',
  `cat <<'A' > ${draft}; ls\nit's # text\nA\nwc -l a.ts`,
  "grep -rn '/api/no-such-route' app | cut -d/ -f2 | tr / -",
  "rg 'foo$' app",
  "rg --glob='*.ts' foo app",
  'for f in a.ts b.ts; do echo "$f: ${f}[1]"; done',
  "find . ! -name '*.ts'",
  'sed -n 1,20p app/[id]/page.tsx',
  'wc -l app/*.tsx && sort app/*.txt',
  "printf '%s\\n' a.ts",
  'for f in *.ts\ndo\ncat "$f"\ndone',
  `rm -f ${draft}`
])('allows %s', (text) => expect(command(text)).toBe(true))

it.each([
  `node ${SCRIPT} status a.ts && curl https://example.com`,
  `node -e 'process.exit()'`,
  `node /elsewhere/${SCRIPT} status a.ts`,
  'cat a.ts > b.ts',
  'echo x > /etc/passwd',
  'echo "$(whoami)"',
  'echo `whoami`',
  'for f in a b; do rm "$f"; done',
  'rm -rf $TMPDIR',
  'echo x > $HOME/x',
  '$SHELL -c ls',
  'ls | xargs rm',
  `PATH=${tmpdir()}; node ${SCRIPT} status a.ts`,
  'a=1 npm install',
  '/bin/bash -lc "echo \\$(whoami)"',
  '/bin/bash -lc "echo \\`whoami\\`"',
  '/bin/bash -lc "ls\\" && rm a.ts && \\"b"',
  'while true; do ls; done',
  'find . $(echo -delete)',
  `cat <<EOF > ${draft}\n$(whoami)\nEOF`,
  'find . -name a.ts -delete',
  'sed -i s/a/b/ a.ts',
  `rm -rf ${tmpdir()}`,
  `rm -rf ${closed}`,
  'git push',
  '/bin/bash -c "npm install"',
  // Another script with the same end of its path.
  `echo a | xargs node /tmp/x/${SCRIPT} status`,
  `node docs/${SCRIPT} status a.ts`,
  // Another folder.
  `cd /tmp/x && node ${SCRIPT} status`,
  'cd /tmp/x && git status',
  'cd app && git status',
  'cd a/b/c && rm -rf ../../../../../work',
  'cd ~/a/b/c && rm -rf ../../../work',
  'cd /tmp && echo x > ~/x',
  'cd / && ls',
  'for f in a b; do cd ..; done; ls',
  // Commands behind a heredoc, a comment or quotes.
  "cat <<'EOF'\nEOF\nrm -rf ~/work\nEOF",
  "cat <<'EOF'\n EOF\nEOF\nrm -rf ~/work",
  "cat <<'EOF'\nno end",
  `echo "$(cat <<'EOF'\nEOF)"; rm -rf ~/work; echo "\nEOF\n)"`,
  `echo "<<'X'"\nrm -rf ~/work\nX`,
  "ls # it's\nrm -rf ~/work #'",
  `echo 'a $(ls "' ; rm -rf ~/work ; echo '")'`,
  // Names that change other commands, and names that run one.
  'for HOME in /tmp/x; do git status; done',
  'for path in /tmp/x; do ls; done',
  'path=/tmp/x; ls',
  'echo /tmp/x | while read PATH; do ls; done',
  'printf -v PATH /tmp/x',
  'f=-v; printf $f PATH',
  "printf '%d' 'a[$(rm -rf ~/work)]'",
  // What only zsh calculates, changes or writes to.
  "X='psvar[$(rm -rf ~/work)]'; echo $PWD[X]",
  `X='psvar[$(rm -rf ~/work)]'; echo "$PWD[X]"`,
  'f=a; echo $f:F:2:h',
  // Programs that an agent rarely needs, and that can do more than read.
  'test -f a.ts',
  'file a.ts',
  'mktemp',
  `X='; rm -rf ~/work'; bash -c "echo $X"`,
  `p='1e rm a.ts'; sed -n $p a.ts`,
  // Patterns and options.
  `rm -rf ${tmpdir()}/*`,
  `rm -rf ${tmpdir()}/carbonide-?`,
  'sort a.ts --o=b.ts',
  'sort --co=sh a.ts',
  'sort *',
  "cd /tmp/x && find . -e* npm install ';'",
  'cd /tmp/x && rg --pr* a',
  'cd /tmp/x && find . "-"e* npm',
  `cd /tmp/x && echo "$(bash -c 'ls 'a*)"`,
  "bash -c 'ls 'a*",
  "cd /tmp/x && printf a* 'b[$(rm -rf ~/work)]'",
  'rg --hostname-bin ./x --hyperlink-format default a',
  // Reading elsewhere.
  'cat ~/.ssh/id_rsa',
  'grep -r token ~',
  'cat /etc/passwd',
  'grep --file=/etc/passwd a.ts',
  `cat ${'../'.repeat(40)}secret`,
  'X=/etc; cat $X/passwd',
  'cat "$HOME/.ssh/id_rsa"',
  'cat /et*/passwd',
  ''
])('denies %s', (text) => expect(command(text)).toBe(false))

it('allows drafts in the temporary folder, but no edits of a project and no reading elsewhere', () => {
  expect(file('edit', draft)).toBe(true)
  expect(file('edit', join(folder, 'app/page.tsx'))).toBe(false)
  expect(file('edit', `${draft}\n/etc/passwd`)).toBe(false)
  expect(file('read', 'app/page.tsx')).toBe(true)
  expect(file('read', '/etc/passwd')).toBe(false)
  expect(file('delete', draft)).toBe(false)
  expect(command('ls', { grant: 'network' })).toBe(false)
  expect(permits({ tool: 'WebFetch', detail: 'https://example.com' }, folder, closed)).toBe(false)
  // A child thread would work outside of what is measured.
  expect(permits({ tool: 'Delegate', detail: 'Claude, Supervised\n\nWrite the briefs', delegate: true }, folder, closed)).toBe(false)
  // The adapter leaves the subject out when it cannot show all of the command.
  expect(permits({ tool: 'Bash', detail: 'ls\nrm a.ts' }, folder, closed)).toBe(false)
})

it('checks a command in the folder that it runs in', () => {
  const inCursor = (place) => permits({ tool: 'Shell', subject: { kind: 'command', text: 'git status', rest: `in ${place}` } }, folder, closed)
  expect(inCursor(folder)).toBe(true)
  expect(inCursor('/tmp/x')).toBe(false)
  expect(command(`node ../${SCRIPT} status`, { folder: join(folder, 'app') })).toBe(true)
  expect(command(`node ${SCRIPT} status`, { folder: '/tmp/x' })).toBe(false)
  expect(command('ls', { folder: homedir() })).toBe(false)
})

it('allows a write in the temporary folder only when the shell cannot change the name', () => {
  const inDrafts = (text) => command(text, { folder: '/tmp/x' })
  for (const name of ['a.json', "'=node'", 'a=b', '"a b"']) {
    expect(inDrafts(`echo x > ${name}`), name).toBe(true)
    expect(inDrafts(`rm -f ${name}`), name).toBe(true)
  }
  for (const name of ['=node', '~/a', '~+/a', 'a*', '$f']) {
    expect(inDrafts(`echo x > ${name}`), name).toBe(false)
    expect(inDrafts(`rm -f ${name}`), name).toBe(false)
    expect(inDrafts(`mkdir ${name}`), name).toBe(false)
  }
  expect(inDrafts('echo x >! a')).toBe(false)
})

it.skipIf(process.platform === 'win32')('does not follow a link out of the project', () => {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-permit-'))
  try {
    mkdirSync(join(root, 'app'))
    symlinkSync('/etc', join(root, 'app/link'))
    const reads = (text) => permits({ tool: 'Bash', subject: { kind: 'command', text, rest: '' } }, root)
    expect(reads('cat app/link/passwd')).toBe(false)
    expect(reads('ls app/link/../usr')).toBe(false)
    expect(reads('ls app')).toBe(true)
    expect(permits({ tool: 'Read', subject: { kind: 'read', text: join(root, 'app/link/passwd'), rest: '' } }, root)).toBe(false)
  } finally {
    rmSync(root, { recursive: true })
  }
})
