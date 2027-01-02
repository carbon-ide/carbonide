<p align="center">
  <a href="https://carbonide.dev">
    <picture>
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-hero-light.svg">
      <img src="docs/assets/readme-hero-dark.svg" alt="Carbonide. Lead your agents. Visualize your agent’s work, in realtime." width="100%">
    </picture>
  </a>
</p>

<p align="center">
  Carbonide is a visual development environment for working with coding agents.<br>
  It draws your project as a map, so you see what they change before it reaches your files.
</p>

<p align="center">
  <a href="https://github.com/carbon-ide/carbonide-app/actions/workflows/ci.yml"><img src="https://github.com/carbon-ide/carbonide-app/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-555555?labelColor=111111" alt="License: MIT"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/node-22.13%2B%20%7C%2024%20%7C%2026%2B-555555?labelColor=111111&logo=nodedotjs&logoColor=white" alt="Node.js 22.13 or later, 24, or 26 or later"></a>
  <a href="https://www.electronjs.org"><img src="https://img.shields.io/badge/electron-45-555555?labelColor=111111&logo=electron&logoColor=white" alt="Electron 45"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/typescript-5.9-555555?labelColor=111111&logo=typescript&logoColor=white" alt="TypeScript 5.9"></a>
</p>

<p align="center">
  <a href="https://carbonide.dev">Website</a> ·
  <a href="#download">Download</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#agents">Agents</a> ·
  <a href="#development">Development</a> ·
  <a href="docs/guide.md">Full guide</a>
</p>

> [!NOTE]
> Carbonide is in early development. It opens Next.js projects today, and support for other kinds of projects is planned.

## Download

Get the file for your computer from the [latest release](https://github.com/carbon-ide/carbonide-app/releases/latest). You do not need Node.js to open Carbonide.

| System | File |
| --- | --- |
| macOS on Apple silicon | `Carbonide-<version>-macos-arm64.dmg` |
| macOS on Intel | `Carbonide-<version>-macos-x64.dmg` |
| Windows on x64 | `Carbonide-<version>-windows-x64-setup.exe`, installs for your user and needs no administrator |
| Linux on x64 | `Carbonide-<version>-linux-x64.AppImage`, or `.deb` for Debian and Ubuntu |

The downloads contain no coding agent. Without one, the map, the terminal and the tests work, and the start screen shows each missing agent as **Not added**. Choose **Add** next to it to [add it from inside the app](#agents).

`Carbonide-<version>-SHA256SUMS.txt` has the checksum of each file. Compare it with the output of `shasum -a 256 <file>` on macOS, `Get-FileHash <file>` in PowerShell, or `sha256sum <file>` on Linux.

### Open an unsigned download

The notes of each release say whether its files are signed. The system warns about an unsigned one, because it cannot tell who made it. Check the checksum first, then:

- **macOS.** Open the `.dmg` and drag Carbonide to Applications. Open it once and close the warning. Then open **System Settings > Privacy & Security**, scroll down to the message about Carbonide, choose **Open Anyway**, and confirm.
- **Windows.** Open the installer. When **Windows protected your PC** shows, choose **More info**, then **Run anyway**. If Smart App Control is on, it can block the installer without this choice.
- **Linux.** There is no warning. On Debian and Ubuntu, use the package: run `sudo apt install ./Carbonide-*.deb`. On other systems, run `chmod +x Carbonide-*.AppImage`, then open it. Where the system restricts user namespaces, such as on Ubuntu 24.04, the AppImage runs without the sandbox of Chromium.

## Quick start

To run Carbonide from the code, you need npm and Node.js `^22.13.0`, `^24.0.0`, or `>=26.0.0`. Odd-numbered releases such as 23 and 25 are not supported.

```bash
git clone https://github.com/carbon-ide/carbonide-app.git
cd carbonide-app
npm install
npm run launch
```

Choose **Open a folder** and pick a Next.js project, or choose **Try the sample project** to look around first.

On WSL, the launcher asks whether to start the Linux or the native Windows app. Pass `--linux` or `--windows` to skip the question:

```bash
npm run launch -- --windows
```

## Features

- **Human context.** Each part of your code can have a one-line brief that says what it is for. Briefs are saved in your project, so agents can read them too, and Carbonide never overwrites a line that you wrote.
- **Pages flow.** See the pages of your app and how you get from one to the next: what you click, what needs sign-in, and which pages no link was found to. The sample project shows it.
- **Feature relationships.** In the Files view, each file is a card on the map, and lines show which files use each other. The map updates when you save, and you see what a change touches before you accept it.
- **Multi-provider adapters.** Use Claude, Codex and Cursor in the same app.
- **You have the last word.** Agents work in their own copy of the project. Your files change only when you choose **Accept**.
- **Several threads at once.** Give each task its own thread, fork a conversation, or go back to an earlier message.
- **The rest of your tools.** A terminal, your project's test script, and themes, including ones from VS Code.

Coming next:

- **Agent feature preview.** New parts show up on the map as outlines, and nothing is written until you say yes.
- **Infrastructure visualization.** The databases and servers that your code runs on, on the same map.

The [full guide](docs/guide.md) covers everything that works today in detail.

## Agents

Bring the agents you already use, or add them from inside the app. Choose **Add** next to an agent on the start screen, in the model picker or under **Agents** in the settings. Carbonide says what it downloads from the vendor's packages on npm and how large it is, and starts only when you confirm. Then sign in from the same place. If you already have `claude` or `codex`, Carbonide can use that program. See [Adding an agent](docs/guide.md#adding-an-agent).

Signing in happens with the vendor, in your browser. Carbonide does not read the vendors' credential files.

| Agent | How to connect it |
| --- | --- |
| [Claude](docs/guide.md#claude) | Add it and sign in, or set `ANTHROPIC_API_KEY` |
| [Codex](docs/guide.md#codex) | Add it and sign in |
| [Cursor](docs/guide.md#cursor) | Add it and sign in, or set `CURSOR_API_KEY`. Not available for Windows on Arm |

## Development

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the app with hot reload |
| `npm run launch` | Detect the OS, prepare Electron, and start the app |
| `npm test` | Run the unit tests |
| `npm run typecheck` | Typecheck main, host, preload, and renderer |
| `npm run build` | Compile everything to `out/` |
| `npm run check:agents` | Add each agent from its real source to a clean copy of the built app |
| `npm run preview` | Start the production build |
| `npm run dist` | Make the downloads for this computer in `release/`, see [Downloads and releases](docs/guide.md#downloads-and-releases) |
| `npm run dist:check` | Open the packaged app and check that it works |

Carbonide is built with TypeScript, Electron, React, and XYFlow.

| Path | Role |
| --- | --- |
| `src/main` | Electron main process: window, dialogs, terminals, tests, and IPC |
| `src/host` | Background process: project graph, file watching, and agent sessions |
| `src/preload` | Isolated bridge, exposed as `window.carbonide` |
| `src/shared` | Types and messages that the processes share |
| `src/renderer` | React interface and the map |
| `fixtures` | Sample projects |

See [Project layout](docs/guide.md#project-layout) for how the processes work together, and [Node briefs](docs/guide.md#node-briefs) for how the one-line descriptions are written and stored.

## License

Carbonide is open source, under the [MIT License](LICENSE). Each download has the licenses of the software in it in `THIRD-PARTY-NOTICES.txt`, in its resources folder. The Spline Sans Mono font keeps its own license, the [SIL Open Font License 1.1](src/renderer/public/licenses/SplineSansMono-OFL.txt).
