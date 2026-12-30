<p align="center">
  <img src="docs/assets/readme-hero.svg" alt="Carbonide" width="100%">
</p>

<p align="center">
  <strong>See your codebase as a live map.</strong><br>
  A desktop app that opens a Next.js project and draws how its pages, API routes, and shared code connect.
</p>

<p align="center">
  <a href="https://github.com/carbon-ide/carbonide-app/actions/workflows/ci.yml"><img src="https://github.com/carbon-ide/carbonide-app/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#using-the-map">Using the map</a> ·
  <a href="#development">Development</a> ·
  <a href="#architecture">Architecture</a>
</p>

> [!NOTE]
> Carbonide is in early development. It supports Next.js projects today. Agents, the editor, and the terminal come later.

## Quick start

You need npm and Node.js `^22.12.0`, `^24.0.0`, or `>=26.0.0`. Odd-numbered releases such as 23 and 25 are not supported.

```bash
git clone https://github.com/carbon-ide/carbonide-app.git
cd carbonide-app
npm install
npm run launch
```

Choose **Open project** and pick a Next.js folder. To try it without a project of your own, open `fixtures/mini-next`.

On WSL, the launcher asks whether to start the Linux or the native Windows app. Pass `--linux` or `--windows` to skip the question:

```bash
npm run launch -- --windows
```

## Using the map

- **Start wide.** The canvas opens on three groups: Pages, API, and Shared.
- **Zoom in.** Click a capability, then a feature, a file, and a function. Breadcrumbs take you back up.
- **Keep coding.** Save a file in the project and the map rebuilds.
- **Arrange it your way.** Drag the cards where you want them. Positions are saved in the project's `.carbonide/layout.json`.

## Development

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the app with hot reload |
| `npm run launch` | Detect the OS, prepare Electron, and start the app |
| `npm test` | Run the unit tests |
| `npm run typecheck` | Typecheck main, host, preload, and renderer |
| `npm run build` | Compile everything to `out/` |
| `npm run preview` | Start the production build |
| `npm run fonts` | Download the interface fonts again |

`./scripts/run-wsl.sh` runs the same launcher as `npm run launch`.

During development, add `?gallery=1` to the renderer URL to see the component galleries.

## Architecture

Carbonide is built with TypeScript, Electron, React, and XYFlow.

| Path | Role |
| --- | --- |
| `src/main` | Electron main process: window, dialogs, persistence, and IPC broker |
| `src/host` | Utility process: project detection, file watching, graph loading, and the layout file |
| `src/preload` | Isolated bridge, exposed as `window.carbonide` |
| `src/shared` | Channel names, payloads, graph types, and `CarbonideApi` |
| `src/renderer` | Vite and React UI, scene focus, and the canvas |
| `fixtures` | Sample projects: `mini-next`, and `not-next` for the rejection path |

The renderer runs with context isolation on and Node integration off. It reaches the host only through the main process, which brokers the window, native dialogs, and IPC.

<details>
<summary><strong>Design tokens and fonts</strong></summary>

<br>

Shared tokens live in `src/renderer/src/tokens.css`, which `styles.css` imports. Dark graphite is the default (`:root` or `[data-theme="graphite"]`). Light docs mode is `[data-theme="docs"]`.

The interface uses Switzer, the wordmark uses Supreme Regular, and the console uses JetBrains Mono. `npm install` downloads Switzer and Supreme from Fontshare into `src/renderer/src/fonts/`. Those font files stay local and are not committed.

</details>

## License

Carbonide is released under the [MIT License](LICENSE). Bundled fonts and icons keep their own licenses, which sit beside them in `src/renderer/src/fonts/` and `src/renderer/src/ui/icons/`.
