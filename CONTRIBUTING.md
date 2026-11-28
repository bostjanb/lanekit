# Contributing

Issues and pull requests are welcome. There is no support promise and no fixed response
time.

## Run the tests

Node 22 or newer. There is nothing to install.

```
npm test
```

The tests use `node:test`, temporary directories and local bare git repositories. They never
read your real `~/.config/lanekit` or `~/.local/share/lanekit`: the helpers point
`LANEKIT_HOME` and `LANEKIT_MACHINE` at temporary paths. Git needs a user name and email in
your environment or global config for some tests; CI sets them.

A new behaviour needs a test that fails without it. Make it fail once on purpose before you
trust it.

## Code style

The code has no formatter or linter configuration. Match what is there:

- ES modules, `.mjs` files, no dependencies, no build step.
- 2-space indent, double quotes, semicolons, trailing commas in multi-line literals.
- One file per command in `src/commands/`. A command exports `meta` (`usage`, `summary`,
  `mode`, `options`) and `run`. `lk help` is generated from `meta`, so keep it accurate.
- Run git through `src/git.mjs` (`execFile`, never a shell string).
- Smallest correct change. No abstraction without two users, no plugin system.
- No comments unless the reason is not obvious from the code.
- Examples in code, tests and docs use neutral names: `demo`, `DEMO`, `laptop`, `server`,
  `user`, `sam`. Never use real project, client, person or host names.

If you change behaviour, update `SPEC.md`, `CHANGELOG.md` and the page under `docs/` that
covers it in the same change. `README.md` is the front page and stays under 10 KB; it
changes only when the first steps do. `npm run docs:commands` and `npm run docs:samples`
rewrite the generated parts of the docs, and the tests fail when they are stale.

## Commits

Use conventional commits: `type(scope): subject`, for example
`fix(land): abort the rebase on a conflict`. Types in use: `feat`, `fix`, `docs`, `test`,
`chore`. Keep the first line under 100 characters. Keep commits small and focused.
