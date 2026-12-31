# Security policy

## Report a problem

Please do not open a public issue for a security problem. [Report it privately on GitHub](https://github.com/carbon-ide/carbonide-app/security/advisories/new) instead. Only the maintainers can read it.

Tell us what someone could do with the problem, the steps to see it, your operating system, and the commit or version that you used. Remove keys, tokens and private code first.

## Which version gets fixes

Carbonide is in early development. Fixes go into the newest code on `main`, and older versions do not get them.

## What matters most

Carbonide opens projects and runs coding agents on your computer. We especially want to hear about ways to:

- change files of the open project before the user chooses **Accept**
- run a command only by opening a project
- read or send the credentials of a coding agent
- get out of the isolation between the window and the rest of the app

A coding agent can run commands and read files outside its copy of the project, depending on the permission mode that the user chose. The [guide](docs/guide.md) describes these limits. That alone is not a security problem in Carbonide, but a way around a limit that the guide promises is one.
