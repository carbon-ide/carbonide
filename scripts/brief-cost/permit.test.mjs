import { tmpdir } from 'node:os'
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
  'git status --short'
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
})
