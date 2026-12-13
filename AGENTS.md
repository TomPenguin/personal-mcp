# AGENTS.md

Rules for AI coding agents and contributors working on this repository.

## What this repository is

| Path | Contents |
| --- | --- |
| `packages/personal-mcp` | The library. `createPersonalMcp` builds a Cloudflare Worker with GitHub sign-in, the `ALLOWED_GITHUB_USERS` allowlist, the approval page for clients, the approval page for tool calls at `/approve`, `/mcp` and the admin endpoint `/mcp/admin`. Subpaths: `personal-mcp/testing` (`callTool`, `listTool`) and `personal-mcp/dev` (local server without sign-in). |
| `packages/create-personal-mcp` | The CLI: creates a project from `template/`, adds tools (`add-tool`) and checks a project before deployment (`check`). |
| `packages/create-personal-mcp/template` | The project users get. It has its own `AGENTS.md` for agents working in generated projects. |
| `tools/eslint-config` | The lint configuration, re-exported by `eslint.config.js`. |
| `tools/test-guard` | The comparison behind `scripts/check-test-changes.mjs`, which finds tests that a pull request removed or weakened. |
| `scripts` | Repository checks: the generated project and the published builds. |

Scope: the packages provide only a safe base: sign-in, the allowlist, the approval page, the MCP endpoints, tool call records, rate limits and the testing and local-development helpers. Users write their own tools in their own projects. API keys for tools are Cloudflare secrets that users set; this repository never stores or handles them.

## Commands

```sh
pnpm install
pnpm lint            # ESLint, errors only, --max-warnings 0
pnpm typecheck       # tsc --noEmit for every package, including the type tests
pnpm test            # unit tests (Vitest in-source tests)
pnpm test:coverage   # unit tests with coverage thresholds
pnpm test:api        # HTTP tests in the Workers runtime
pnpm build           # tsdown builds with publint and attw checks
pnpm check:dist      # the published builds contain no test code
pnpm test:template   # generate a project, add a tool, run its checks, build it and run `check`
```

`tsc` only type-checks. tsdown builds the packages and writes the `.d.ts` files.

## Tests

- Unit tests live in the file they test, in an `if (import.meta.vitest) { ... }` block at the end. The build replaces `import.meta.vitest` with `undefined`, so the published code contains no tests. `pnpm check:dist` verifies that.
- Type tests use `expectTypeOf` and `@ts-expect-error` inside those blocks and are checked by `pnpm typecheck`.
- HTTP behavior is tested in `packages/personal-mcp/test-api` in the Workers runtime.
- The template is tested by `pnpm test:template`, which also checks that the production build of a generated project contains no code from `personal-mcp/dev`.
- New logic gets tests in the same change. Inject dependencies instead of mocking modules.
- Never lower the coverage thresholds in the `vitest.config.ts` files.

## Code style

- Functional: no `class`, no `this`, no `let`, no loops, no mutation of shared data. Wrap library classes in thin adapters.
- New logic is written as pure functions with side effects taken as arguments: fetch, KV, D1, environment, clock, randomness, console, files and processes come in through parameters such as `Effects`.
- Data types are `readonly`.
- Expected failures are returned as `{ ok: true, value } | { ok: false, error }`. Throw only where the platform requires it, such as refusing to start.
- No functional programming libraries.

## Lint

`pnpm lint` must pass with no errors and no warnings. Relaxing a rule, or adding an `eslint-disable` comment, needs a written reason next to it (`-- reason` for inline comments). Fix the code first.

| Policy | Enforced by |
| --- | --- |
| No classes, `this`, `let`, loops or mutation | `no-restricted-syntax`, `functional/*` |
| Side effects only at the boundaries | `no-restricted-globals` (`fetch`, `process`), `no-console`; relaxed only for the files in `BOUNDARIES` |
| `personal-mcp/dev` never reaches deployed code | `no-restricted-imports`, allowed only in the local entry points |
| Strict types, no `any`, no unused code | `typescript-eslint` strict and stylistic type-checked rules |
| Public API documented, main functions with `@example` | `eslint-plugin-jsdoc` |
| No import cycles or undeclared dependencies | `eslint-plugin-import-x` |
| Small functions | `complexity`, `max-depth`, `max-params` |
| Reasons for disable comments | `@eslint-community/eslint-comments` |
| English comments, strings, docs and YAML | `english/only` (local rule in `tools/eslint-config`) |

## Comments and text

- Write all code comments in English. All other text is English too: strings, docs, messages, pages, and YAML files. `pnpm lint` enforces this with the `english/only` rule in `tools/eslint-config/english-only.js`, which reports Japanese and other CJK characters, including full-width symbols, in code, Markdown and YAML files. Write non-English test samples as escapes such as `"\u{65E5}"`.
- Comments and docs describe what the code does and how to use it. They do not describe history, decisions or alternatives.
- Every public API has JSDoc: what it does, whether each option is required and its default, and what happens on failure. Main functions have an `@example`.

## Security rules

- The allowlist is read from `ALLOWED_GITHUB_USERS` on every request. The server refuses to start while it is missing, empty or invalid. Never weaken or bypass this.
- No secrets in code, config, tests or fixtures. Use obviously fake values in tests.
- Agents never publish to npm and never deploy to Cloudflare. They may run `check` and print the deploy command for a person to run.
- `personal-mcp/dev` is never imported by the main entry or by a production entry point. This is ensured by the build, not by runtime checks: the production entry does not import it, lint forbids the import, and `pnpm test:template` verifies that the production bundle does not contain its marker.
- Tool call records never contain inputs, outputs or secrets.
- Every tool declares its `effect`. Admin tools that change state are `destructive`.
- Tools that require approval (`confirm`, on by default for destructive tools) run only after a person approves: through MCP elicitation, or, when the client cannot ask, on the approval page at `/approve`. The approval page answers only a browser session signed in with GitHub as the same allowed account (the local developer on the local server), with a form token tied to that session and a same-origin request. Never let the MCP endpoint, a bearer token or the model approve a call, and never fall back to running the tool without an approval.

## Dependencies

- Keep dependencies minimal. Prefer web standard and Node.js built-in APIs.
- Every new dependency needs a reason in the pull request. Lint, build and test tools are root development dependencies.
- `agents`, `@modelcontextprotocol/server` and `@cloudflare/workers-oauth-provider` are dependencies of the library; `zod` is a peer dependency.
- Dependabot opens weekly pull requests. Related packages are grouped for minor and patch updates; each major update arrives in its own pull request.
- Dependabot pull requests that change only `package.json` files, `pnpm-lock.yaml` and `.github` workflow or Dependabot files merge automatically, majors included, once the required check `ci-ok` passes. `ci-ok` passes only when the full CI and `test-guard` pass. A push by anyone else turns auto-merge off. A person reviews and merges every other pull request.
- `test-guard` fails a pull request that removes or weakens tests compared with the base branch: a deleted test file, fewer tests that run, a lower coverage threshold in a `vitest.config.ts`, or more `eslint-disable` comments. Only a person may accept such a change, by adding the label `allow-test-change`. Agents never add it.

## Keep in sync

- When you change how tools are written, tested or run, update `packages/create-personal-mcp/template/AGENTS.md`, the template README and `personal-mcp/testing` together.
- When you change commands, update this file, the READMEs and the CLI's printed steps.
