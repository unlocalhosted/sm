# References

Every reference behind this project: what it is, why it was shared or found, what it changed, and where it was used.
Marked *shared by the owner* or *found by us*. Journey entries (`docs/journey.md`) link back here.

## 2026-11-07

### Two prompts: "find all of the implicit state machines in my app" and "find every invariant my app relies on but doesn't explicitly enforce"
*Shared by the owner.* Two questions to ask an agent about a codebase. The owner shared them as the inspiration for this
direction: not "add a state library", but "find what the code already is and does not say".
- What it inspired: the audit of 48 implicit machines in React Plumber (`docs/state-machines/overlay.md`, 27 rows;
  `docs/state-machines/engine.md`, 21 rows, in the plumb repo), and the invariants documents (plumb commits `fcb6bee`,
  `d03077e`, `37e6744`: the write path, the API contract, the record files other processes share).
- Where used: journey chapter 1. Everything after it answers these two questions with a tool instead of a reading.

### poteto/pstack and its `statechart` skill
*Shared by the owner* (named as the thing to compare against). A skill collection for Cursor, Claude Code and Codex by
Lauren Tan (poteto): https://github.com/cursor/plugins (the `pstack` folder), the skill page
https://skills.sh/cursor/plugins/statechart, the skill's own file
https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/statechart/SKILL.md. Background:
https://flaviocopes.com/pstack; a port: https://github.com/michael-denyer/pstack-claude (*found by us*).
- What we learned (`docs/research.md` §2, §7b): the agent writes a TLA+ model of the behaviour and the skill runs TLC, a
  deterministic model checker (installed with Java through mise on first run, about 305 MB). The model comes from the LLM
  and nothing ties it to the code, so its answers are exact for the model, not for the code; it is a review aid, not a
  check that runs on every edit.
- What it changed: the decision that the oracle has no LLM inside and reads the table from the file itself (brief,
  "Decision"); the "shortest path to a broken state" idea became `sm paths` and the graph checks.
- Where used: journey chapter 3; `docs/spec.md` section 4 and 5.1 (`paths`).

