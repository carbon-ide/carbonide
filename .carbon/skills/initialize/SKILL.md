---
name: initialize
description: Fill in Carbonide briefs, the one-line descriptions of files, functions, classes and methods in .carbon/briefs. Use when a project has no briefs yet, when briefs are missing, stale or needed for new source, including after a finished git pull, merge or similar update, and when someone asks to initialize or fill briefs.
metadata:
  version: "1"
---

# Fill missing and stale briefs

A brief is one short line that says what a piece of code is for. Carbonide shows it on a card. This skill writes the briefs that are missing and renews the ones that are out of date. It does not change any source code.

Read `.carbon/skills/update/SKILL.md` first. Its rules for lines, sources, names and the script apply here too. Only the choice of files differs. If a git merge, rebase or pull is not finished, wait until it is.

## Which briefs

- If the request names files, symbols, capabilities or features, do only those that are missing or out of date. Carbonide's marks `missing` and `stale` mean exactly that.
- Otherwise, look at the project's own source: code (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`), MDX, and the stylesheets that code imports. Leave out dependencies, build output, generated files, tests, and `.env` files.
- After a git update, look at the files that it changed or added.

Write briefs for capabilities and features only when Carbonide's request names them and lists their members.

## Steps

1. Run `status` from the update skill on those files:

   ```bash
   node .carbon/skills/update/scripts/briefs.mjs status "lib/greet.ts" "app/blog/[slug]/page.tsx"
   ```

   It prints the version of each file, which the draft needs, and lists only saved briefs. `no saved briefs` means that the whole file is missing them. For other files, compare the list with the top-level functions, classes and methods in the code, because a new one is not listed.

2. Read the code of each file that has a missing or out of date brief.
3. Draft an entry for the file and for each of its top-level functions, classes and methods that is missing or out of date. If the request names symbols of the file, draft only those:
   - Missing: write a `line`.
   - Out of date, and the line is still true: use `"confirm": true`.
   - Out of date, and the line is no longer true: write a new `line`.
   - Current: leave it out of the draft.
4. Save the draft with `write`, as the update skill describes. In a large project, save one folder at a time, so one mistake does not hold up the rest.
5. Run `status` again. Tell the user how many briefs you wrote and confirmed, and name any that the script kept because a person edited them.
