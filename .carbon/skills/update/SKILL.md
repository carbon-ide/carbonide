---
name: update
description: Update Carbonide briefs, the one-line descriptions of files, functions, classes and methods in .carbon/briefs. Use once after editing code, MDX files or stylesheets, right before the final reply, and when someone asks for briefs for code you just changed. Skip it when no such file changed.
metadata:
  version: "1"
---

# Update briefs after an edit

A brief is one short line that says what a piece of code is for. Carbonide shows it on a card. Do this once, after your last edit and before your final reply. If no code, MDX file or stylesheet changed, stop here.

## What to write

For each code file, MDX file, or stylesheet that code imports, that you changed:

1. Write or confirm the brief of the file itself.
2. Write or confirm one brief for each top-level function, class or method whose code changed. Leave out functions inside other functions, constructors, getters, setters, class fields that hold a function (`onClick = () => {}`), and callbacks passed to other calls. MDX files and stylesheets have only the file's brief.
3. Confirm every other saved brief of the file that still holds. If one no longer holds, write a new line for it.

Step 3 matters even though that code did not change. Without it, those briefs can show as out of date.

Code that you renamed or moved counts as changed, so write its brief under the new name or path, or confirm it if `status` already lists one there. Do nothing for the old name or path if it is gone.

Write briefs for capabilities and features only when Carbonide's request names them and lists their members. Only Carbonide knows the members.

## How to write a line

- Use at most 60 characters, on one line.
- Say what the code is for, not what each line does.
- Read the body before you write. Describe what the code does now, not what its name suggests.
- Keep the old line if it is still true. Confirm it instead of rewording it.
- Do not write a fuller explanation anywhere. There is only `line`.
- Never put a secret in a brief, such as a key, token or password.

Use only these sources: the code and its comments, the nearest README, docs that name the file, and direct neighbours, which are the files it imports and the files that import it. Never describe code from another brief, because mistakes would spread.

## Names

- A function or class goes by its name: `greet`, `Button`.
- A method has its class in front: `Button.render`.
- The second one with the same name in the file gets a number: `greet#2`. The third is `greet#3`.
- An unnamed `export default function` is `default`.

## Save them with the script

Always use the script. Never edit the JSON in `.carbon/briefs` yourself, because the script works out the hashes and protects lines that a person edited.

Run each command on its own, including git commands. Do not join commands with `&&`, `;` or `|`, because an agent that may run only this script gets the whole line refused.

Run these from the project root, the folder that holds `.carbon`. Write source paths from that root too, in quotes, because names such as `[slug]` mean something to a shell.

1. List the version and the saved briefs of each file:

   ```bash
   node .carbon/skills/update/scripts/briefs.mjs status "lib/greet.ts" "app/blog/[slug]/page.tsx"
   ```

   Each brief is `current` or `out of date`, and may be `edited by a person`. The script compares whole files, so after an edit every brief of that file is listed as out of date until you write or confirm it.

2. Read the code after `status`, not before, because someone else may have changed it since your edit.

3. Write a draft to a new file in the system's temporary folder, not in the project. Put something random in its name, because other agents may save drafts there at the same time. Give each file the `version` that `status` printed before you read it, so the script notices a later change. Give each brief either a `line` or `"confirm": true`:

   ```json
   {
     "files": {
       "lib/greet.ts": {
         "version": "<version from status>",
         "brief": { "confirm": true },
         "symbols": {
           "greet": { "line": "Builds the greeting for a visitor" },
           "Button.render": { "confirm": true }
         }
       }
     }
   }
   ```

   Only when Carbonide's request names a capability or feature, add it with exactly the id and members from the request:

   ```json
   {
     "groups": {
       "feat:pages:blog": {
         "members": ["app/blog/[slug]/page.tsx"],
         "brief": { "line": "Lets visitors read blog posts" }
       }
     }
   }
   ```

4. Save it. The script deletes the draft once everything is saved, so do not delete it yourself:

   ```bash
   node .carbon/skills/update/scripts/briefs.mjs write "<path of your draft>"
   ```

## What the script answers

- `Nothing was saved`: the draft was refused. There is one line for each problem. Fix those entries and run `write` again. The draft is still there.
- `is not at the version in the draft` or `changed while its briefs were checked`: the code changed. Run `status` again, read the file again, correct the version and the lines, and run `write` again. Never change only the version.
- `A git operation, such as a merge or rebase, is not finished` or `Git could not check the project for conflicts`: do not try again now, and do not finish or abort the git operation for this. Tell the user that the briefs still need an update afterwards.
- `Kept ...: a person edited this line`: that line stays as it is. Do not try to replace it. If it still holds, confirm it. If it is wrong, tell the user.
- `has conflict markers`: git has not finished merging that brief file. Tell the user, and do not repair the JSON yourself.
