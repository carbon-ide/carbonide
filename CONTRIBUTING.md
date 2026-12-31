# Contributing to Carbonide

Thanks for helping. Carbonide is in early development, so parts of it change quickly. For anything bigger than a small fix, [open an issue](https://github.com/carbon-ide/carbonide-app/issues/new/choose) first, so that we can agree on the idea before you spend time on it.

## Report a bug or suggest something

Use the [issue forms](https://github.com/carbon-ide/carbonide-app/issues/new/choose). For a security problem, follow the [security policy](SECURITY.md) instead, and do not open a public issue.

## Set up the project

You need npm and Node.js `^22.13.0`, `^24.0.0`, or `>=26.0.0`. Fork the repository, then:

```bash
git clone https://github.com/<your-name>/carbonide-app.git
cd carbonide-app
npm install
npm run dev
```

Choose **Try the sample project** on the start screen to have something to look at. You only need an account for a coding agent when you work on the chat or on that agent.

The README shows [what is in each folder](README.md#development), and the [guide](docs/guide.md) explains how everything works.

## Make a change

- Keep a pull request to one thing. Small ones are reviewed sooner.
- Add or update a test when you change what the app does. Tests are next to the code, in files that end with `.test.ts` or `.test.tsx`.
- Update the [guide](docs/guide.md) when something works differently for the user.
- Take colors from the theme, never a fixed color in a component. The guide says [where they are](docs/guide.md#project-layout).
- Write text in the app in short, plain sentences.

Run the same checks as the pull request will:

```bash
npm test
npm run typecheck
npm run build
```

## Commits

Start the message with the kind of change and the part it is about, then say what it does:

```text
fix(map): Keep the zoom when a file is saved
```

Common kinds are `feat`, `fix`, `docs`, `test`, `ci`, and `chore`. Add a few sentences below it when the reason is not clear from the change.

## Work with coding agents

You can use coding agents for your contribution. Read and test what they wrote before you open the pull request, because you are the one who answers questions about it.

## License

By contributing, you agree that your work is released under the [MIT License](LICENSE) of this project.
