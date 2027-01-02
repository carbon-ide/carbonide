# How fast a project opens in Carbonide and other editors

`npm run perf:editors` opens the same projects in Carbonide, Zed, Cursor and VS Code on one Mac, and prints one table for each project size. It looks at the screen from outside, in the same way for each editor, because the numbers of each app itself start and stop at different moments.

## Results

**Nothing is measured yet.** The tool was written on a computer without a Mac, a screen or the editors. Its parts that need no editor have tests, but the whole has never run, and the part in Swift was never compiled. Expect that the first run needs fixes.

After a run, replace this table with the ones from the tool. Keep the rows where Carbonide is slower.

| Case | Editor | Window | Files usable | Project understood | Understood means | Memory when idle |
| --- | --- | --- | --- | --- | --- | --- |
| | | | | | | |

Then write here where Carbonide is slower, which step takes the time, and what would help. Each fix gets its own ticket.

## Steps

1. Install the editors that you want to compare, and the command line tools of Xcode with `xcode-select --install`. The tool installs nothing. It leaves out an editor that is missing, and says so.
2. Make the release build of Carbonide with `npm ci`, `npm run build` and `npm run dist`. The tool takes the one in `release/` first, and then an installed one. `--carbonide <path>` names another.
3. Set macOS to English, because the tool looks for the Cancel button of the dialog that opens a folder. Use only one screen and disconnect the others, because the tool reads only the main one and never sees an editor on another. Plug in the Mac, and quit all editors and other programs.
4. Compare the options of VS Code and Cursor with `code --help` and `cursor --help`, see [Settings](#settings).
5. Run `npm run perf:editors` in the Terminal app. At the first start, macOS asks for two permissions for Terminal: Screen & System Audio Recording, and Accessibility. Allow both, quit Terminal, and run it again.
6. Zed, Cursor and VS Code each open once with a new profile. The tool prints what to do there, such as closing the welcome page. This happens again only after an update of the editor, or with `--prepare`. Carbonide needs no help for that, so the tool does it alone in each run.
7. Do not touch the mouse or the keyboard until the tables are there. With everything, the tool starts the editors 238 times, without the ones of Zed, Cursor and VS Code in step 6.

For a first try, use `npm run perf:editors -- --sizes small --repeats 1`. `--editors carbonide,zed` measures only these two.

Everything is in `~/Library/Caches/carbonide-compare`. The tables and every single time are in `results`, with a picture of the screen for each start that missed a step. The profiles there can hold the account that you signed in with, so delete the folder when you are done. Also turn both permissions of Terminal off again under System Settings > Privacy & Security, unless you need them for something else, because every program that runs in Terminal can use them.

## What is measured

| Time | From the start until |
| --- | --- |
| Window | The name of the project is in the window |
| Files usable | A file was clicked in the file tree, and its last line is on the screen after scrolling |
| Project understood | In Carbonide, the map is on the screen. In the others, F12 on a function opened the file that declares it |

**The last one is not the same work.** Carbonide reads the whole project for its map. The others start a language server for the open file and what belongs to it. They are in one column because both are the moment when the editor knows the code.

| Case | What it means |
| --- | --- |
| First open | The app starts with a profile that never had the project |
| Second open | The app starts with a profile that had the project open once, without a change since then |
| App already running | The app has another small project open, and opens this one with Cmd+O. Its profile had the project open once |

- **Start and end.** The time starts when the app is started, or with the last key in the dialog. It ends with the picture of the screen that shows the text.
- **Accuracy.** macOS gives up to 60 pictures a second, and reading the text of one takes longer than that. The tool notes the first picture that it skipped, and prints the largest error under the tables. The time to react to a picture, for example before a click, is in the times of every editor. A click is repeated after 1 second and F12 after half a second.
- **Memory.** The sum for all processes of the app, as in the Activity Monitor, once they use less than a tenth of one processor for 6 seconds. That is after the file was opened and, in the others, after go to definition, so the language server counts.
- **Repeats.** 5 for each case, with the median and the range. Each round starts with another editor. Before that, each editor opens the project once without being measured, so the system has the files of all of them in memory.
- **Left out.** When the project was not seen in that open before, the second open and the app already running are not measured. A repeat also does not count when the other project was not seen or the editor did not come to the front. The tool names all of these under the tables.
- **Carbonide starts twice for each repeat.** An open file covers the map, so the map has a start of its own.

### Projects

All of them are made again for each run and committed to git. They have no `node_modules`.

| Size | Project |
| --- | --- |
| Small | `fixtures/mini-next`. It is small enough that its files fit into the file tree of Carbonide, which opens small folders |
| Medium | 2,000 files, built like the large one |
| Large | The 10,000 files of [the speed goals](guide.md#speed-goals) |

Each one gets two more files, `speedcheck.ts` and `lib/speed/target.ts`, with the texts that the tool looks for.

### Settings

Every editor has its default settings and no added extensions. These questions would cover the project or stop the language server, so they are answered before:

- VS Code and Cursor start with `--disable-workspace-trust`, `--skip-welcome` and `--skip-release-notes`.
- Zed has `session.trust_all_worktrees` in its settings. Without it, [a new project starts in Restricted Mode](https://zed.dev/docs/worktree-trust), which has no language servers. It only answers a question, like `--disable-workspace-trust` in VS Code.
- Carbonide has the answer "Not now" to the question about its skills.

The options were looked up online on January 2, 2027:

- Zed documents [`--user-data-dir`](https://zed.dev/docs/reference/cli).
- VS Code documents [`--user-data-dir` and `--extensions-dir`](https://code.visualstudio.com/docs/configure/command-line), and `--disable-workspace-trust` exists. `--skip-welcome` and `--skip-release-notes` were not found in the official documentation.
- The options of Cursor were not checked.

So compare them with what `code --help` and `cursor --help` print before the first run. The tool has them in `scripts/compare/editors.mjs`.

## Which step takes the time

When Carbonide is slower until its map, the tool prints the lines that start with `[map]` from its last start. They have the time of each step. `npm run perf -- <project>` measures the same steps without a window, see [Progress of the map](guide.md#progress-of-the-map). The projects stay in `~/Library/Caches/carbonide-compare/projects` after a run.

## IDX, now Firebase Studio

It is not in the comparison. [Google closes Firebase Studio on March 22, 2027](https://firebase.google.com/docs/studio/migrating-project), and new workspaces and sign-ups ended on June 22, 2026.

## Code

`scripts/compare-editors.mjs` runs everything. In `scripts/compare`, `screen.swift` reads the screen and uses the mouse, `trial.mjs` has the steps of one start, `editors.mjs` has what differs between the editors, `projects.mjs` makes the projects, `processes.mjs` reads the memory, and `report.mjs` writes the tables.
