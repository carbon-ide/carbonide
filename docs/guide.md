# Carbonide guide

TypeScript + Electron shell for Carbonide.

This is the Stage 2 product window: a branded Carbonide app that talks to a local Node host, opens a Next.js folder, and draws the project graph on the center canvas. The panel on the right is a chat with a coding agent, and the panel at the bottom has your terminals. The editor comes later.

## Requirements

- Node.js `^22.13.0`, `^24.0.0`, or `>=26.0.0` (odd-numbered releases such as 23 and 25 are unsupported)
- npm

## Install

```bash
npm install
```

The one font, Spline Sans Mono, is part of the repository and of the build, with its license (SIL Open Font License 1.1) in `src/renderer/public/licenses/`. The logo is a tile from the periodic table: the letter C, and six hexagons for carbon, element number six.

## Run

```bash
npm run dev
```

Or use the launcher. It detects the current OS, prepares Electron for that OS, and starts the app:

```bash
npm run launch
```

On WSL the launcher asks whether to start WSL Linux or native Windows. Pass `--linux` or `--windows` to skip the prompt. `./scripts/run-wsl.sh` runs the same launcher.

The app opens a Carbonide window in the light or dark mode of the computer. Without a project it shows the start screen, see below. Use **Open a folder** and choose a Next.js folder such as `fixtures/bike-depot`, or choose **Try the sample project**. The map in the center shows the pages of the app, or its files as cards, see [Map and files](#map-and-files). Saving a file in that folder writes `project.changed` to the console and rebuilds the map. Default card positions come from the graph. Cards you drag are stored in Carbonide's app data, one file per project.

An agent run edits a git worktree, or a copied folder when the project is not a git repository or the opened folder is ignored by the enclosing repository. When you open a subfolder of a repository, the worktree holds the whole repository, and the agent can read files outside the subfolder, because its working directory does not limit what it can read. The open project, map, and briefs stay unchanged until you accept or discard. Accept combines the agent's edits with whatever changed in the open project since the run started, line by line, with or without git. Where both changed the same block of neighbouring lines, the agent's version of the whole block wins. Where a file such as an image cannot be combined by line, the agent's version of the file wins. Carbonide then keeps a backup of the replaced file next to its run data, and names the file and the backup folder in the run list. An interrupted Accept is finished the next time Carbonide starts. If that is not possible, the run stays listed and you can accept again or discard it. The next start and another Accept both finish exactly the edits you reviewed. Until then, no agent can start, resume, or continue in that run. When the isolated copy was edited after the review, the run is accepted without those newer edits and its copy is kept. The run list says so, shows where the copy is, and offers **Remove copy**, which asks once before it deletes them. No agent can work in a finished run, even while its copy is kept. Discard does not undo edits that an unfinished Accept already applied, so Carbonide names those files before it deletes their originals. If the saved state of the Accept cannot be read, the run list says so, and you can only discard the run. When the file itself may be fine, the message says to restart Carbonide first. When a file changed after its edits were applied and Carbonide cannot tell whether they are still there, it names the file, and the next Accept keeps that file as it is. Ignored files created by the run are not applied. Discard removes the isolated copy. Stop, Accept, and Discard first end any agent that still works in the run's folder, and change nothing when it does not end in time. An agent counts as ended only once its process and the processes it started are gone, so anything it left running in the background is ended with it. Such a process is first asked to stop, and killed about a second later. There are two exceptions. A background process that a Cursor agent left can keep running and writing in the run's folder until you close Carbonide, because the Cursor SDK does not say which run started it. On Windows, a background process is not found once the shell that started it has exited, so it can even outlive Carbonide. End such a process yourself before you accept or discard. Leaving the project cancels its agents too, but waits only a short time for them. Closing Carbonide takes about 5 seconds at most. In that time it ends all agents that it can, also those that are left from a crash, and kills those that do not react. After a crash of the host they are ended before the next host starts. If Carbonide cannot confirm that, the next host still starts, and Carbonide looks for them a few more times in the background. Until they are gone, Accept, Discard, and a chat message that goes on in a run from before the crash look for them again for up to about 4 seconds, and do nothing while one can still be writing. Runs that started after the crash are not held back. When the process list shows what is left, the message names at most three of these programs with their process numbers, and then only says how many more there are. These later looks only end a process that is surely part of an agent, because another program can have its process number by then. So a process that Carbonide cannot be sure about, or cannot end, such as one that was started with sudo, holds back these actions until you end it yourself. Restarting Carbonide releases the hold, because Carbonide does not remember such a process after a relaunch. If it still runs then, it can still write in the run's folder, so end it before you accept or discard. Carbonide does not commit.

### Start screen

While no project is open, one panel fills the window. The sidebar, the chat and the bottom panel stay closed until a project opens. When the folder of an open project goes missing, its threads stay on screen instead. The settings and the themes that you edit open in tabs next to the start screen, and stay open when a project opens or closes.

**Close project** in the **File** menu and in the command palette brings the start screen back, also when the folder of the project is missing. Like opening another project, it stops the agents that work in the project. Its threads, its layout and the changes that wait for Accept or Discard stay, and are there when you open it again. The next launch then shows the start screen. When you close the app with a project open, the next launch opens that project.

- **New project.** Describe what you want to build, and choose where the folder goes, the model and the effort. New folders go in `~/projects` until you choose another place. The exact folder is shown before you send. Sending creates it with `git init`, opens it, and starts a thread with your message in the normal default mode, Supervised. If the agent does not have that mode, the message waits in the composer until you choose one. Carbonide only opens Next.js apps, so while the project has no code, the agent is told to build one with its `package.json` in the root of the project. A folder that already has files is never used. A number is added to the name instead.
- **Open a folder.** The folder must be a Next.js app, or a new Git repository without any code yet. A repository without a `package.json` counts as new while its root holds only entries that start with a dot, `.md`, `.mdx` and `.txt` files, and files such as `LICENSE`, `NOTICE` and `README`. You can also drop a folder on the window.
- **Clone from GitHub.** Paste an `https` or `ssh` address, also in the form `git@github.com:owner/name.git`. Git on this computer clones it with the sign-in that it already has. Carbonide never asks for a token, and refuses an address that has one. Canceling, closing the window, or a failure removes only what the clone created. Once the clone is complete and its project opens, it stays on disk and there is nothing left to cancel. A clone that is not a Next.js app stays on disk, and the message says where.
- **Try the sample project.** Opens a copy of `fixtures/bike-depot`, so the original stays as it is.
- **Recent.** Up to 8 projects with their changes to review, whether an agent works in them, or when they were last opened. A missing folder can be removed from the list. The arrow keys move between the rows.
- **Agent runs.** Every run that is still kept, from any project, with its isolated copy. You can stop or discard it here also when its project does not open any more. To accept it, open its project first.
- **Agents on this computer.** Which of Claude Code, Codex and Cursor can be used, and a button to add, update or sign in to the others. See [Adding an agent](#adding-an-agent).

`src/renderer/src/StartScreen.tsx` is the screen, `src/main/new-projects.ts` makes the folders, `src/main/git.ts` runs Git, and `src/shared/start.ts` checks names and addresses.

### Window

- **Title bar.** The menus, the field in the middle, which opens the command palette, and the buttons that show or hide the sidebar, the bottom panel and the chat. The menus, the palette and the shortcuts share one list of commands, but the **Edit** commands are not in the palette. **Settings** is in the **File** menu. The status of the chat stands next to the menus when you turn that on.
- **Center.** The map, and tabs for files, for the settings and for each theme that you edit. The button on a tab or the Delete key closes it. Drag a tab to move it, or press Ctrl+Shift with the left or right arrow key.
- **Settings.** Every change counts at once and is remembered. The search looks through all sections. **Appearance** also has the code font, the text size, which changes the whole window, and a button that gives the panels of the open project their first sizes. The list of fonts has only the ones that this computer has.
- **Sidebar.** **Files** shows the project tree. Files that wait for a review are marked with their added and removed lines. A file that several runs changed has a row for each run. A click opens a file in a tab, in the version of that run. In a project with more than 10,000 files and folders, the rest is read when you open a folder or choose **Show more files**. **Changes** lists the files that wait for a review by the thread that they come from, and a dot on its icon shows that there are some. A click opens the file on the map with its changes. **Accept** and **Discard** are the same as in the chat and count for the whole run. **Threads** lists the threads of the project. **Search** finds text in the files of the project, with match case and whole word, and a click opens the file at that line. It leaves out what Git ignores, binary files, files over 2 MB and links, and shows up to 1,000 lines. `src/host/search.ts` does the search.
- **Bottom panel.** What the pages flow says about the app, while the map shows it, your terminals, the tests of the project, the console and the problems.
- **Status bar.** The checked-out branch, the threads that need your answer or else the changes to review, and which agent is connected. The heartbeat of the host is in the tooltip of the agent.
- **Sizes.** Drag the edge between two panels. A double-click on it, or Enter, brings back the default size. Arrow keys move it, and Home and End go to the limits. A panel that you drag far below its smallest size closes, and its button brings it back at its last size. Carbonide remembers this for each project. In a small window the panels give way before the center does, without changing the saved sizes.

| Shortcut (Cmd on macOS) | What it does |
| --- | --- |
| Ctrl+K | Open the command palette |
| Ctrl+O | Open a project |
| Ctrl+, | Open the settings |
| Ctrl+N | Start a new thread |
| Ctrl+B | Show or hide the sidebar |
| Ctrl+J | Show or hide the bottom panel |
| Ctrl+` (also on macOS) | Show or hide the terminal |
| Ctrl+Shift+B | Show or hide the chat |

`src/shared/panels.ts` has the default sizes and limits, `src/renderer/src/shell` the parts of the window, and `src/renderer/src/mapView.ts` keeps the same part of the map on screen when the center changes size.

### Map and files

The map has two views, **Flow** and **Files**, and the switch is above it. A project with pages opens on Flow. One without pages, or with more than 60, opens on Files. Carbonide remembers your last choice for each project.

**Flow** shows the pages:

- **Cards.** Each page is a card with its address, its brief, and the other files of Next.js in its folder. Cards cannot be moved, because their column has a meaning: further right means more clicks.
- **Select a page.** One click or Space selects a page. The shortest way from the start to it lights up, the pages that it has links with stay readable, and the rest dims. A double click, Enter or **Open** on the card opens its file. A click on the empty map or Escape clears the selection. While the keyboard is on the map or in the page tab, Escape does not stop a running agent.
- **Lines.** The label says what you click. A dashed line sends you on without a click. Links between two features show only while one of their pages is selected, except from the pages of the start.
- **Sign-in and menus.** An area holds the pages that need sign-in, and says where you go without it. A vertical bar stands for the links of a layout.
- **No link found.** Pages without a known way from the start stand apart. Those with a link from somewhere else are under **No way from the start found**, and error pages are under **Needs no link**. Something that Carbonide cannot read can still lead to the others.
- **Page tab.** For a selected page, the bottom panel says step by step how you get there, which other links lead to it, and where its own links lead. Choose a page to select it on the map, or the button next to a link to open its line in the code. Without a selected page, the panel lists the pages without a link or without a way from the start, and the links that could not be read or that lead to no page. Choose one to open the file at that line.

The parts of a page are what its code clearly shows:

- **Listed.** The components that the page shows, and the functions of the project that load or change something. The code has to call a function directly, wait for it with `await`, `then` or `Promise.all` (with a list or a direct `map`), or run it from an event in JSX. Calls through other functions of the project count too.
- **Unclear.** A function is marked as unclear, with a reason, when the code runs it but does not show what it is for, or when a hook or an element of a package gets it, as in `useQuery({ queryFn: getBikes })`.
- **Left out.** Functions whose run depends on other code: collected in a list first, handed to another function of a package, run in batches, or started without anything that waits for their result. A missing part is better than a wrong one.

**Files** shows every file:

- **Cards.** Each file is a card with its route, method or function, its file name and its brief. The lines have only right angles and show which files use each other. A line to a changed file has an arrow and another color.
- **Changes.** A file that waits for a review opens on the map with its changes. **Accept** and **Discard** are the same as in the chat and count for the whole run, so they say how many files that is. **This change** hides every file that the change does not touch, that uses none of the changed files, and that none of them uses.
- **Large projects.** With more than 60 files, folders become cards. The number on a line says how many links it stands for. Open a folder to see what is inside. The path above the map leads back.
- **Keyboard.** The arrow keys go from card to card, and Enter opens one. Shift with an arrow key moves a card. `+` and `-` zoom, and `0` shows the whole map.
- **Files in tabs.** A file opens read-only, with what it does, what it uses, and what wraps or uses it at the side. A changed file shows the version of its run, and you can switch to the one in the project. The open files come back with the project.
- **Ask about lines.** Click a line, drag over more, or use the arrow keys with Shift. **Ask about line 13**, or Enter, attaches the lines to your message in chat.

`src/renderer/src/map` has the cards and their places, `src/renderer/src/map/flow` the pages flow, and `src/renderer/src/files` the open files. `src/renderer/src/runRules.ts` decides what can be done with a run, for the map and for the chat.

### Themes

**Appearance** in **Settings** has the mode (System, Light or Dark), a light theme and a dark theme. System follows the computer while Carbonide is open. The arrow keys show a theme in the whole window, Enter chooses it, and Escape goes back. Monochrome Light and Monochrome Dark, the look of the website, are the default. Carbonide Light, Carbonide Dark, Graphite and Docs are built in too. They cannot be changed, only copied. They are theme files like your own, in `src/shared/bundled-themes`, and only come with the app.

- **New theme** makes a theme file that builds on the current theme and opens it in a tab, with the colors on the left and the file on the right. The whole window wears it until you close the tab or go to the settings. Both sides save the same file, and what you save in another editor shows up here too. A text that is not a working theme is not saved until it is one. When another app changed the file in the meantime, you choose which text counts. Closing the tab, closing or reloading the window, and quitting ask first when that would lose a text that is not saved.
- **Contrast.** Text with a contrast under 4.5 to 1 on its background gets a warning. It is saved all the same.
- **Share** saves a copy of the file where you choose. To use a theme that you got, put it in the folder that **Open themes folder** shows.
- **Add from VS Code** takes a theme file or a theme of a VS Code extension on this computer, and says how many colors were matched. The other colors come from Carbonide Light or Carbonide Dark. Carbonide looks at the extensions only when you open this dialog. It reads only theme data, runs no code of an extension, follows no `include` out of the extension's folder, and loads nothing from the internet.
- **Ask an agent.** You can ask for a theme in chat when the agent takes MCP servers. It gets the format from Carbonide and writes the file with its own tools, under the permission mode of the thread.

You can also write a theme yourself. Save a JSON file in the `themes` folder of Carbonide's user folder (Electron's `userData`, where `carbonide-state.json` is too), for example `themes/kelp.json`:

```json
{
  "name": "Kelp",
  "type": "dark",
  "extends": "carbonide-dark",
  "colors": { "app.background": "#0E1B1C", "text": "#E2EFEA" },
  "code": { "keyword": "#F2A6C0" },
  "changes": { "added": "#1F4A3B" }
}
```

- `name` and `type` (`light` or `dark`) are required.
- `extends` is the file name of another theme without `.json`, or `monochrome-light`, `monochrome-dark`, `carbonide-light`, `carbonide-dark`, `graphite` or `docs`. Colors that you leave out come from there. Without `extends` they come from Carbonide Light or Carbonide Dark, by `type`.
- The names of the colors are in `THEME_SECTIONS` in `src/shared/themes.ts`. A color is `#RGB` or `#RRGGBB`. Other names are ignored, and **Settings** says so.
- `terminal` can set the 16 terminal colors, for example `"terminal": { "ansiRed": "#F28B82", "ansiBrightRed": "#FFB4AB" }`. The names are in `TERMINAL_COLORS` in the same file. Colors that you leave out come from the other colors of the theme.
- Saving the file updates the open app. If the file is broken, the last working colors stay, and **Settings** and the console say which file and value is wrong.
- A file can have 64 KB. A link that leads out of the folder is not read.

`src/main/themes.ts` reads the folder, `src/main/theme-files.ts` makes and saves files, and `src/main/vscode-themes.ts` reads VS Code themes. The settings and the editor are in `src/renderer/src/settings`.

### Terminal

A terminal runs your own shell in the project folder. The list at the right of the panel has all terminals of the project, up to 20. A green dot marks one with a running program, and the terminal is called after that program until you rename it (double-click, F2 or the pencil).

- **Keys.** The shell gets every key that it can use, also Ctrl with a letter, Alt and the F keys. The shortcuts of the window work again when the focus is elsewhere. Ctrl+` hides the terminal and gives the keyboard back to where it was, so use it to leave the terminal without a mouse.
- **Copy, paste and search.** Ctrl+Shift+C, Ctrl+Shift+V and Ctrl+Shift+F, or Cmd+C, Cmd+V and Cmd+F on macOS. On Windows, Ctrl+V pastes too, and Ctrl+C copies when something is selected. Carbonide asks before it pastes several lines, unless the program takes them as one text.
- **Links.** Ctrl+click, or Cmd+click on macOS, opens a link in the browser. Only `http` and `https` links open.
- **Closing.** Programs go on while the panel is hidden or shows another tab. When a program still runs, closing the terminal, the project or the app asks first and then stops the program with everything it started. Carbonide names what did not end, and asks and tries again when the project or the app closes. If the system cannot list its programs while a terminal closes, Carbonide says so and asks again later, but it may then find only the shell itself. A program that detached itself from the terminal, such as the server of `tmux`, goes on. Reloading the window ends all terminals. If Carbonide loses the project by itself, for example after a fault of its host, the terminals stay until you close the project or open another one. On Windows, a background program is not found once the program that started it has exited.
- **Screen readers.** On Windows and macOS, the terminal is read to a screen reader while one is in use. Linux does not tell Carbonide about one, so turn on **Read the terminal to a screen reader** in **Settings** there. While the terminal is read, text from the emoji panel and from dictation does not reach the shell.
- **Agents.** Agents cannot read a terminal or type in it. Select a part of the output and choose **Add to chat** to attach it to your message.
- **Secrets.** API keys that Carbonide uses for agents or thread titles are not in the environment of the shell.
- **Limits.** A terminal keeps the last 10,000 lines. The output is not saved to disk.

The shells run in the main process (`src/main/terminals.ts`) through the native module `@lydell/node-pty`, which has ready builds for Windows, macOS and Linux on x64 and arm64. `npm install` fetches the one for the current system. The build does not bundle it, so the downloads have it in `node_modules`, unpacked next to the asar file. An app for native Windows that is started from WSL uses the `node_modules` of WSL, which has only the Linux build. There the panel says that the terminal cannot start.

### Tests

**Run tests** in the **Tests** tab of the bottom panel runs the `test` script in the `package.json` of the project, with the package manager of the project and your own shell. Bash and zsh also read `.bashrc` or `.zshrc` for it, so a package manager that is set up there is found. On Windows it is the command prompt, which does not read a PowerShell profile. Nothing else starts it.

- **Results.** For Vitest and Jest, the tab lists the tests by file. Choose a failure to open its file at the line. Carbonide adds arguments to the script that make the runner also write its results to a temporary file, and these replace the reporters in a Vitest configuration for that run. This works when the runner is the last command of the script, as in `tsc && vitest run`. For any other script, such as `vitest run && eslint .` or `npm run test:unit`, the tab shows the output and whether the script passed.
- **Name of the tab.** It shows how many tests there are, and in red how many failed.
- **Changed files.** The tab says when files changed since the run started. The tests can have written these files themselves.
- **Stop.** It ends the script with everything it started. What the script leaves running when it ends by itself is ended too. Closing the project, reloading the window and quitting end the tests without a question.
- **Chat.** **Add to chat** attaches a failure to your message. Agents get nothing of the tests without it.
- **Secrets.** API keys that Carbonide uses for agents or thread titles are not in the environment of the tests.
- **Limits.** The tab keeps the last 200,000 characters of the output, and lists up to 10,000 tests.

`src/main/tests.ts` runs the script, `src/main/test-script.ts` finds the runner, `src/main/test-report.ts` reads the results, and `src/renderer/src/tests` is the tab.

### Chat

Write in the panel on the right to start a turn, for example to ask for a change or for an explanation of a node. **Stop turn** cancels it. A turn starts only when you send a message, never because of a git update or another project change.

- **Agent.** Pick the model, its effort, and the permission mode under the message. **More options**, the plus next to **Send**, has the provider, the speed when the model has one, attaching, drafts, and other ways to send. Only vendors with a working login that allow Supervised or Auto-accept edits are listed. If none is ready, you cannot send, and the chat offers to add one or sign in. Carbonide does not read, store or pass on credentials. A new thread uses the project's default model if you set one, otherwise your last choice, otherwise the first vendor that is ready, in the order Claude, Codex, Cursor. Until you pick a model, Carbonide sends none, so the model and effort from the vendor's own configuration apply. The picker shows this as "Set in Claude" or "Set in Codex". For Cursor it shows "Automatic", and the first model that Cursor lists applies.
- **Changing the model.** The transcript stays when you change the model or provider. Another model of the same provider goes on in the same session. Another provider, or a model whose context window may be too small, starts a new session in the same isolated copy. So does going back from a chosen model to "Set in Claude" or "Set in Codex", because the earlier session could keep the chosen model. The new session gets your first request and the latest messages as text, with the agent's questions, your answers and what you wrote with a denial, but without tool output, reasoning, attached files and secret answers. Your new message is never shortened. When messages are left out, the full conversation is in a private file in the temporary folder that the agent can read, though it may ask you first. The file is removed when the project closes.
- **More model options.** Add a Claude or Codex model that is not listed, by its ID and a display name. Tick other models to send the next message to each of them too, in a new thread of its own. The current thread gets the message as usual. Each new thread starts in the default permission mode of the project.
- **Usage.** The line under the message shows how full the context window is, and the usage limit of the model that is closest to its end, when the vendor reports them. **More options** lists every limit. Reading the limits starts no turn. Cursor reports neither. **Usage** in the thread tools shows the same numbers for it and what was last reported in the other threads of the project, also after a restart. Carbonide only shows usage, and never redeems reset credits.
- **Effort shortcuts.** Set keys that raise or lower the effort in **Settings**. None are set at first. While the effort is "Default", they do nothing, because the vendor does not report which level that is.
- **Edits.** The first turn starts an agent run, and the later turns go on in the same isolated copy. When a turn ends, the run is ready to accept or discard. After that, the next message starts a new run and a new session, which gets the earlier messages as text.
- **Review box.** When a run is ready, a box under the messages lists its files with their added and removed lines, next to **Discard** and **Accept**. **Show on map** opens the map where all of its files have a card: the files themselves, or in a large project the folders that hold them when they are in several. The button is there when at least one file is on the map. **About this run** has the folder of the isolated copy.
- **Changes.** **View changes** under a message shows how the files of the isolated copy changed during that turn. Changes of an earlier turn, or of a git pull in your own project, are not in it. When a git pull ran in the isolated copy during the turn, for example because the agent started it, the files that it brought in are listed too. **Open changes** on the run also compares the isolated copy with its last commit or with a branch, and shows the last 50 commits that are on no remote. The comparisons with the last commit and with a branch do not show a change of only line endings, but **View changes** does. They also do not show a change of only the newline at the end of a file, which **View changes** shows, and on Windows they can list an untouched file with the `-diff` attribute. They can list files that nobody changed: files that a git filter of your own, `ident` or `working-tree-encoding` changes for a commit, permissions with `core.fileMode=false`, files that a sparse checkout leaves out, links that the isolated copy writes differently, and committed files that a new ignore rule covers. A run without git has only the changes of each turn. You can choose one column or two, search, and hide changes of whitespace. When there are many changes, the later files start closed. **Settings** has colors for color blindness, which are blue and orange in the built-in themes, and files that start closed.
- **Message actions.** **Quote**, **Fork from here**, **Edit from here**, and **View changes** appear when you point at a message or reach it with the Tab key.
- **Review comments.** Click a line number in the changes or in a file, or choose **Comment**, to write about it. The comments become chips and go with your next message. Changes of a run that the agent of the open thread does not work in take no comments.
- **Files.** Click a file name with a line number in a reply of the agent, such as `app/page.tsx:12`, a file in the changes, or the file button in the thread tools. Any other file name in a reply opens the read-only preview, and **Open in Files** goes on from there when the file is in the project. Markdown, JSON, HTML, CSV, PDF, and ZIP files have a preview. HTML runs no scripts and loads nothing. Every file opens read-only. To change one, write a comment or a message to the agent. A file outside the open project and the isolated copy opens only in the preview, which says that it is outside. A path to another computer, such as `//host/share`, is not opened at all unless it is in one of those folders, because on Windows that would send your login there.
- **Going back.** **Edit from here** removes a message and everything after it from the thread, and puts the message back in the message field. It can also put the files of the isolated copy back as they were before that message, including your own edits since then. Files that the `.gitignore` rules from that time ignore stay as they are. Newer files that only a later rule ignores are deleted. A run in a copied folder instead of a git worktree does not use `.gitignore`, so there ignored files such as `.env.local` are put back too, and newer ones are deleted. Tool folders such as `node_modules` stay as they are, and nothing outside the isolated copy changes. Commits and staged edits in the isolated copy stay too. When the agent committed after that message, **Uncommitted changes** therefore shows the undone edits in reverse. Claude and Codex go back in their own session, with or without the files. If the agent cannot do that, as with Cursor, or with Claude after a compaction, the next message starts a new session with the messages that are left as text. Before each message, Carbonide saves the files under `refs/carbonide/checkpoints` in your repository, so your branch gets no commit. This stores the full content of the files, also of downloaded git-lfs files, so a project with large files needs that space a second time. Accept and Discard remove these refs with the run. When git cannot remove them, or the project's own git config defines a hook, the run stays in the list and names the refs that stay. Once the refs are gone, git frees the space when it next cleans up old objects, by default after two weeks or more. For a run in a copied folder, the checkpoints are next to the run data.
- **Permissions.** The modes are Supervised, Auto-accept edits, Auto, and Full access. The chat offers only the modes that the agent enforces itself. Auto with Cursor is the exception: a Cursor team can turn its review off, and Carbonide cannot see that, so the chat warns you when you choose it. A request shows the whole command or path, and what it changes when Carbonide can tell. **Allow once** and **Deny** answer only that request. **Always allow** also allows the very same request later in that thread, until you change its permission mode or close Carbonide. It is there only when the agent says exactly which command or path it means, and the request shows the whole change. Carbonide never answers any other request for you, except to start a child thread after you chose **Always allow in this project**. A new chat starts in Supervised, or in the default that you set for the project in **Settings**. That default belongs to the folder, so another folder at the same path starts in Supervised. When you change the provider, the modes on offer change with it. If the new agent does not have the chosen mode, the chat goes back to Supervised, and if it does not have that either, you choose one before you can send. While no agent is ready, the rail shows no mode and sends in Supervised. When you type a reply while an approval waits, the reply declines it and goes to the agent. If the agent does not get the reply, the rail says so and offers **Send reply again** when the turn ends, unless you stopped the turn or the agent cannot resume its conversation. If no answer came, the reply is marked as described under **Queue or steer**.
- **Activity.** Each command, edit, search, or other tool call has a short line, such as "Edited greet.ts +2 -1" or "Ran npm test, 12 passed". The line opens to the full command or path, the output, and the diff. Files that the agent read one after the other share a line. A line shows a result only when the output says it for certain. **Tool calls** in the thread tools chooses what to show. **Hide successful** keeps calls that failed or still run. **Hide all** hides every call. **Zen** also hides reasoning and every agent message but the last of each turn. Approvals, questions, and errors of the turn always show. **Find in chat** shows hidden entries for as long as they match.
- **Math.** LaTeX in a reply shows as math, between `$` or `\(` and `\)` in a line, and between `$$` or `\[` and `\]` on its own. Code stays as it is. Quotes and **Find in chat** use the LaTeX source.
- **Visuals.** An agent that takes MCP servers can show an HTML page in the thread, such as a chart, with the colors of the app. The page runs in a sandbox. It has no network and cannot reach Carbonide, other pages, or your files. Images from the folder that the agent works in are put into the page when it is published, up to 2 MB together. **Text of the visual** has what the page says, and **Find in chat** looks there.
- **MCP apps.** When Claude or Codex calls a tool that has an interactive page, the page shows below the call. This works for the MCP servers that you set up in **Settings**, and Carbonide opens its own connection to such a server while the turn runs, so a server that is a command runs twice. The page is in the same sandbox as a visual and has no network, so one that loads scripts from the web does not work. Carbonide asks you before the page uses a tool that the server does not mark as read-only, sends a message to the agent, or saves a file, in every permission mode. After the turn, you can still view the page, but it can do nothing until the session runs again.
- **Subagents.** A subagent that Claude, Codex or Cursor starts shows in the turn. Open it to see what it wrote and which tools it used, as far as the vendor reports that. **Open subagent** shows it beside the thread, and **Open in main view** shows it in place of the thread. Side chats have the same choice. A subagent takes no messages, so write to the thread. When a subagent needs an approval, the thread asks and names it.
- **Questions and plans.** An answer can include files when the agent asks through a question that takes them. Each question keeps its own files, up to 100 across the questions asked together, and the agent gets their paths. **Cite** quotes the selected part of a plan, or all of it, in your next message.
- **Stopping and going on.** Escape stops the turn too, unless a dialog is open, the chat is closed, or a text field, the map or its page tab has the focus. Another shortcut that you set for it also works in text fields and on the map, but not while a dialog is open or the chat is closed. After an error, **Retry** sends the message again, or asks the agent to continue when it had already begun. When the agent cannot resume its session, for example after an Accept or Discard, it gets the original request again too. If the project folder is missing, put it back and choose **Retry**. At a usage limit, **Resume** appears when the agent can resume its conversation.
- **Accessibility.** A screen reader hears when a turn starts, needs approval, asks something, and ends. **Settings** can add agent messages and the current step, and show the chat status in the window title. From a thread that is not on screen, only its start, its requests and its end are read.
- **Instructions.** Besides the project's instruction files, the session is told where `.carbon/skills/initialize` and `.carbon/skills/update` are, if the project has them. It is told not to use one that you turned off.
- **Leaving the project.** Opening another project stops the running turns. So does closing or reloading the window. Quitting stops them too, and the window stays open meanwhile, so it still saves their last output. The threads and their runs are there again when you open the project, and so is the message that you were writing in each thread. Messages that waited in the queue are then a part of that message.
- **Skills, plugins, and MCP servers.** When the ones that the agent loads from your own setup change, it restarts with them on the next message and keeps the conversation. Claude and Codex each load their own, and Cursor loads none. From a project, chat never loads the MCP servers or plugins of Claude and Cursor, not even in a new run. Codex loads the MCP servers in the project's `.codex/config.toml` when you told Codex to trust the project. These servers and the project's skills reach the agent only with a new run, because it works in an isolated copy. Accept or discard its edits, or start a new thread.

#### Composer

- **Send.** Enter sends and Shift+Enter adds a line. A setting changes this to Cmd or Ctrl+Enter. Markdown is styled while you type, which a setting turns off. The agent always gets the text you typed. Spelling is checked only on macOS, because the window has no network to download a dictionary for the other systems. A message can have 120,000 characters.
- **Attach.** Use the buttons in **More options**, paste, or drag files into the composer. Pasting the full path of a folder attaches the folder. A paste of 32 KiB or more, or one that would pass the message limit, becomes a text file. Cmd or Ctrl+Shift+V pastes it as text anyway. A message takes 100 attachments. An image can have 10 MiB and all images together 80 MiB. Any other file can have 50 MiB. A file or folder with a line break or another control character in its path is refused, because the agent could read the rest of the name as your words. Pasted contents are saved in Carbonide's app data and removed after 30 days.
- **Queue or steer.** A message sent while the agent works waits in the queue, or joins the running turn when the agent supports that. A setting picks the default. Cmd or Ctrl+Shift+Enter does the other one, and so does Cmd or Ctrl+Enter when Enter sends. Queued messages can be edited, sent now, or removed. **Send now** puts the message at the front of the queue, after others that were sent now before it. Each one joins the turn in that order, as soon as the turn can take messages. One that is open for editing waits, and messages sent now after it join the turn ahead of it. When it is clear at the click that the turn cannot take the message, because the agent takes none while it works or the message is for another model, the turn stops and the message goes next. A turn that was itself started for a message sent now is not stopped, so that message gets its full turn. A message that the agent refuses shows the reason and starts when the turn ends. If no answer came, for example because the connection closed, the rail says that it is not known if the agent got the message. Carbonide does not send it again by itself, but **Send again** does. No message joins while `/compact` runs, so it goes next as a turn of its own. Both also happen when the queue is paused. A message sent now that cannot start is an ordinary queued message again. Cursor takes no message with a PNG, JPEG, GIF, or WebP image while it works, but any other file can join. After Stop or an error, the queue waits for **Resume**. Stop also makes the messages that were sent now wait. A message that is stopped before the agent got it goes back to the composer or the queue. Each thread has its own queue, which goes on while another thread is open. When you settle or archive a thread, its queue and those of its side chats and child threads wait for **Resume** too. **Resume** and a new message, also a queued one, bring a settled, archived, or snoozed thread back. A message that refers to another thread always starts a turn of its own. When you pick another model during a turn, the next message waits in the queue, because a model takes effect with a new turn.
- **Context.** `@` adds files, the project path, other threads of the project that are not archived, or a model. **Quote** under a reply or plan takes the selected text, or all of it. **Comment** next to a changed file adds a review comment. After the first message, `@` lists only the models of the provider in the picker, so change the provider there.
- **Skills.** `$`, or `:` with two letters, lists the skills of the project and your own, such as `$initialize` and `$update` for briefs when the project has them.
- **MCP servers of Carbonide.** **MCP servers** in **Settings** adds, edits, disables, and removes the servers that every session gets, next to the agent's own. A change counts from the next message on, which restarts the agent. The agents' own configuration files are never changed. The settings file has the names of the environment variables and headers, but not their values. Those are encrypted with the keychain of your system in `mcp-secrets.json`, and Carbonide saves none when there is no keychain. **Sign in** opens the sign-in page of a server that uses OAuth in your browser. Codex does not support SSE, so it works without such a server.
- **Hidden skills.** **Skills in this project** in **Settings** turns a skill off for the agents that work in the open project. Claude and Codex then do not load it, and the `$` list leaves it out. Cursor loads no skills by itself. When a skill of Carbonide is off, every agent is told not to use it, because the text that Carbonide adds to `AGENTS.md` and `.claude/rules` still points to it.
- **Commands.** `/compact`, `/clear` (also `/new` and `/reset`), `/fork`, `/context`, `/goal`, `/usage-limits`, and `/side`. The list leaves out what the agent does not support. `/goal pause`, `/goal resume`, and `/goal clear` change the current goal. A new goal takes the attachments and the model from the composer. `/clear` opens an empty thread, and the earlier one stays in the list. `/fork` opens a thread that has the whole conversation as context. It keeps the chosen model and starts from the project as it is, without edits that you have not accepted. The attachments and any text after these two commands move to the new thread. Text after any other of these commands stays in the composer. `/side` is described under **Side chats**. Any other command goes to the agent as text.
- **Shortcuts.** **Chat shortcuts** in **Settings** changes the keys to send, queue or steer, stop, find, cite, choose the model or the permissions, open a new thread, and go to another thread. Clear one with Backspace. A key that the window uses, such as Ctrl+B, cannot be chosen. The keys for find, cite, the choices and the threads open the chat when it is closed. F6 and Shift+F6 move between the thread list while the sidebar shows it, the conversation, the message, and what is open beside them. Chat takes no voice input, so it has no shortcut for that.
- **Drafts.** ArrowUp and ArrowDown recall earlier prompts. **Stash** in **More options** puts a draft and its attachments aside, also across restarts. When the agent suggests a next prompt, Tab or Right takes it.
- **Find and preview.** Cmd or Ctrl+F searches the open thread. Images and videos from the agent appear in it. Only those near the visible part are loaded, a few at a time, and all of them together keep 200 MiB at most, so a long thread with many of them opens quickly. A click on an attachment or a file link opens a read-only preview, also for files outside the project. A link with a line number in the project opens at that line in **Files** instead.

### Threads

**Threads** in the sidebar lists the threads of the open project, one for each task. Every thread is a chat with its own agent run, so several can work at once in separate copies, and the open project changes only when you accept.

- **Tabs.** The open threads have tabs at the top of the chat. A dot on a tab shows that its thread, or a side chat or child thread of it, works or needs you. The button on a tab or the Delete key closes it. The thread stays in the list then, and its work goes on. When there are more tabs than fit, they scroll, and the open one stays in view. The buttons next to the tabs start a new thread, open an earlier one from the history, and show the tools of the thread. The tabs are there again after a restart.
- **List.** Threads are in Pinned, Working, Done, and Snoozed. Working also has the threads that wait for you, that reached a usage limit, or whose message is not sent yet. Archived threads are in a closed group at the end. Each thread has one line about its state, such as "Needs your answer", "Running npm test", or "1 file to review". Its child threads are below it, and so are the side chats that work or need a look. Choosing a thread opens its tab. The button next to a thread opens its actions. Drag pinned threads to reorder them, or use **Move up** and **Move down**. Drop files on a thread to attach them to its next message. The search looks at titles, branches, and message text, and so does the command palette.
- **Sending.** **Send in background** leaves a new draft open, and **Send and go to next** opens the next thread. When you tick other models, the open thread gets the message and each other model gets it in a new thread. A thread can go on with another model or provider.
- **Snooze and settle.** A snoozed thread comes back at its time, or earlier when the agent or a child thread needs an approval or an answer, when a turn fails, or when you write in it. A settled thread is in Done. A thread settles after 7 days without use, unless it is pinned or set to **Never settle by itself**. A new message brings it back. Most of these actions can be undone for 5 seconds.
- **Usage limits.** A thread that reaches the limit of its account can resume now, resume at the reset, or be snoozed until then. The settings hold the default. Resuming by itself needs Carbonide to be open with that project.
- **Side chats.** Start a message with `/side` or `/btw`, or select a passage and choose **Ask in side chat**. The side chat knows the conversation so far and opens below it, or next to it when the chat is wide enough. Nothing goes back to the thread until you choose **Add result to thread**.
- **Child threads.** The agent of a thread can hand a task to a child thread, which works in its own isolated copy and has its own message field and its own Accept. Type `@` and pick a model, for example `@codex/gpt-5`, to say which one gets the task. The model of the thread stays the same. A child never uses a wider permission mode than its parent. Because a Cursor team can turn the review of Auto off, a Cursor child of a Claude or Codex thread in Auto starts in Supervised. A child cannot start children of its own. The agent asks before it starts one, unless the thread is in Full access. **Always allow in this project** remembers your answer for this folder, and **Settings** takes it back. The parent stays in Working until its children are done, and it cannot be settled or archived before that. **Stop turn** on the parent stops them too, and so does **Send now** when it has to stop the turn. **Stop child threads** does so when the turn of the parent is over.
- **Forks.** **Fork from here** copies the conversation up to that reply into a new thread. The fork starts from the open project, without the edits that the first thread has not had accepted.
- **References.** **Copy thread reference** in the thread tools gives a link that becomes a chip when you paste it into a message. The agent then gets the messages of that thread.
- **Turns.** Alt+Up and Alt+Down move through the turns of a thread.
- **Titles.** A title comes from the first message. A model writes titles only when you enter an endpoint in the settings that takes OpenAI-style chat completions. It must be on this machine, or use https with your own key in an environment variable whose name ends in `_API_KEY`. Carbonide stores the name of the variable, not the key.

Threads are stored in Carbonide's app data, not in the project. Each project has a folder with one file per thread and a small index, and only the threads that changed are written. A damaged file is set aside with a notice in the console, and the other threads stay.

`src/host/chat.ts` runs the turns, `src/host/handoff.ts` writes the text for a new session, `src/host/delegation.ts` starts and stops child threads, `src/host/delegate-server.ts` offers the tools for that, for visuals and for the theme format to the agents on this machine, and `src/shared/chat.ts` holds the messages between the host and the window. In `src/renderer/src`, `threads/manager.ts` holds the threads with their drafts and queues, `chat.ts` the rules for where a message goes, `modelChoice.ts` the model that it goes to, and `Composer.tsx` the message field. `src/host/checkpoints.ts` saves and restores the files of a run, `src/host/run-diffs.ts` compares them, `src/host/workspace.ts` reads single files, and `src/renderer/src/review` shows all of it.

### Adding an agent

Carbonide downloads no software of Anthropic, OpenAI or Cursor until you ask for it. One agent is enough to start, and you can add the others later.

1. Choose **Add** next to the agent, on the start screen, in the notices of the model picker, or under **Agents** in **Settings**.
2. Carbonide shows the packages, their size, the site they come from, which is `registry.npmjs.org`, and a link to the vendor's terms. Nothing is downloaded before you choose **Download**. If `claude` or `codex` is already installed, you can use that program, and only the missing parts are downloaded.
3. The same dialog shows the progress. You can cancel, or hide it while the download goes on.
4. Choose **Sign in with the browser**. The dialog says when the agent is ready. You do not have to restart Carbonide.

- **Checks.** Carbonide only downloads the exact versions it was tested with, from the fixed list in `src/host/agent-packages.json`, and compares every file with its hash before it unpacks it. It never runs an install script. A page, a project or an agent cannot name a package or an address. A download that fails, is canceled or does not match is deleted and never used.
- **Settings.** **Agents** lists each agent with its version, and can repair or remove it. Removing deletes the files, but not your login, which the vendor keeps.
- **Updates.** The files are in the `agents` folder of Carbonide's app data, so they stay when Carbonide is updated. When a new Carbonide needs other versions, the agent shows **Update**, and cannot be used until you choose it. Nothing is updated in the background.
- **Systems.** Claude can be added on macOS, Windows and Linux, on x64 and Arm. So can Codex. Cursor can be added on the same systems except Windows on Arm, for which it has no package.
- **From the code.** `npm run dev` and `npm run launch` use the SDKs in `node_modules`, unless you added the agent in the app.

`src/main/agents.ts` downloads and checks the files, `src/main/untar.ts` unpacks them, `src/host/agent-folder.ts` finds them for the adapters, and `src/renderer/src/Agents.tsx` has the dialog and the settings.

### Claude

The host drives Claude through `@anthropic-ai/claude-agent-sdk`.

- **Binary.** If you chose your own `claude` when you added the agent, Carbonide uses it. Otherwise the SDK runs the binary from its own platform package. If that package is missing, Carbonide passes the `claude` on your `PATH` to the SDK as `pathToClaudeCodeExecutable`. On Windows that must be `claude.exe`, because the SDK cannot start an npm `.cmd` shim. A `claude` older than 2.1.326 runs chats, but cannot start child threads.
- **Login.** Set `ANTHROPIC_API_KEY`, or sign in from the app, which runs `claude auth login`. Claude keeps the login itself. Carbonide asks `claude auth status` and never reads a credential file.
- **Project settings.** A session loads the project and local settings only when the request sets `trustProject`, because a project's hooks and `.mcp.json` servers run commands without asking. The caller must ask the user first. In a trusted project, `CLAUDE.md`, skills, hooks, and permission rules apply. Otherwise only the user settings load, and `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, and `.claude/rules` are added to the system prompt as text. Files above the worktree are not read. The project's `deny` and `ask` rules still apply then, because they can only restrict. As in Claude Code, that includes `.claude/settings.local.json` at the root of the main checkout, except on Windows, when that root is your home folder, or when the root or its `.git` or `.claude` belongs to another user. If one of those settings files exists but cannot be used in full, the session sends a `warning` event that names it. Other instruction files, such as `AGENTS.md`, are always added there.
- **Rewind.** **Edit from here** drops the later turns from Claude's conversation. It cannot go back past a compaction. Carbonide does not use Claude's own file rewind, because that can also change files outside the isolated copy. Only Carbonide's checkpoints put files back.

### Codex

The host can run Codex through `codex app-server` over stdio. It uses the Codex that you added in the app, and otherwise the `codex` on your `PATH`. Sign in from the app, which runs `codex login`, or run that yourself. Carbonide asks Codex whether you are signed in, does not read Codex's credential files, and does not change its config.

### Cursor

The host can run Cursor through `@cursor/sdk`. Set `CURSOR_API_KEY`, or sign in from the app, which calls the SDK's `Cursor.auth.login()`. The SDK does not use the `agent login` sign-in. Supervised asks before each command, deletion, and MCP call, with one exception: MCP tools that your Cursor team admin put on the team allowlist run without asking. The allowlist matches a server by its name in the session's MCP servers, and can cover all of its tools. The SDK does not ask about file edits, web requests, or image generation, so Supervised turns those tools off, and the agent changes files only through commands you approve. Auto uses Cursor's Auto-review. If your Cursor team admin turned Auto-review off, Auto follows the team's Auto-run setting instead, which can run everything without review or a prompt. Choose Supervised if you need to be asked, and leave out any MCP server on the team allowlist. The Cursor binaries come from the `@cursor/sdk-<platform>-<arch>` package, which comes with the agent that you add in the app, or from `npm install` when you run the code. The downloads contain neither the SDK nor these binaries. On WSL, `npm install` adds only the Linux package, so in the native Windows target, add Cursor in the app, or choose the WSL Linux target.

The SDK works inside the background process. If it does not finish closing a session, **Stop**, **Accept** and **Discard** on that run wait a while and then ask if Carbonide may restart the background process. That ends every agent that is working, and keeps the edits in their runs. The new process starts only once all processes of the old one are gone. If the computer cannot list its running processes, Carbonide waits only for the old background process itself, and a line in the console says that an agent can still be working. **Accept**, **Discard** and messages to existing runs are then held back for as long as the process number of such an agent is in use. That number can also belong to another program by then. Restarting Carbonide releases the hold.

### Component galleries

The Stage 0 component galleries stay available in development at `?gallery=1`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the Electron app with hot reload |
| `npm run launch` | Detect the OS, prepare Electron, and launch the app. On WSL, choose Linux or Windows |
| `./scripts/run-wsl.sh` | Same launcher as `npm run launch` |
| `npm run build` | Compile main, host, preload, and renderer to `out/` |
| `npm run build:skills` | Rebuild the agents' brief script in `.carbon/skills` |
| `npm run typecheck` | Typecheck main/host/preload and renderer |
| `npm test` | Run unit tests. `large.test.ts` reads a made-up project with 300 pages and fails when that gets slow. `huge-project.test.mjs` counts the work in a small version of [the speed test](#speed-goals) |
| `npm run perf -- <folder> [file]` | Open a project in the background process, without a window, and print how long each step takes, the longest wait for an answer and the memory, also for a second open with the saved map and after a change of one file. The file is changed in a copy. `--made-up` instead of a folder makes a large project for it. `--compare` opens the project with and without [the thread](#the-thread) instead |
| `npm run perf -- --huge` | Make a project with 10,000 files, measure it and compare it with [the speed goals](#speed-goals) |
| `npm run perf:project -- <new folder>` | Only make the project with 10,000 files, for example to open it in the app |
| `npm run brief-cost -- small=<folder>` | Fill the briefs of copies of Next.js projects with real agents, and print the tokens and the cost. It uses the plans that are signed in. `--count` only counts the briefs and starts no agent. See [What the first fill of briefs costs](brief-cost.md) |
| `npm run perf:editors` | On a Mac, measure how fast the release build of Carbonide, Zed, Cursor and VS Code open the same projects, and print the tables. It uses the mouse and the keyboard. See [the steps](editor-speed.md) |
| `npm run agents:list` | Write `src/host/agent-packages.json`, the versions and hashes that the app may download. Run it after an update of a vendor SDK, or with `-- --codex <version>` for another Codex. It asks the npm registry |
| `npm run check:agents` | Start the built app without vendor packages in reach, add each agent from its real source, and check that it starts. Downloads several hundred MB. Run `npm run build` first |
| `npm run preview` | Launch the production build |
| `npm run dist` | Make the downloads for this computer in `release/` |
| `npm run dist:check` | Open the packaged app from `release/`, or another one that you name, and check that it works. With `-- --large` it opens a made-up project with about 1,600 code files instead, and prints how long the window stood still |

## Downloads and releases

`npm run dist` builds the code and packs it with electron-builder: a `.dmg` on macOS, an installer on Windows, and an `.AppImage` and a `.deb` on Linux. It works only for the computer it runs on, because npm installs the native part of the terminal for that one. The scripts are in `scripts/dist`.

- **What goes in.** Of `node_modules`, only the `dependencies` in `package.json` are packed. A package that Vite bundles into the interface belongs in `devDependencies`. `contents.mjs` stops the build when a download holds software from Anthropic, OpenAI or Cursor, a package for another system, a test file, or a terminal that could not start. The one exception is `@modelcontextprotocol/sdk`. Anthropic wrote it, but it is the open protocol for MCP servers and no agent.
- **Licenses.** The build writes `THIRD-PARTY-NOTICES.txt` into the resources of the app. It stops at a package whose license does not clearly allow handing it out, or that has no license text.
- **The check.** `npm run dist:check` opens the packaged app with an empty home folder and no agents. It opens the sample project, compares the pages on the map with `fixtures/bike-depot.expected.json`, runs a command in a terminal and the tests in the **Tests** tab, and restarts the app. It needs a screen. On Linux without one, use `xvfb-run --auto-servernum npm run dist:check`.
- **App data.** A download keeps its data in a folder called `Carbonide`, and the code in one called `carbonide-app`, so neither changes the settings of the other. Never change the name in `scripts/dist/config.mjs`, or people lose their settings with an update.
- **PATH.** An app opened from the Finder or a menu gets a short `PATH`. On macOS and Linux, a download therefore asks your shell for its `PATH` at the start. It takes no other variable from there, so an API key that is set only in a shell file is not found.

### Make a release

1. Set the version with `npm version 0.2.0 --no-git-tag-version`, and merge that change. Before the very first release, also start the workflow by hand on `main`, as described below, and go on only when it passes.
2. Tag the merged commit and push the tag: `git tag v0.2.0`, then `git push origin v0.2.0`.
3. The **Release** workflow stops if the tag is not the version in `package.json`. Otherwise it runs the tests, builds on each system, opens each app, and puts the downloads and their checksums into a draft release. If one system fails, there is no release.
4. Open the draft on GitHub, try the downloads, and publish it.

To try the workflow without a release, start it by hand under **Actions > Release > Run workflow**. The downloads are then with the run, under **Artifacts**. To make a release again from the same tag, delete its draft first. Then open the run that the tag started under **Actions > Release** and choose **Re-run all jobs**. **Run workflow** would not make a release.

### Signing

Without these repository secrets, the downloads are unsigned and the notes of the release say so. Set all of a system, or none. With only a part of them the build stops.

| System | Secret | Value |
| --- | --- | --- |
| macOS | `CSC_LINK` | The "Developer ID Application" certificate with its key, a `.p12` file as Base64 |
| macOS | `CSC_KEY_PASSWORD` | The password of that file |
| macOS | `APPLE_ID` | The email of the Apple Developer account |
| macOS | `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password of that account, for notarizing |
| macOS | `APPLE_TEAM_ID` | The ID of the team |
| Windows | `WIN_CSC_LINK` | The code signing certificate with its key, a `.pfx` file as Base64 |
| Windows | `WIN_CSC_KEY_PASSWORD` | The password of that file |

Only the build step of the matching system gets them. The workflow starts from a pushed tag or by hand, never from a pull request.

### Progress of the map

The terminal that started the app shows each step of opening a project with its time, and how far a step is when it takes longer than a second:

```
[map] Opening shop
[map] Listed the files: 1,942 files in 0.1 s
[map] Parsing the code: 900 of 1,549 files (1.0 s)
[map] Parsed the code: 1,549 files in 1.6 s
[map] Followed the links: 412 pages and layouts in 1.9 s
[map] Ready: shop in 4.8 s, 5,120 nodes and 9,102 connections, 640 MB of memory
[map] Shown in the window 0.4 s later
```

The map leaves out the folders that git ignores, such as the output of a build. Without git, only the folders of common tools are left out (`SKIP_DIRS` in `src/host/project.ts`).

### The saved map

After each full read, Carbonide saves the finished map, so the project opens at once the next time. The terminal says which of these happened:

- **No file changed.** The saved map is used, and the code is not parsed again.
- **Something changed.** The saved map is shown at once, with the note "Updating" above it. The new map replaces it when it is ready, and [only what the change can affect](#after-a-change) is read again. Until then the map has no briefs, and no agent can be asked for one.

Each open lists and reads the files and compares their contents with those of the saved map. The dates of files do not count. What counts is the list of files, the text of code, style and MDX files, and `tsconfig.json` or `jsconfig.json`. `next.config` counts as code.

- **Where it is.** In the `maps` folder of Carbonide's app data, with one SQLite file for each project, which only you can read. Nothing is written to the project or to git. You can delete the folder at any time. The next open then reads the project in full.
- **When it is not used.** When another version of Carbonide made it, when it is damaged, or when it cannot be read. A build with other code counts as another version, even when its number is the same. The project is then read in full, as on the first open.
- **What is removed.** A map that was not used for 30 days, and all but the 20 that were used last.
- **When it cannot be saved.** The terminal says so once, and everything else works as before.

`src/host/map-store.ts` has all of the database code. What the map is made from is read by `readFiles` in `src/host/compilers/next/load.ts`. Anything new that is read there must also count as a change.

### After a change

After a change of a file there is one line, which says how many files were parsed again:

```
[map] Read shop again in 0.4 s, 1 file parsed again, 5,120 nodes and 9,102 connections, 420 MB of memory
```

The new map is always the same as after a full read. This is reused from earlier reads, both while the project is open and when it is opened again:

- **Code files.** A file is parsed again only when its contents changed.
- **Links.** For each page, each layout and `middleware`, Carbonide remembers what it looked up to find the links: the text of the code, where each import leads, and the routes. The links are followed again only when one of these answers is different now. So a new, renamed or removed file counts too, and so does a changed `tsconfig.json`. When a shared menu changes, the links of every page that shows it are followed again.

This is not reused: the list of files and their contents, the page or address each link leads to, and the parts of a page.

- **Where it is kept.** In memory as plain data, without syntax trees, and in the database of the saved map. A save replaces only the rows of what changed, and removes what belongs to files that are gone. Another version of Carbonide starts from zero.
- **Several quick changes.** A read stops when a newer change arrives, and only the newest state is finished. What the stopped read already found out is used again. When changes keep coming for more than 3 seconds, the running read is finished and shown, and the next one follows.
- **While it runs.** The work is done in [a thread of its own](#the-thread), so the app keeps answering.

`src/host/compilers/next/questions.ts` decides what can be used again. Code that follows links must ask for everything it needs through it. Otherwise a change of that is not noticed.

A line that starts with `[window]` says that the page of the window ended, and why, or that it was loaded again. `src/host/load-log.ts` writes the steps, and `src/main/map-log.ts` shows them.

### The thread

The map is loaded in a worker thread of the background process. The chat, agents, files, search and diffs keep working meanwhile.

- **What runs there.** Listing, reading, parsing and connecting the code, reading and saving the saved map, and the parts of the pages. What is reused after a change stays in the thread, and so does the source text.
- **What the background process does.** It decides when a load starts or stops and which map counts. It takes a finished map over in small pieces, because a large one at once would hold up everything else.
- **When something newer comes.** A newer change, another project or closing the project stops the load. A map that comes too late is dropped.
- **When the thread fails.** It can run out of memory or hit an error. The agents and the last map stay, the terminal says why, and the next change starts a new thread. A thread that has to stop and is silent for 20 seconds is ended too.

`src/host/map-work.ts` is the work itself, `src/host/map-thread.ts` runs it in the thread, and `src/host/map-client.ts` is the side of the background process. `npm run perf -- --made-up --compare` opens a large project with and without the thread and prints the times and the longest wait of both.

### Speed goals

With a project of 10,000 files:

| Step | Goal |
| --- | --- |
| Open the project again when nothing changed | Under 2 seconds |
| Update the map after one file is saved | Within 1 second |
| First open | No goal yet. It is only measured |

`npm run perf -- --huge` measures all of them in one or two minutes. It makes the project in a temporary folder and removes it at the end. Close other programs first, because they make the times longer.

- **The project.** It has pages with nested layouts, shared components and helpers, links behind functions of other files, a `middleware`, and some very large files. It is the same each time. The test puts it in a git repository, because Carbonide asks git which folders are ignored on each open and each update. Do not make it easier to reach a goal.
- **What is measured.** The background process with its thread and the watcher, from the start of the open or the save of the file until the map is ready for the window. Drawing in the window is not in it. Each start of the app is a new process.
- **What it prints.** The computer, and for each open and each update the time of every step, when the map was saved, and the memory. One changed file is used by one page, and the other by nearly all pages. The first change after a start takes longer, because it also loads what was remembered. At the end come the size of the saved map and the goals. A goal is met only when the slowest time is under it.
- **One question to the saved map.** It also times what one function affects, up to 10 steps away, with SQLite.

Gene's MacBook decides whether a goal is met. Always write down the computer with the times. The full test does not run in CI. `npm test` has a small version that counts the files that are parsed and the pages whose links are followed again, because times differ between computers.

`scripts/huge-project.mjs` makes the project, `scripts/perf-huge.mjs` has the goals, and `scripts/affected.mjs` has the question.

### Memory

Every 5 minutes, the same terminal says how much memory Carbonide uses, so a leak is seen before a crash:

```
[memory] 612 MB: window 310, background process 240, other 62. 15 MB more than after the map was loaded
```

- **What is counted.** The physical memory of all processes of Carbonide itself. `window` is the page of the window. `background process` is the host, which reads the project and talks to the agents. `other` is the main process and the helpers of Electron, for example for graphics and the network. Claude, Codex, Cursor and programs in the built-in terminal are not counted. Memory that processes share is counted in each of them, so the system can show a lower sum.
- **What it is compared with.** The memory 10 to 20 seconds after the map of the open project was loaded, so that the window had time to draw it. Before that, the line has no comparison. Opening another project starts a new one.
- **A missing number.** What the system does not give is left out of the line, of the sum and of the comparison.

The memory is measured every 10 seconds. A line that starts with `[memory] Warning:` comes as soon as a measurement shows one of these:

- **More than 2 GB.** Carbonide uses 2,048 MB or more.
- **Twice as much.** Carbonide uses at least twice as much as after the map was loaded, and at least 500 MB more.

The same warning comes again only when the memory doubled once more, or when it fell more than 10% below the limit and then reached the limit again. `src/main/memory-log.ts` has the times and the limits.

## Project layout

- `src/main` — Electron main process: window, dialogs, persistence, personal layouts, IPC broker
- `src/host` — utility process: heartbeat, Next.js detection, file watch, graph load, and the shared adapter session host
- `src/preload` — isolated preload bridge (`window.carbonide`)
- `src/shared` — channel names, payloads, graph types, adapter types, and `CarbonideApi`
- `src/renderer` — Vite + React UI, scene focus, and XYFlow canvas
- `fixtures/mini-next` — small Next.js project for the tests, with Pages, API, Shared, and a function call
- `fixtures/bike-depot` — the sample project of the start screen, a larger Next.js sample with links between pages, a sign-in area, and pages with parts. `fixtures/bike-depot.expected.json` has what a correct reading must give, written by hand. `src/shared/sample.json` names the sample for the start screen and the downloads
- `fixtures/not-next` — folder used to check the non-Next reject path

The renderer runs with context isolation on and Node integration off. The host runs in an Electron utility process. Main brokers the window, native dialogs, and IPC.

When the host stops without being asked to, Carbonide starts a new one and says so in the console, with the exit code and the last error line. The time, the exit code, the last 12 [memory lines](#memory) and the last 64 KB that the host printed go into a file in the `logs` folder of Carbonide's app data. The newest 10 of these files are kept. They stay on this computer.

The font and the sizes live in `src/renderer/src/tokens.css`, which `src/renderer/src/styles.css` imports. Every color comes from the theme: `src/shared/themes.ts` names the colors and holds the built-in themes, and each name is a CSS variable, for example `text.muted` is `--color-text-muted`. Do not write a fixed color into a component. A test checks that.

## Node briefs

Briefs are one-line descriptions of files, symbols and groups. They live in the opened project under `.carbon/briefs` and should be committed. Coding agents write them. Carbonide reads them, marks each one `missing`, `current` or `stale`, moves them when code is renamed, and removes an agent's line 30 seconds after its code is gone. A commit or checkout starts that delay again. It writes nothing during a merge, rebase or cherry-pick or while git has unresolved conflicts or cannot check for them.

Carbonide never deletes or replaces a line that a person wrote. Such a line moves like any other: only to the one place with the same code that has no brief. Without such a place it stays hidden in its old brief file. This also happens when an agent described the renamed code first: the agent's line is shown, and the person's line stays hidden in its file. If one agent's line and lines that people wrote fit the same new place, only the agent's line moves. After the delay Carbonide no longer looks for the code of a hidden line until the project is opened again, but the line shows again if its old name or path returns. Its old entry is only removed when the same line already stands at the place it was moved to.

A card shows the brief, or else the first sentence of the doc comment, or else "No brief yet". It says "Brief out of date" once the code has been unchanged for 30 seconds. A brief that was missing all along is only marked after its file changes or git moves HEAD, for example with a commit, checkout or pull. Briefs in a brief file that cannot be read are not marked as missing, and a brief whose code cannot be read, or whose old code git failed to give, is not marked as out of date. If the brief was already marked when its code became unreadable, the mark stays. This does not hold for groups: when part of the project cannot be read, the mark of a group can be wrong for a while. Nothing is marked while git is in the middle of an update, and marks never start an agent.

The bar above the map has the actions for briefs. They wait while git is in the middle of an update.

- **Ask agent.** One action asks for the brief of the file whose card you used last, and another for everything that is missing or out of date on the map, with the count. That includes the symbols in the files. With the whole project on the map it also includes the features and capabilities, so this also fills a new project. In an open folder, or with **This change**, it is only what is shown there. The request goes to the open chat. While the agent works there, or other messages wait there, nothing is sent. The chat opens, and a message below the map and in the console says to ask again when its agent is done and no messages wait. Without a conversation, Carbonide first offers to start one. Without the brief skills, it first offers to add them. When that would not help, because git ignores the skills or the briefs or because Carbonide may not add the skills, it shows the reason and sends nothing. It does the same when the `initialize` skill is turned off in the settings. When no agent is ready, there is nothing to ask, and the briefs keep their marks.
- **What is sent.** The request names the skill, the files, and the symbols that need a brief, and for a feature or capability its member files. It has paths and names, and never code. It names at most 20 files, features and capabilities, and starts with the file whose card you used last. Asking again covers the next ones. A line that a person wrote is never in a request. Neither is a file that git ignores or that belongs to another git repository inside the project that is not a submodule, nor a feature or capability with such a member, because the agent's worktree does not have that file.
- **The result.** The agent works in its own copy, so the briefs change and the marks go away only when you accept. A conversation whose edits are not accepted or discarded yet goes on in its earlier copy. If that copy is from before the skills were added, the agent is told to say so and change nothing. The agent also names listed files that are missing or already current in its copy, and says that a new chat works with the newest code.
- **Still correct.** This keeps an out-of-date line as it is and drops its mark. It needs no agent, and it also works for a line that a person wrote.

`src/shared/brief-request.ts` writes the request.

`src/host/briefs/format.ts` holds the file format, the hashes and the rules. It must stay free of Electron and TypeScript parser imports, because the agents' script is built from it.

Two skills tell coding agents how to write briefs. `.carbon/skills/update` is for after an edit, and `.carbon/skills/initialize` fills missing and stale briefs. Both save through `.carbon/skills/update/scripts/briefs.mjs`, which has no dependencies. `briefs.mjs status <files>` lists the version and saved briefs of each file, and `briefs.mjs write <draft.json>` checks a draft and saves it. Carbonide never runs this script. It is built from `src/host/briefs/script.ts`, so run `npm run build:skills` and commit the result after changing the brief code. A test fails when it is out of date.

### Skills in the opened project

No agent looks in `.carbon` on its own. After the map shows, Carbonide asks once per project whether it may add the two skills and the text that points to them. The dialog lists the files with their exact text, and nothing is written before a yes. A yes is for exactly those files as they were then. If one of them changed in the meantime, Add and Remove change nothing and ask you to look again. Each file is compared once more right before it is written or deleted. If one changed during the work, Carbonide leaves it and the rest alone, and names the files it had already changed. The agents then write briefs on your own plan. Carbonide itself sends no code anywhere.

| File | Who reads it |
| --- | --- |
| `.carbon/skills/update/`, `.carbon/skills/initialize/` | Any agent that is sent there |
| `AGENTS.md` | Codex, Cursor, and Claude Code when there is no `CLAUDE.md` or `CLAUDE.local.md`. Carbonide only adds or changes the block between its markers |
| `.claude/rules/carbonide-briefs.md` | Claude Code and the Claude Agent SDK, also next to a `CLAUDE.md` |

- **Answer.** "Not now" is kept in Carbonide's app data, for you and this project. The command palette has **Add brief skills**, **Update brief skills** and **Remove brief skills**. If the files are already there, for example from a teammate's commit, nobody is asked.
- **Left alone.** Carbonide never edits `CLAUDE.md` and never stages or commits. If `AGENTS.md` is a link inside the project, the file it leads to is edited. If that is one of Carbonide's own files, on disk or as git records it, Carbonide adds and removes nothing until you change the link. If it leads outside or to a `CLAUDE.md`, or if the markers are damaged, the dialog shows the text to paste. If the text would make the file larger than the 1 MiB that Carbonide reads, nothing is added, because Remove could not take the text out again. If git records `AGENTS.md` as a link and `core.symlinks` is false, as on many Windows computers, it is left alone too, also when it is missing, because git would commit any text in it as the target of the link. The dialog then names the file in the project that the link leads to as the place to paste. Without such a file, Carbonide only says why it leaves `AGENTS.md` alone. When the project is in a git repository and git cannot tell whether `AGENTS.md` is such a link, Carbonide adds and removes nothing at all. Both palette commands then say that git could not be read.
- **Warnings.** Carbonide names what keeps an agent from seeing the text: an `AGENTS.override.md`, git rules that ignore one of the files, or an `AGENTS.md` longer than Codex reads.
- **Versions.** Both `SKILL.md` files and the markers carry one version. Carbonide offers an update when its own is newer, and never replaces or removes a newer one. If `update/SKILL.md` is missing or names no version, and `briefs.mjs` has another text than Carbonide's, the dialog lists the script as a file that would be replaced. Remove leaves such a script alone, also when `update/SKILL.md` cannot be read. After changing a skill, the script or the pointer text, raise `version` in both `SKILL.md` files. A test fails until the version and the text match.
- **Remove.** This deletes the files above, the folders that are empty afterwards, and the block, also when someone else added or changed them. The dialog lists each file and marks the ones that differ from what this version of Carbonide adds. What an approved Add replaced is not brought back. The briefs stay.

`src/host/skills` holds the texts and the file changes.
