# AGENTS.md

Instructions for AI coding agents working in this repository. This is a
distillation for quick reference — [CONTRIBUTING.md](./CONTRIBUTING.md) and
[ARCHITECTURE.md](./ARCHITECTURE.md) are the fuller, human-oriented versions
and take precedence if anything here goes stale.

## Setup

Requires two tools installed and available in the PATH:

- [Vite+](https://viteplus.dev/) (`vp`, including `vpx`). See the [installation guide](https://viteplus.dev/guide/), or install directly:

  ```bash
  curl -fsSL https://vite.plus | bash   # macOS/Linux
  irm https://vite.plus/ps1 | iex       # Windows (PowerShell)
  ```

- [Deno](https://deno.com/), which is used by `vp run check` to ensure publishability on deno and check JSDoc coverage.
  See the [installation guide](https://docs.deno.com/runtime/getting_started/installation/), or install directly:

  ```bash
  curl -fsSL https://deno.land/install.sh | sh   # macOS/Linux
  irm https://deno.land/install.ps1 | iex        # Windows (PowerShell)
  ```

Then, from the repo root:

```bash
vp install
```

This is a Bun workspace monorepo (`packages/*`, `website`, `tools/*`).

## Commands

| Command                                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp test`                                    | Run all tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `vp test --coverage`                         | Run all tests with coverage (also runs in CI)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `vp run build`                               | Build every package                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `vp check`                                   | Format, lint, and type-check the **current** package (run it from inside `packages/<name>/`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `vp run -r check`                            | Same, for every package, plus a JSR publish dry run and a JSDoc coverage check of each publishable one (needs Deno)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `vp run verify-packages`                     | Pack every publishable package and check the tarball's contents and `exports` (needs a build first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `vp run fallow`                              | Codebase analysis (fallow), failing on any function with a CRAP score of 6 or more. Reads `vp test --coverage` output, so run that first (also runs in CI)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `vp run mutation`                            | Mutation testing (fallow) of the packages' `src`, reusing cached results of unchanged code. Needs a build and a committed worktree. Too slow for agents: never run it unless explicitly asked                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `vp run @time-provider/benchmark#bench:gate` | Benches each Time-Provider adapter against a build of the newest BENCHMARK.md entry's commit on the same machine, in alternating blocks (first one swapped each pass), on per-pass trimmed means; fails above 5% slower; when at most 5 tests are 5-20% slower, they get a second attempt with twice the passes, and fail only if slower in both with the last 95% confidence interval entirely past 5%. Only measures the scenarios running a function, or a package whose build config, changed since that commit (V8 coverage of the timed run, matched by name), all of them when a root build config or bench file changed. Takes a few minutes |
| `vp run ready`                               | Full local gate: build, check, verify-packages, test, fallow, bench:gate, mutation. Runs mutation testing, so the same rule applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `vp run <pkg>#<script>`                      | Run one package's script from the repo root, e.g. `vp run @time-provider/core#build`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

A package normally needs to be built (`vp run build`) before another package
that imports it (e.g. a plugin importing `@time-provider/core`) will
type-check or run, since workspace packages resolve through their built
`dist/` via `exports` in `package.json`.

## Conventions

- TypeScript, written as ESM. Each package's source lives in its own
  `packages/<name>/src/`, and is published as both an ESM and a CJS build.
- Conventional Commits, enforced by commitlint (commit-msg hook + CI), driving
  automated versioning and the changelog — e.g. `fix(core): ...`,
  `feat(plugin-luxon): ...`.
- Branch names matching `<type>/<description>` (`ai|bugfix|chore|ci|dependabot|docs|feat|feature|fix|hotfix|perf|release|refactor|test`),
  enforced by `validate-branch-name` in the pre-commit hook and CI.
- Every bug fix needs a regression test. A change to a plugin's _runtime
  behavior_ belongs in the shared spec (`packages/test-shared`, run against
  every plugin) rather than a single plugin's test file, unless the behavior
  is genuinely plugin-specific.
- A new plugin needs both a `packages/test` entry (unit-level, against
  source) and a `packages/test-e2e` entry (smoke test against the built
  `dist` output). A new addon needs its own suite under
  `packages/<addon>/test/` and a `packages/test-treeshake` fixture pair under
  `fixtures/with-<addon>-addon/`. Either also needs everything publishing it
  takes - a `deno.json`, a `LICENSE` copy, the root `deno.json` workspace
  entry, both release configs and the manifest, the standard scripts, the
  README badges - which [CONTRIBUTING.md](./CONTRIBUTING.md#adding-a-package)
  lists in full.
- `@time-provider/core` has zero runtime dependencies. Each plugin depends
  only on `core` and the one date library it adapts, declared as a
  `peerDependency` (never bundled as a `dependency`); each addon depends only
  on `core` — don't add a new runtime dependency without a strong reason.
- Every public API needs JSDoc, to keep JSR's documentation score at 100%.
  Keep it as short as possible, with the tags (`@param`, `@returns`,
  `@throws`, ...) kept and just as short.
- Exported declarations need explicit types (`isolatedDeclarations` in `tsconfig.packages.json`).
- `packages/test-e2e` `check` also type-checks the built types on the README minimum TypeScript versions (`check:ts-5.2`, `check:ts-5.4`). Move those with the READMEs.
- No comment that restates what the code does - it has to read on its own. A
  short comment is right where the reason isn't in the code: why a choice was
  made, why the obvious alternative is wrong, or what a test pins down.
- Extended docs live on the website. Update it, and every README, in the same
  change as the code they describe: they must never diverge from it.
- Packages under `packages/*` are versioned and released **independently**
  (see [SECURITY.md](./SECURITY.md)) — don't assume `core` and the plugins
  share a version number.

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full picture: the core
abstractions (clock/timers/converter/timings), the plugin/adapter
pattern, how an addon attaches its facade to a runtime, why "full"
(timezone-aware) and "UTC-only" plugins are separate interface hierarchies,
and how the test suites are organized.

## Gotchas

- The git hooks call their tools by name rather than through `vpx`:
  `.vite-hooks/pre-commit` runs `vp staged` then `validate-branch-name`, and
  `.vite-hooks/commit-msg` runs `commitlint --edit`. The hook runner puts the repo's
  `node_modules/.bin` on PATH, so they resolve after `vp install` and do not need the
  globally-installed toolchain.
- Each plugin's `peerDependencies["@time-provider/core"]` range must be kept
  in sync with whatever `core` version the plugin actually requires.
- Workflows tell a release apart through `.github/actions/release-context` only
  (`release-pr`, `release-merge`); never test a release commit's message or branch name
  elsewhere. `release-please.yml` keeps release-please's own `releases_created`.