### XState v5 (Stately)
*Found by us.* The statechart library with an actor runtime: https://stately.ai/docs, `setup()`
(https://stately.ai/docs/setup), `invoke` (https://stately.ai/docs/invoke), the inspector
(https://stately.ai/docs/inspector), `@xstate/test` → `@xstate/graph` (https://stately.ai/docs/xstate-test,
https://stately.ai/docs/graph), the pure `transition()` API (https://stately.ai/docs/machines), releases
(https://github.com/statelyai/xstate/releases), and the Stately MCP (https://stately.ai/docs/packages/mcp).
- What we learned (`docs/research.md` §1, §7a): it would cover the audit's missing-exit and late-result bugs, but at
  runtime, by rewriting each owner around an actor; `@xstate/graph` answers path questions only for XState-shaped
  machines and needs the module imported and run; the Stately MCP calls Stately's HTTP API for every tool but two.
- What it changed: "no runtime library" (brief). The event-keyed `states: { s: { on: { e: 't' } } }` shape of the table
  is the one XState users already know, kept on purpose so models write it without learning a new grammar.
- Where used: journey chapter 3; `docs/spec.md` 1.1.

### Static analysis and testing tools compared (`docs/research.md` §4–6)
*Found by us.* ESLint `require-atomic-updates` (https://eslint.org/docs/latest/rules/require-atomic-updates);
typescript-eslint `no-floating-promises` (https://typescript-eslint.io/rules/no-floating-promises/) and its typed-linting
performance note (https://typescript-eslint.io/troubleshooting/typed-linting/performance/);
`eslint-plugin-xstate` (https://github.com/statelyai/eslint-plugin-xstate); oxlint
(https://oxc.rs/docs/guide/usage/linter); Semgrep (https://docs.semgrep.dev/writing-rules/pattern-syntax); CodeQL
(https://codeql.github.com/docs/codeql-language-guides/analyzing-data-flow-in-javascript-and-typescript/); Facebook Infer
(https://fbinfer.com/docs/all-issue-types/); fast-check model-based testing and its scheduler
(https://fast-check.dev/docs/advanced/model-based-testing/, https://fast-check.dev/docs/advanced/race-conditions/);
Quint (https://github.com/informalsystems/quint); Zag.js (https://zagjs.com/overview/introduction).
- What we learned: none checks plain-class code for missing exits, late results or leaked listeners; the typed linters
  cost about a build per run, which breaks a 100 ms per-edit budget; Semgrep and CodeQL could express single rules but
  not the table-driven ones; fast-check is the right tool for the interleaving tests the oracle does not do.
- What it changed: the oracle hosts its own rules inside `sm check` (spec 7.2) rather than as an ESLint or oxlint
  plugin; model-based testing stays a later, separate option.
- Where used: journey chapter 3; `docs/spec.md` 7.2, 12.

### oxc-parser
*Found by us.* https://oxc.rs; the npm package `oxc-parser@0.153.0`, already a dependency of React Plumber.
- Why: one `parseSync` call reads JS, TS, JSX and TSX into an ESTree-shaped program with comment spans and error
  diagnostics; a native binding with a wasm fallback. Measured: the 49k-line corpus parses and checks in well under a
  second (`docs/spec.md` build notes 14, 29, 46).
- Where used: `src/parse.mjs`; the sidecar reader parses JSON as a parenthesised expression with it so every finding has
  a position inside the sidecar (build note 38).

### Claude Code hooks documentation
*Found by us.* https://code.claude.com/docs/en/hooks: exit codes, the PostToolUse event, `tool_input.file_path`.
- What it changed: findings go to stderr with exit 2 (the one code that shows stderr to Claude after a tool ran); a
  failure to run is one line on stderr with exit 1, never 2 or 3 (`docs/spec.md` build note 30).
- Where used: `sm check --hook`; plumb's `.claude/hooks/sm-check.sh` (plumb commit `fa9ae7c`).

### The owner's words on config-bound machines
*Shared by the owner* (2026-11-07): "is there no way to achieve the same without changing like code file, config file is
fine", then "support both. mode".
- What it changed: section 13 of the spec. A table may live in `.state/machines/<id>.json`, bound to code that never
  changed for the oracle; the code's own writes to the phase are checked where they stand; a `mode` in
  `.state/config.json` says whether tables live in code, in sidecars, or either.
- Where used: journey chapter 6; `docs/spec.md` section 13 and build notes 38–47.

## 2026-11-29 · everystate (shared by the owner)
- What: [github.com/mattzcarey/everystate](https://github.com/mattzcarey/everystate), a TLA+ model checker in Rust
  with TLC's output and exit codes, WebAssembly for Node, trace conformance and an agent skill.
- Why: "install this and run check 'find all of the implicit state machines in my app' … combine both to make sure
  such things never exist".
- What it changed: spec 15 (`sm prove`, `sm/stale-answer`); a dependency at 0.4.1. Spec 3.10 came from the same ask.
- Where used: journey chapter 10.

## 2026-11-30 · crafting-ui, a React app (shared by the owner)

- What: the owner's own React site (private repository), commit e3a0fc9, 629 source files, read from a scratch copy.
- Why: "lets test sm on crafting ui", a check before release on an app sm was not built around.
- What it changed: showed that sm read no React state (chapter 14); then the place every React rule was tuned, finding by
  finding (chapter 15). Its code is private and none of it is in sm: the test fixtures are written after its shapes.
- Where used: journey chapters 14 and 15, spec 18.

## 2026-12-03 · Leo (@leostera) on X, and a benchmark table of Spock (shared by the owner)

- What: a reply to the owner's question "would it parse the code and find the implicit state machines?": "you need an
  agent (or you) to write .spock models just like .tla+ or any other formal spec language"; and a table of time per
  state for Spock, TLA+ (TLC), everystate and tsmodel, with Spock 3-50x faster.
- Why: the owner was deciding whether and how to announce sm, next to everystate's author and a new checker.
- What it changed: an accuracy review before the announcement. sm checks no states itself (everystate does), so the
  speed table is about the engine under sm; what sm adds is the step before it: finding the machines in the code,
  drafting their tables, and checking the code against them. Measured on algorecall (3,677 files, not used to tune sm)
  and on nine planted cases.
- Where used: the announcement's wording; no code changed.

## 2026-12-03 · Twenty and cal.com, as test apps (found by us)

- What: Twenty (github.com/twentyhq/twenty, `packages/twenty-front/src` at `b53f1832`) and cal.com
  (github.com/calcom/cal.com, `apps/web`, `packages/features`, `packages/ui` at `ae027bb`), the checkouts plumb's
  big-app work already kept on vm-agent.
- Why: the owner, after the algorecall run: "we lack data ... i think we also have twenty and cal.com as well". Two
  large apps sm was never tuned on, public, so their labels can live in the repository.
- What it changed: the history test for machines (spec 18.3) and the four bug checks (spec 21), each rule cut back by a
  labelled miss in these apps.
- Where used: journey chapter 18, `bench/precision`.

## 2026-12-03 · React, "Synchronizing with Effects", fetching data (found by us)

- What: react.dev's guidance that an effect fetching data needs a cleanup that ignores a stale answer.
- Why: the source behind `sm/effect-race` and its fix wording.
- Where used: spec 21.

