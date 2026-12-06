# Contributing to Agent Monitor

Thank you for helping. Agent Monitor is a small project and every report, fix and doc improvement makes a real difference.

## The most useful contributions right now

1. **Try it and tell us what broke.** Installation problems, MCP clients that do not work through the proxy, confusing messages: [open a bug report](https://github.com/ssarthaks/agent-monitor/issues/new?template=bug_report.yml). Reports from Linux, and from clients we have not verified (see the [compatibility matrix](docs/COMPATIBILITY_MATRIX.md)), are especially valuable.
2. **Tell us what you need.** [Feature requests](https://github.com/ssarthaks/agent-monitor/issues/new?template=feature_request.yml) shape the [roadmap](docs/ROADMAP.md). Describe the problem you are trying to solve, not only the solution.
3. **Fix a bug or improve the docs.** See below.

**Security vulnerabilities:** do not open a public issue or pull request. Follow [SECURITY.md](SECURITY.md).

## Development setup

Requirements: Node.js 20 or newer, npm, git, macOS or Linux.

```bash
git clone https://github.com/ssarthaks/agent-monitor.git
cd agent-monitor
npm install
npm run build          # TypeScript packages
npm run build:web      # dashboard, copied into packages/server/public
npm run cli -- --help  # run the CLI from source
```

More detail (repository layout, dashboard development, adding rules and tools): [docs/development.md](docs/development.md) and [docs/testing.md](docs/testing.md).

## Before you open a pull request

Run what CI runs:

```bash
npm run typecheck
npm test
npm run build
npm run build:web
```

CI runs these on Ubuntu and macOS with Node 20 and 22 for every pull request.

Please also:

- **Keep pull requests focused.** One fix or feature per pull request; open an issue first for anything large, so we can agree on the approach.
- **Add tests** for behavior changes and regression tests for bug fixes. Security fixes need a test that fails without the fix.
- **Do not weaken security defaults** (policy decisions, authentication, containment, redaction) to make something easier. If a default gets in the way, open an issue to discuss it.
- **Keep documentation honest.** Update docs together with behavior, and do not claim support for a platform or client that has not been tested. Mark verification status as the [compatibility matrix](docs/COMPATIBILITY_MATRIX.md) does.
- **Never commit secrets or local data** (`.env*`, `.agent-monitor/`, databases). Use obviously fake values in tests.
- **Add a line to [CHANGELOG.md](CHANGELOG.md)** under `Unreleased` for user-visible changes.

## Commit messages

We use [Conventional Commits](https://www.conventionalcommits.org/): `fix(proxy): ...`, `feat(cli): ...`, `docs: ...`, `test: ...`, `chore: ...`.

## Releases

The `@agent-monitor/*` packages share one version and follow semantic versioning. Maintainers prepare releases on a `release/vX.Y.Z` branch, merge them once CI is green, tag the merge commit, publish the packages to npm and create a GitHub release from the matching notes in `docs/releases/`.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
