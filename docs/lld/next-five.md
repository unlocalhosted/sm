# sm: the next five pieces of work

Low-level design, 2026-12-04, against sm 0.13.0 (`f6efbcb`).

This document ranks the open gaps by what users feel, then designs the top five. Every claim about the code names a
file and a line. Where I ran something, the command and its raw result are shown. Anything I did not check is marked
**guess**.

Three kinds of user are named throughout:

- **the team**: adopts sm in an organisation that forbids source edits, through `sm init`, the baseline and CI;
- **the agent**: edits code and reads what the edit hook prints;
- **the reviewer**: reads a pull request and never runs sm.

## 0. What I found that changes the list

I read the source and ran the CLI on small scratch repositories. Six things contradict or sharpen the gap list. The
first is a bug that should ship before any of the five.

### 0.1 Onboarding hides real bugs (new; not on the list)

A table that binds a field switches off two bug checks for that field, even when the table is one `sm init`
generated and nothing replaces the check.

- `src/bugs.mjs:163-165`: a class's `sm/stuck-wait` is skipped for every field in `boundHere`, which is every field,
  token or flag of any table on that class.
- `src/bugs.mjs:43` and `:88`: a component's `sm/late-answer` is skipped for every field any table of that component
  binds. The comment at `:28-29` gives the reason: the table's flight-check is stronger. But flight-check runs only
  for an in-file table or a bound token (`src/lint.mjs:59`), and a generated table has neither.

Reproduced on a class with two flags and a stuck wait (`Finder`: `this.working = true; await this.request(…);
this.working = false`):

```text
$ sm check --no-log --no-cache --text          # before init
sm: 2 findings:
src/finder.ts:2  implicit-machine …
src/finder.ts:6  stuck-wait
  `Finder.working` is set to `true` before the await on line 7 and put back only when it succeeds …

$ sm init && cat .state/baseline.json
{ "keys": [], "schema": 1 }

$ sm check --no-log --no-baseline --text       # after init
sm: no findings.
```

The same happened to `sm/late-answer` on a `Loader` component with `idle | loading | done` and a Cancel button: the
finding was there before `init` and gone after, and `sm prove` answered `skipped` for the table. The baseline does
not record the lost finding, so nobody is told.

By reading, this hides the one VS Code bug finding labelled real. `bench/precision/vscode.bugs.json` labels
`sm/stuck-wait|…/asyncDataTree.ts|AsyncFindController.applyPatternAsync|asyncWorkInProgress|2` as `bug`, and
`vscode.machines.json` labels `AsyncFindController|flags:activeSession,asyncWorkInProgress` as a machine, so `init`
gives it a table that binds `asyncWorkInProgress`. I did not run this on VS Code; the fixture above has the same
shape.

The fix is section 3.0 below. It is about ten lines and should go out as 0.13.1.

### 0.2 Gap 1: which guards draft reads today

`phaseTable` (`src/draft.mjs:116`) runs the write-site walk of spec 13.4 (`configFindings`, `src/writes.mjs:31`)
against an empty table. That walk reads `if`, early `return`, `switch` and `?:` guards in the function that holds the
write. What it does not read:

- a guard outside that function. Every function starts with no knowledge (`src/writes.mjs:218`, `block(ctx, …,
  new Map())`), so a handler rendered under `step === 'pick' && …` is drafted from every state;
- a named handler used only under a guard (`pinnedByTest`, `src/implicit.mjs:437`);
- a step after an await or in a timer (`pinnedByTime`, `:451`; `pinnedByAnswer`, `:472`). An await clears the
  knowledge (`src/writes.mjs:336`);
- `!==`. `truth` returns nothing for `x !== 'a'` being true (`src/writes.mjs:183`).

`flagTable` (`src/draft.mjs:159`) reads no guard at all: it applies each write group from every combination reached
(`:231-245`) and always adds the `widened` note (`:246`).

Reproduced on a three-step wizard where every write sits under a JSX test of `step`:

```text
$ cat .state/machines/wizard-step.json   # after sm init
"fill":   { "on": { "back": "pick", "clickReview": "review" } },
"pick":   { "on": { "clickFill": "fill", "clickReview": "review" } },      ← pick → review cannot happen
"review": { "on": { "back": "pick", "clickFill": "fill" } }                ← review → pick cannot happen
```

Six edges drafted, four real. Then one edit that adds a single guarded step (`review` → `done`), through the hook:

```text
$ echo '{"tool_input":{"file_path":"…/src/Wizard.tsx"}}' | sm check --hook
This edit adds state `done`; now lets `back` take `done` to `pick`; now lets `clickFill` take `done` to `fill`; now
lets `clickReview` take `done` to `review`; now lets `clickDone` take `fill` to `done`; now lets `clickDone` take
`pick` to `done`; now lets `clickDone` take `review` to `done` in `wizard-step`.
```

Seven statements, of which one is true. The agent gets a message like this after every edit to a machine.

### 0.3 Gap 2: default promises and what `prove` needs

`sm prove` skips a table with no flight and no promise (`src/tla.mjs:214`), and `check` selects machines the same way
(`src/check.mjs:90`). A generated table has no flight: draft only lists `flight` under `open` (`src/draft.mjs:311`).
Of the four default promises proposed:

- "every state reachable" and "no dead-end state" already exist as `sm/graph-unreachable` and `sm/graph-dead-end`
  (`src/graph.mjs:72-79`), and already run on generated tables as advice (`src/check.mjs:157-161`);
- "every wait ends" is `settles`, which is only allowed on a state with a flight (spec 16.1);
- "no late answer into a wrong state" is the built-in `noLateMove` (`src/model.mjs:160-162`), which also needs a
  flight.

So the missing piece is flights in generated tables. There is a second problem underneath. For a sidecar table with no
token, the model lets the table decide whether a late answer is taken (`src/model.mjs:140`: taken only when the
current state handles the event). The code does not ask the table: `setStatus('done')` after an await runs whatever
the state is. A precise table would make `prove` answer `kept` for code that has the bug. Section 3 handles both.

### 0.4 What "139 of 144 labelled machines found" measures

Labels are keyed by finding keys taken from sm's own runs (`bench/precision/make-labels.mjs:5-11`). A machine that no
version of sm ever reported cannot be in the set. The figure says how many labelled machines survived the tightening
of 2026-12-03. Machine recall is unmeasured, like bug recall.

### 0.5 Public bug labels by rule

Counted from the `*.bugs.json` files in `bench/precision`:

| Rule | bug | not | unsure |
| --- | --- | --- | --- |
| `sm/stuck-wait` | 9 | 3 | 3 |
| `sm/double-submit` | 5 | 1 | 0 |
| `sm/effect-race` | 4 | 1 | 0 |
| `sm/stale-read` | 0 | 1 | 1 |
| `sm/late-answer` | 0 | 0 | 0 |
| `sm/timer-overlap` | 0 | 0 | 0 |

`sm/stuck-wait` is 15 of the 28 public labels and holds every "can this call fail?" doubt. No public label exists for
`sm/late-answer` or `sm/timer-overlap`. Two consequences: work on "does this call leave the page, and can it fail"
touches most of what users see, and work that proves late answers has no public evidence of yield yet.

### 0.6 Smaller corrections

- **Monorepos (gap 9).** `packages` and `apps` are in `SOURCES` (`src/bin.mjs:392`) and become `packages/**/*.…`
  (`:413`), so `packages/*/src` is covered. The real fault: when any listed folder exists, every other top-level
  folder is dropped without a word (`extensions/`, `libs/`, `services/`, `frontend/`, `web/`). `void readdirSync`
  at `:414` is a leftover of a detection that was never written.
- **Tables are few on React apps.** `docs/details.md`: Twenty 6,727 files, 2 tables, 15 known findings; cal.com 6
  tables; Next.js 5; VS Code 188. On a React app the team meets sm through the bug findings far more than through
  tables. This pulls gaps 3 and 4 up and gaps 1 and 2 down.
- **Server code gets one bug rule.** Only `sm/stuck-wait` reads classes (`src/bugs.mjs:141-186`). Six of the seven
  server codebases report no bug finding at all.
- **The hook compares against HEAD analysed without tables.** `committedKeys` calls `analyzeCached(env.cache, rel,
  text, true)` with no sidecars (`src/bin.mjs:201`), while the working file is checked with them. Any rule whose
  result depends on a table can differ between "before" and "after" for a reason that is not the edit. After 3.0 this
  matters less; it should still pass `codeMap.get(rel)`.

## 1. Triage

Cost is rough working days for one person, tests and bench runs included. Confidence means the fix does what it
says; cost is the separate column.

| # | Candidate | Who feels it, and how | Confidence | Cost | Depends on |
| --- | --- | --- | --- | --- | --- |
| 0 | **New: a generated table hides stuck-wait and late-answer** (0.1) | The team: `init` reports fewer bugs than `check` did a minute before, and the baseline never records them. The agent: can add a stuck wait to a class that has a table and hear nothing | High: reproduced, cause is two conditions | 0.5 | none |
| 3+4 | Cross-file facts: what an imported call does, and whether it can fail (merged) | The team and the agent, on every bug finding: a helper in another file that fetches is missed; one that catches its own errors is reported. 3 of 15 stuck-wait labels are "unsure" for this reason | Medium-high for relative imports and a config list; medium for package clients | 5-7 | none; lands after 0 (same file) |
| 1 | Drafted tables guess transitions | The agent: the behaviour line after an edit is mostly false (0.2). The reviewer: table diffs carry edges that cannot happen. The team: graph findings on generated tables had to be made advice | High for React phases; medium for flags and classes | 4-6 | none |
| 9a | Findings never reach a pull request | The reviewer: sees a red CI job and JSON diffs under `.state/`. Nothing lands on the changed line | High: a formatter over fields that exist | 2-3 | better after 1 |
| 2 | `prove` does nothing after `init` | The team: the README says "once a machine has a table, `sm prove` tries every order"; after `init` every table is `skipped`. Reach is the number of tables: 2 to 188 per repo | Medium: needs a model change (0.3), and no public label shows late answers found in the wild (0.5) | 4-5 | 1 (needs the wait a write comes home from), 0 |
| 5 | Bug recall unmeasured; one labeller | Nobody directly. It decides whether 3+4 worked and which of 6 and 7 to build | High that it can be measured; medium that mined fixes are enough per rule | 2 tooling + 3-5 labelling | none |
| 7 | Only five bug patterns | The team: bugs of other shapes are not found. Which shapes matter is unknown until 5 reports | Medium per pattern; each needs labelled hits before it ships (spec 21's own rule) | 2-3 per pattern | 5, and 3+4 for rollback and concurrent mutations |
| 6 | Frameworks: reducers, Zustand, Vue, Svelte, Angular, status enums | A team whose state is not in `useState` or a class gets almost nothing (Twenty: 2 tables in 6,727 files). Large for them, zero for others | Medium for reducers and Zustand (one file each); low for stores written from many files | 4-6 per framework | 3+4's file summaries for stores; 5 to pick the first |
| 8 | Flag grouping over-groups in big classes | Teams with large classes: 15 of 54 labelled flag groups are not machines; a twenty-flag table is useless | Medium: the cause is transitive joining (`src/implicit.mjs:338-345`), the cure needs labels to tune | 2-3 | partly helped by 1 (guard-aware flag tables) |
| 9b | Editor diagnostics (LSP) | People who edit by hand with no agent hook | Medium | 5+ | none |
| 9c | `init` source detection | The team, once: folders silently left out | High | 0.5 | none |
| 9d | Regenerated tables churn in diffs | The reviewer | High that 1 removes most of it | in 1 | 1 |

### Ranking

1. **Cross-file facts (3+4).** Most of what users see is `sm/stuck-wait` and `sm/double-submit`, and both stand on
   "does this call leave the page, and does it fail". It is wrong in both directions today.
2. **Draft precision (1).** Every table, every hook message about behaviour and every table diff is built on it.
3. **Findings on the pull request (9a, with 9c).** The reviewer currently gets nothing; this is cheap and certain.
4. **Flights in generated tables, so `prove` runs after `init` (2, reshaped).** Makes a README promise true. Lower
   than the list implies: few tables per repo, and no public label shows yield.
5. **Bug recall bench (5).** Not felt by users, but 6 and 7 are guesses without it, and it gives items 1 and 4 a
   number. It starts first even though it ranks last.

Outside the five: fix 0 ships immediately. Gap 7 (more patterns), gap 6 (frameworks) and gap 8 (flag grouping) wait
for the bench to say which pattern and which framework. 9b waits.

Where I disagree with the list: gaps 3 and 4 are one piece of work; gap 2's default promises are the wrong mechanism
(0.3); gap 1 is narrower than stated (0.2); gap 9's monorepo claim is mostly wrong (0.6); and the list's order puts
tables first, where the measured usage (0.5, 0.6) says bug findings are what teams meet.

---

## 2. LLD 1: facts about calls into other files

### 2.1 The user problem

`sm/stuck-wait` reports a value set before an await and released only on success. It first decides whether the await
can fail. That decision is made from the callee's name and from this one file:

- `risky` (`src/bugs.mjs:69`, classes `:170`) needs `leavesPage(arg) && !caught(arg) && !byValue(fn, a) &&
  !handlesOwn(…)`.
- `leavesPage` (`:198-221`) is the regex `OUT` (`:245`), a second regex on `Mutation|Query|Request|Api|Fetch|…`
  (`:207`), and `localFunction` (`:228-244`), which follows a function declared in the same file two calls deep.
- `handlesOwn` (`:492-520`) looks for the callee only inside the component (`walk(root, …)`), so a module-level
  helper that catches is not seen either. `handlesOwnMethod` (`:361-378`) does the same for a class's own methods.
- `byValue` (`:469-485`) reads how the answer is used here (`result.status`, `const { error } = await …`).
- `leavesProcess` (`:356-359`) is a wider verb list for server code. `changes` (`:266-289`), which drives
  `sm/double-submit`, is the regex `CHANGE` (`:262`).

Reproduced with `src/api.ts` exporting `runCheck` (awaits `fetch`, no catch) and `saveSafely` (awaits `fetch` inside
a `try` whose `catch` returns), and a component that sets a flag around each, plus `client.items.persist(1)`:

```text
$ sm check src/Cross.tsx --no-log --text
sm: 1 finding:
src/Cross.tsx:9  stuck-wait
  `Cross().saving` is set to `true` before the await on line 9 … if `saveSafely(…)` fails, `saving` stays `true` …
```

- `saveSafely` is reported and cannot fail: a false positive, from the name.
- `runCheck` can fail and is not reported: a miss, from the name.
- `client.items.persist` is not reported: a miss; nothing reads what `client` is.

The docs say this is the weakest point ("whether a library call can fail at all", `docs/details.md`), and 3 of the
15 public stuck-wait labels are `unsure` because of it.

### 2.2 Design

Three sources of knowledge, asked in this order, each able to answer "unknown". The name regexes stay as the last
resort, so nothing found today is lost.

1. **The project's own list** in `.state/config.json`.
2. **A summary of each file's exported functions**, followed through imports.
3. **A table of known clients** by package name.
4. (as today) the name.

#### Data

```js
// src/summary.mjs — one per file, cached by the file's text
/** @typedef {{
 *   requests: boolean,      // its own body calls something known to leave the page or the process
 *   changes: boolean,       // … and that call changes something (a fetch with a method other than GET, a known mutate)
 *   swallows: boolean,      // every await sits in a try whose catch does not rethrow, or carries .catch (handlesOwn's test)
 *   verdict: boolean,       // a catch returns an object with a VERDICT key: failure comes back as a value
 *   awaits: Ref[],          // calls it awaits or returns outside a swallowing try: what its answer depends on
 *   line: number
 * }} FnFact */
/** @typedef {{ kind: 'local', name: string } | { kind: 'import', from: string, name: string, path: string[] } | { kind: 'member', path: string[] }} Ref */
/** @typedef {{ schema: 1, file: string, hash: string,
 *   exports: Record<string, { fn: FnFact } | { reexport: { from: string, name: string } }>,
 *   stars: string[],                                   // export * from '…'
 *   imports: Record<string, { from: string, name: string }>   // local name → source and exported name ('default', '*')
 * }} Summary */

// what a caller is told
/** @typedef {{ leaves: boolean | null, fails: 'throws' | 'value' | 'never' | null, changes: boolean | null,
 *   why: { file: string, line: number, text: string }[] }} CallFact */   // null: unknown, fall back
```

A summary is built from one file alone, so it caches by text like everything else. Following imports happens when a
question is asked.

#### Files

- **`src/resolve.mjs` (new).** `resolveImport(root, fromFile, specifier) → file | { pkg: string } | null`.
  Relative paths with the extension and `index` candidates `src/reach.mjs:76-84` already tries, plus `.mjs`, `.cjs`,
  `.mts`. `tsconfig.json` `baseUrl` and `paths`, read from the nearest one up to the root (comments stripped). A
  workspace package name mapped to its folder from the root `package.json` `workspaces` (**guess**: I did not check
  how pnpm's `pnpm-workspace.yaml` should be read; read both). A bare specifier that resolves to none of these is
  `{ pkg }`. `src/reach.mjs` should call this instead of its own copy.
- **`src/summary.mjs` (new).** `summarize(file, parsed) → Summary` and
  `factOf(env, fromFile, ref, depth = 0, seen) → CallFact`. `factOf` resolves the ref, loads the target's summary,
  and combines: `leaves` is true when the function `requests` or any of its `awaits` leaves; `fails` is `never` when
  it `swallows`, `value` when `verdict`, else `throws` when it leaves; `changes` likewise. Depth limit 3, a `seen`
  set for cycles, `null` for anything not resolved. `why` collects one line per hop.
- **`src/clients.mjs` (new).** A table: package → export → fact, and for hooks, what the returned function does.

  | Package and call | leaves | fails | changes | status |
  | --- | --- | --- | --- | --- |
  | global `fetch` | yes | throws (network only) | by `method` | as today (`src/bugs.mjs:270-275`, `:471`) |
  | `axios`, `ky`, `got`, `graphql-request` | yes | throws | by method name | **guess**, check each README |
  | `@apollo/client` `useMutation()[0]` | yes | throws unless `onError` is given | yes | **guess**, version-dependent |
  | `@apollo/client` `useLazyQuery()[0]` | yes | value or throws by major version | no | **guess**: this is Twenty's `unsure` label |
  | `@tanstack/react-query` `mutateAsync` / `mutate` | yes | throws / never (no promise) | yes | **guess** |
  | tRPC `.mutate()`, `.query()` | yes | throws | mutate: yes | **guess** |
  | `@supabase/supabase-js` builders | yes | value (`{ error }`) | by verb | **guess** |
  | `node:fs/promises`, `node:child_process`, `node:net` | yes (process) | throws | by verb | **guess** |

  Every row ships with a link to the library's own documentation in a comment and one fixture, or it does not ship.
- **`src/config.mjs`.** `loadConfig` (`:45-59`) passes through an optional key:

  ```json
  "calls": {
    "request": ["client.**", "api.*", "useServerAction"],
    "byValue": ["supabase.**", "safeFetch"],
    "safe":    ["track*", "logEvent"],
    "change":  ["client.**.create*"]
  }
  ```

  Patterns are matched with picomatch against the callee as a dotted path (`client.items.persist`). `request`: leaves
  and throws. `byValue`: leaves, failure is a value. `safe`: cannot fail. `change`: counts for `sm/double-submit`.
  `openCache` (`src/cache.mjs:23`) must add `calls` to `configHash`.
- **`src/bugs.mjs`.** `bugFindings(file, parsed, machines, facts)` takes a fourth argument,
  `facts: (callNode) => CallFact`. `leavesPage`, `leavesProcess`, `changes`, `caught`, `byValue`, `handlesOwn` and
  `handlesOwnMethod` are folded into one `callFact(arg)`: config list, then `localFunction` (kept), then `facts` for
  an imported name or a member path whose root is an import, then `clients`, then the regexes. `risky` becomes
  `fact.leaves && fact.fails === 'throws'`. `handlesOwn` also looks at module level.
- **`src/analyze.mjs:51-52`, `src/collect.mjs:48`, `src/cache.mjs:45-64`.** Thread a `facts` provider from `collect`
  to `bugFindings`. The provider records which files it read. `analyzeCached` stores them in the entry as
  `deps: { [file]: sha1(text) }` and, on a hit, re-hashes those files; a changed dependency is a miss. The key itself
  (`src/cache.mjs:53`) is unchanged. Summaries are cached as `.state/cache/sum-<sha1 of version, file, text>.json`.

#### Finding JSON, messages and config

- **Finding JSON** gains an optional `evidence` array (spec 5.2 is additive):

  ```json
  { "rule": "sm/stuck-wait", "file": "src/Cross.tsx", "line": 8, "…": "…",
    "evidence": [{ "file": "src/api.ts", "line": 1, "text": "runCheck awaits fetch(…) and does not catch" }] }
  ```

- **Message** names the reason when it came from another file: ``if `runCheck(…)` fails (it awaits `fetch` in
  src/api.ts:1 and does not catch), `busy` stays `true` …``. The hook prints messages (`textOf`,
  `src/bin.mjs:225-229`), so the agent sees it with no change to the hook.
- **No new flag.** `sm check --no-cache` still works; `calls` is the only new config key.
- **The hook** still checks the one edited file. An edit to `api.ts` that removes a `catch` changes findings in its
  importers, and the hook will not say so; the commit hook and CI will. A reverse index to name the importers is left
  out of this piece.

### 2.3 Edge cases and failure modes

- A callback from props (`onSave()`), a method on a field (`this.client.send`), a value returned by an unknown hook:
  unknown, so the name decides, as today.
- `export const x = wrap(async () => …)`: read the first function argument, as `localFunction` does (`:238`).
- Barrels and `export *`: followed, and each hop counts toward the depth limit.
- CommonJS: `const x = require('./y')` and `module.exports = { … }` only. Anything dynamic is unknown.
- A file that does not parse, sits outside the root or under `node_modules`: unknown.
- Cycles: the `seen` set returns unknown for the second visit.
- A generated API client of many thousand lines: summarised once, cached by text.
- More calls recognised as requests means more findings. Each new one still needs the rest of the rule (released
  only on success), and each is labelled before release (2.4).
- A wrong `tsconfig` mapping resolves to nothing, so the answer is unknown and the name decides.

### 2.4 How to measure

- `bench/precision/score-bugs.mjs` on all twelve codebases, before and after. Today: 25 real, 7 not, 5 unsure.
  The bar: no `bug` label is lost; at least 3 of the 5 `unsure` are decided either way by evidence in the finding;
  the 3 stuck-wait `not` labels are checked for whether a summary would have cleared them.
- Every new finding on Twenty, cal.com and Excalidraw is labelled. Bar: at least 0.80 of new findings real (the
  current overall share is 0.78).
- Recall from LLD 5's bench: the share of mined stuck-wait and double-submit fixes flagged before the fix, before and
  after this change. There is no number today.
- Time, on vm-agent, against `docs/details.md`: VS Code cold check 27 s, cached 1.7 s, edit hook 1.3 s. Bar: cold
  within 15%, cached under 2.0 s, hook under 1.5 s.

### 2.5 Integration tests (real CLI on fixtures)

New `test/fixtures/crossfile/` and `test/crossfile.test.mjs`:

- `runCheck` imported from `./api`: `sm/stuck-wait`, with `evidence` naming `api.ts`.
- `saveSafely` imported: no finding.
- `client.items.persist` with `calls.request: ["client.**"]`: reported; with `calls.safe`: not.
- Through a barrel (`./api/index.ts` re-exporting) and through a `tsconfig` path alias.
- A cycle (`a.ts` ↔ `b.ts`): terminates, falls back to the name.
- Cache: check once, add a `try`/`catch` to `api.ts`, check again without `--no-cache`: the finding in the importer
  is gone.
- `sm/double-submit` through an imported `createThing` that posts.

### 2.6 Size, risks, dependencies

About 700 lines of source (`resolve` 150, `summary` 250, `clients` 100, `bugs` 150, cache and plumbing 50) and one
fixture folder. Five to seven days with the labelling.

Risks: the client table is from memory and each row can be wrong; the dependency check adds file reads to a cached
run; monorepo resolution has many forms. Depends on nothing. Lands after fix 0 because both edit `src/bugs.mjs`. The
summaries are also what gap 6's stores would need (which file writes which atom); that is not built here.

---

## 3. LLD 2: draft precision

### 3.0 Fix 0: bug checks a generated table switches off

Not part of this LLD's design, but in the same subsystem and it ships before everything (0.1).

- `src/bugs.mjs:43`: build `bound` only from machines for which the stronger check runs: `m.form === 'file' ||
  m.tokenOk`. That is the condition under which flight-check runs (`src/lint.mjs:59`).
- `src/bugs.mjs:163`: the same for `boundHere`. **Guess**: the class suppression was added to avoid double reports on
  plumb's in-file machines; no comment says so.
- `src/bin.mjs:201`: pass the file's sidecars to `committedKeys` (0.6).

Tests, added to `test/onboard.test.mjs`: a class flag with a stuck wait and a component with a cancel undone are both
reported after `init`, and both keys are in `.state/baseline.json`.

Effect on teams that already ran `init`: findings that were hidden appear as new and fail CI. They are real. The
changelog says so and names `sm baseline write --allow-growth` for a team that wants to accept them as debt.

### 3.1 The user problem

Shown in 0.2: a wizard's table has edges that cannot happen, and one edit produces seven behaviour statements of
which one is true. In the code:

- an unguarded write becomes an edge from every other state (`src/draft.mjs:136-139`);
- flags are widened always (`:231-246`), and a group of twenty flags stops at 16 combinations (`MAX_STATES`, `:25`);
- because of this, graph findings on generated tables were turned into advice (`src/check.mjs:157-161`);
- `sync` rewrites the whole table on each change (`src/sync.mjs:124-136`), so a one-step edit is a many-line diff.

`historyOf` already knows better for the same writes (`src/implicit.mjs:388-488`), but it answers only yes or no
(`guarded` returns a boolean, `:401-414`).

### 3.2 Design

Put the knowledge where the write-site walk already keeps it, in `src/writes.mjs`, so `check` and `draft` both gain.

1. **Knowledge at a function's entry.** New `entryKnowledge(ctx, fn, parents) → K` in `src/writes.mjs`, used at
   `:218` instead of `new Map()`. Walk from `fn` out to the owner and `meet` what each enclosing test says, using the
   existing `truth`:
   - `IfStatement` and `ConditionalExpression`: the branch the function sits in;
   - `a && <…>`: `truth(a, true)`; `a || <…>`: `truth(a, false)`;
   - `SwitchCase` under `switch (field)`: its labels (as `:286-301` does for statements);
   - an early `return` before the statement that holds the function (`if (step !== 'pick') return null;`).
   A named function (`const back = () => …`, also through `useCallback`) takes the `join` of the knowledge at every
   place that names it; one unguarded use means none.
   **When it is sound**: only for React state (`isState`, `:100`), and only for a function that is not `deferred`
   (`:231`). A handler runs with the value of the render that made it, which is the current value when the event
   fires. It is not used for refs, classes or modules, where a callback made under a test can run after the value
   moved.
2. **One alias.** `const isPick = step === 'pick'` in the component body, then `{isPick && …}`: `truth` resolves an
   identifier that is a `const` initialised with a test of the field. One level, component body only.
3. **`!==` narrows.** `truth` gets the set of all states (`Object.keys(ctx.t.states)`); `x !== 'a'` being true is
   every state but `a` (`:183`). `write-state` already keeps the field inside that set.
4. **Where a late write comes home from.** In `expression` (`:336`), keep the field's knowledge from just before the
   await as `ctx.home` instead of dropping it. When a nested function is met, remember the knowledge at that point
   (`ctx.madeWith.set(fn, kk)`); a `deferred` function starts with that as its `home`. In `write` (`:417-423`), a
   `sm/source-unknown` finding carries `_home: string[]` when `home` knows the field. Keys starting with `_` never
   leave the pipeline (`src/findings.mjs:32`).
5. **`src/pins.mjs` (new).** Move `refs`, `nameOf`, `guarded` and `handedOn` out of `historyOf` so both files use one
   copy. `historyOf` must answer exactly as before; `bench/precision` proves it.
6. **`src/draft.mjs`, `phaseTable`.** A `source-unknown` with `_home` becomes edges from the home states only, and
   those states are recorded as waits (LLD 4 turns them into flights). Its `open` entry is of a new kind,
   `lands-late`: ``Line 7: `loadDone` is drafted from `loading`, where `load` waits. If another handler leaves
   `loading` first, the code still sets `done`.`` Without `_home`, as today.
7. **`src/draft.mjs`, `flagTable`.** Stop walking on its own. `block` (`src/writes.mjs:250-262`) records each write
   group with the knowledge before it when `ctx.collect` is set: `{ nodes, before: K, set: Map<flag, boolean> }`.
   `flagTable` runs `configFindings` once with a stub flag table (all domains `boolean`) and applies a group from a
   combination only when the combination fits `before`. In the `Finder` class of 0.1, `apply`'s write then leaves
   only `active`, and `close` no longer leaves `activeWorking`. The `widened` note is added only for groups with no
   knowledge.
8. **Event names.** Unchanged (`nameEdges`, `:92-97`). A rename still happens when a function gains a second target.

#### Draft, check, hook and sync output

- **`sm draft` JSON**: `open[].kind` gains `lands-late`. Tables have fewer edges.
- **`sm check`**: fewer `sm/source-unknown` advices. `sm/write-transition` (an error) can now fire on a hand-edited
  React sidecar where a JSX guard pins a source the walk could not see before. That is what the table is for, and it
  can fail a team's CI on upgrade.
- **The hook**: same form, true content. For the wizard edit of 0.2 it should print one line: ``This edit adds state
  `done`; now lets `clickDone` take `review` to `done` in `wizard-step`.``
- **`sm sync`**: on upgrade, every generated table is rewritten once (`updated`). `sync --check` fails in CI until
  someone runs `sm sync` and commits. The changelog and the CI step's failure text must say that in one line.

### 3.3 Edge cases and failure modes

- A handler used both under a guard and outside one: no knowledge, drafted wide as today.
- A handler passed to a child under a guard (`{step === 'fill' && <Child onNext={next} />}`): treated as guarded. The
  child could call it later, after the state moved. `historyOf` accepts the same risk today.
- A guard on a prop or on derived data: not about the field, no knowledge.
- Numbered phases are still skipped by draft (`src/draft.mjs:291`).
- Effects: no entry knowledge (hooks are not conditional; an early return above them is rare).
- A timer callback's `home` is the state its handler had just set. If the handler set nothing first, there is no
  home and the write is drafted wide.
- Soundness: fewer edges means `sm/write-transition` trusts the table more. On a generated, unedited table it cannot
  fire, because `sync` redrafts before `check` runs (`src/bin.mjs:171-175`).

### 3.4 How to measure

- **New bench `bench/tables/`.** `<app>.edges.json`: for a labelled real machine, the `from → to` pairs a person read
  from the code. Start with the public React ones (Twenty 3, cal.com 5, Next.js 4) plus ten sampled from Node and Bun
  and ten from VS Code: 32 tables. `score-tables.mjs` drafts each and prints edge precision and recall (event names
  ignored).
- There is no number today. The two fixtures in 0.2 give 4 of 6 and 3 of 6 real edges; that is a hint, not a
  baseline. Measure first. Proposed bar: edge precision at least 0.90, recall at least 0.95 (losing a real edge is
  worse than keeping a false one).
- **A count that needs no labels**: `sm/source-unknown` advices per generated table on all twelve codebases, before
  and after.
- **Unchanged**: `bench/precision/score.mjs` must print the same machines kept and the same precision.
- **The agent's view**: for ten single-step edits on labelled machines, the number of "now lets" statements the hook
  prints and how many are true.

### 3.5 Integration tests

New `test/fixtures/draft/` and `test/draft.test.mjs`. Tables are output other tools read, so the test pins the JSON.

- `wizard.tsx`: exactly the four real edges.
- `loader.tsx`: `idle → loading`, `loading → done` (home), `loading → idle`; an `open` entry of kind `lands-late`.
- `finder.ts` (flags): no edge out of a combination the guards exclude; state `working` alone is not in the table.
- `alias.tsx`: the `const isPick = …` form.
- `mixed.tsx`: a handler used guarded and unguarded stays wide, with `unknown-source` in `open`.
- In `test/onboard.test.mjs`: after `init`, an edit that adds one guarded step makes the hook print exactly one
  "now lets" statement, and `sync` reports `updated` with one new move.
- In `test/react.test.mjs`: a hand-written sidecar and a JSX-guarded write the table does not allow:
  `sm/write-transition`.

### 3.6 Size, risks, dependencies

About 400 lines (`writes` 150, `draft` 150, `pins` 100 moved), three to four days, plus one to two days for the edge
labels.

Risks: the child-callback case above; a one-time rewrite of every generated table; new errors on hand-edited React
sidecars. Depends on nothing. LLD 4 depends on step 4. Gap 9d (churn) is mostly answered here.

---

## 4. LLD 3: findings on the pull request

### 4.1 The user problem

The reviewer never runs sm. What reaches them today:

- a CI job that prints text to its log (`sm check --text --no-log` in the workflow `init` writes,
  `src/bin.mjs:458-473`);
- diffs of `.state/machines/*.json`, `.state/generated.json` and `.state/baseline.json`.

There is no SARIF and no annotation output (`BOOL_FLAGS`, `src/bin.mjs:15`, has `--text` only). A finding already
carries everything an annotation needs: `file`, `line`, `column`, `endLine`, `endColumn`, `rule`, `message`, `fix`
(`src/findings.mjs:6-8`). And `sm diff <ref>` already knows what a change did to each table, but only as JSON; the
sentence form exists for the hook alone (`behaviourOf`, `src/bin.mjs:232-244`).

Separately, `init` picks source folders from a fixed list and says nothing about what it left out (0.6).

### 4.2 Design

- **`src/format.mjs` (new).** Three pure functions over the sorted findings of a `check` answer:
  - `github(findings)`: one workflow command per error,
    `::error file=<file>,line=<line>,endLine=<endLine>,title=sm/<rule>::<message> Fix: <fix>`, with `%`, newlines,
    `,` and `:` escaped as the runner requires. After the first 10, one `::notice::` line with the count left and
    the command to list them. **Guess**: GitHub shows a limited number of annotations per step (I recall 10 errors);
    check the current limit before fixing the number.
  - `sarif(findings, version)`: SARIF 2.1.0, one `run`, `tool.driver.name: "sm"`, one `rules` entry per rule seen
    (`id`, `shortDescription`, `helpUri` to the rule's anchor in `docs/spec.md`), one `result` per finding with
    `ruleId`, `level` (`error`, or `note` for advice), `message.text` (message and fix), one `physicalLocation` with
    the region, and `partialFingerprints: { "sm/key": <key without its ordinal> }` so a finding keeps its identity
    when lines move. `evidence` from LLD 1 becomes `relatedLocations`.
  - `text`: move `textOf` here unchanged.
- **`src/bin.mjs`.** `--format <text|github|sarif|json>` joins `VALUE_FLAGS` (`:14`). `--text` stays as an alias.
  `check` (`:624-635`) writes the chosen form to stdout; exit codes do not change.
- **`sm diff <ref> --text`.** Prints the sentence form of `behaviour(diffs)` for every table the range changed, one
  paragraph per table, for the job summary. Worth showing only once LLD 2 has landed; before that it prints the
  noise of 0.2.
- **The workflow `init` writes** becomes:

  ```yaml
  - run: ./node_modules/.bin/sm sync --check
  - run: ./node_modules/.bin/sm check --format github --no-log
  - run: ./node_modules/.bin/sm diff origin/${{ github.base_ref }} --text >> "$GITHUB_STEP_SUMMARY"
    if: always()
  ```

  with `fetch-depth: 0` on the checkout so the base ref exists. SARIF upload is not wired by default: it needs
  `security-events: write` and, on private repositories, code scanning to be available (**guess**: check GitHub's
  current terms). `docs/details.md` shows the three lines to add for teams that have it.
- **`init` source detection** (`src/bin.mjs:405-418`). Keep the list. After choosing, list the root's other folders
  that hold TS or JS files (one level, skipping `EXCLUDE` and dot-folders) and report them:
  `steps[0].skipped: ["extensions", "web"]` and a line in `next`: ``Not read: extensions/, web/. Add them to
  `include` in .state/config.json if they hold source.`` Remove the dead `readdirSync` at `:414` by using it here.
- **`sync --check` failure text.** When it exits 1 it prints only JSON actions. Add `--format github` there too:
  ``::error::The state tables are out of step with the code. Run `sm sync` and commit .state/.``

### 4.3 Edge cases and failure modes

- A finding whose file is a sidecar (`sm/promise-broken`, `sm/graph-*`): annotated on the JSON file, which is in the
  diff when the table changed. Correct, if less visible.
- A finding on a line the pull request did not touch: GitHub shows it in the checks tab, not inline. Expected.
- Monorepo where `.state/` is not at the repository root: paths in annotations must be relative to the repository.
  `--format github` prefixes the path from `git rev-parse --show-prefix` taken at the sm root.
- Messages contain backticks and quotes: the escaping function is the whole risk of the `github` form.
- Forked pull requests: workflow commands work with no token; SARIF upload needs one.

### 4.4 How to measure

- One real pull request on a scratch GitHub repository with the onboard fixture: the stuck-wait appears on its line
  in the Files view, and the job summary reads as one true sentence per changed table. A screenshot is the proof.
  (Outward: pushing to a repository needs the owner's go-ahead.)
- `--format sarif` output validated against the SARIF 2.1.0 JSON schema, and loaded once in a SARIF viewer.
- No timing bar: formatting is linear in findings.

### 4.5 Integration tests

In `test/cli.test.mjs` and `test/onboard.test.mjs`:

- `check --format github` on the bugs fixture: one `::error` line per error finding, with file and line; a message
  with a comma and a newline is escaped; exit code 1.
- `check --format sarif`: parses, has one result per finding, `ruleId` and region match the JSON answer, fingerprints
  are stable when a blank line is added above the finding.
- `init` in a repo with `src/` and `web/`: `web` is in `skipped` and named in `next`.
- `diff <ref> --text` after a one-step edit: one sentence naming the new state.

These pin exact output, which is allowed here: other tools read it.

### 4.6 Size, risks, dependencies

About 250 lines and two to three days. Risks: GitHub's limits and escaping rules, both checkable in an hour. The
`diff --text` part depends on LLD 2 to be worth reading; the rest depends on nothing.

---

## 5. LLD 4: flights in generated tables

### 5.1 The user problem

After `init`, on the scratch repository of 0.1:

```text
$ sm prove
"results": [ { "id": "loader-status", "status": "skipped",
               "reason": "no flight and no promise: nothing lands late, and the graph checks cover the rest" }, … ]
"summary": { "checked": 0, … }
```

The README says `sm prove` works "once a machine has a table". For a team that may not edit tables by policy or by
habit, it never does. The cause is in 0.3: no flights in drafts (`src/draft.mjs:311`), and a model that would answer
`kept` for unguarded code even if there were (`src/model.mjs:140`).

This ranks fourth because its reach is the number of tables (2 on Twenty, 188 on VS Code) and because no public
label shows a late answer found in the wild (0.5). It is still worth doing: it makes a stated promise true, and the
model sees orders the pattern in `src/bugs.mjs:86-97` cannot (below).

### 5.2 Design

Three steps, with no new promise kind.

1. **Draft the flight** (`src/draft.mjs`, on top of LLD 2 step 6). A state that a late write comes home from gets
   `"flight": "<function name>"`, and the table gets `"flights": { "<name>": { "ifLeft": "drop" } }`. `ifLeft` is
   required (`sm/machine-flight-undecided`, `src/machine.mjs:473-476`). `drop` is the default expectation: an answer
   whose state was left does nothing. `prove` then says whether the code keeps to it. The `open` list still says
   that `ifLeft` is a person's decision. Flag tables get the same from `latchOf` (`src/implicit.mjs:619`).
2. **Tell the model what the code does not check** (`src/tla.mjs`, `factsOf`, `:30-152`). For a sidecar-bound
   machine, add `unguarded: string[]`: the answer events whose write runs with no knowledge of the field and no test
   that this run is still current, between the await and the write. Use the two tests that exist: the write is
   `sm/source-unknown` in the 13.4 walk, and `guardedByRun` (`src/bugs.mjs:577-600`) is false. Move `guardedByRun`
   to `src/pins.mjs`. Also return `unguardedAt: Record<event, { file, line }>`.
3. **Let an unguarded answer land** (`src/model.mjs:133-142`). Add `Unguarded_<m>` and one branch to `Land`, before
   the `left` case: when `e ∈ Unguarded` and `st ≠ p[4]`, the machine moves to `Target(p[4], e)` (where the write
   sends it from home) and `last.kind` is `"stale"`. `move` (`:106-120`) needs a variant that takes the target.
   `NoLateMove` (`:160`) then breaks, and `storyOf` (`:206-207`) already has the words: "the late load answer
   `loadDone` lands in `idle`, which it does not belong to, and moves it to `done`". In-file machines are untouched:
   their writes go through `#send`, where the table does decide.

Then, in `src/check.mjs:99-105`: for a sidecar machine, report `sm/stale-answer` at `unguardedAt` (the code line the
agent can fix) and keep the key on the machine id, so the baseline still matches. And in `src/bugs.mjs:88`, after
fix 0: skip `sm/late-answer` for a field only when its table has a flight on that wait, because `sm/stale-answer`
now reports it with the steps.

What the model adds over the pattern: `sm/late-answer` needs another handler that writes a third literal value
(`away`, `src/bugs.mjs:89-90`). The model also finds a path of two steps away from the wait, and any state a linked
system moves it to.

**Not in this piece**, each for a reason:

- *"Every wait ends" by default.* The model has no "the request fails" step unless a flight has a `timeout`
  (`src/model.mjs:143-150`). Adding one would decide failure with the same test `sm/stuck-wait` uses, so it would
  prove nothing new. `sm/stuck-wait` stays the reporter (and after fix 0 it is no longer hidden).
- *`oneAtATime` by default.* Leaving a wait and starting it again while the first answer is out is a real hazard,
  and `noLateMove` misses it because the answer lands in a state of the same name (`:136`, `st = p[4]`). But as a
  default it would report every restartable wait with no token, as an error. It needs labels first (LLD 5).
- *Reachable, dead end.* Already graph checks (0.3).

#### Sidecars, prove and check output

- **Generated sidecars** gain `flight` on waiting states and a `flights` key. `sm draft` JSON likewise.
- **`sm prove`** after `init`: machines with a wait are `kept` or `broken` instead of `skipped`.
- **`sm check` and the hook**: `sm/stale-answer` on generated tables, at the code line:

  ```text
  src/Loader.tsx:7  stale-answer
    A late answer can move `loader-status` from a state it does not belong to: starts in `idle`; `loadLoading` in
    `idle` → `loading`; `cancel` in `loading` → `idle`; the late load answer `loadDone` lands in `idle`, which it
    does not belong to, and moves it to `done`.
    Fix: Give `loader-status` a token …
  ```

  The fix text for a React sidecar (`fixFor`, `src/tla.mjs:183-186`) should be the one `sm/late-answer` gives
  (`src/bugs.mjs:95`): a run number in a ref, or an abort. "Give it a token (`token` in its table)" tells a team that
  does not edit tables to edit a table.
- **`init`**'s baseline records these findings, as it does every error.

### 5.3 Edge cases and failure modes

- Two awaits in one function with a write between: two waits, two flights named `<fn>` and `<fn>2`.
- A wait whose answer write is under a run check: not in `unguarded`; the model drops it; `kept`.
- `answers: null` (`src/tla.mjs:57`, a write the oracle cannot read): the model already takes every event out of the
  flight state as an answer. With `unguarded` unknown too, treat none as unguarded, so nothing new is claimed.
- A flag table: the event that lands is a write group; `unguarded` is by event name, which `nameEdges` keeps unique
  per meaning.
- Cost: each check is its own process (`spawnSync`, `src/tla.mjs:173`), cached by the model's text
  (`src/model.mjs:271-278`). `init` on VS Code would run it for every table with a wait. **Guess**: a few hundred
  milliseconds each uncached, so tens of seconds once. Measure before release. If the edit hook goes over 1.5 s, run
  `prove` in the hook only when the model text changed, which the cache already detects.
- `.state/models/` grows by one module per table with a wait; it is not committed (spec 15.1).

### 5.4 How to measure

- On the twelve codebases after `init`: tables with a flight, `prove` verdicts by kind, and every `broken` one
  labelled real or not. There is no number today: zero tables are checked.
- Private labels: every labelled-real `sm/late-answer` on crafting-ui must still be reported, as either rule.
- Time: `init` and the edit hook on VS Code against 34 s and 1.3 s.
- From LLD 5: the share of mined "ignore the stale answer" fixes whose pre-fix code is flagged.

### 5.5 Integration tests

In `test/onboard.test.mjs` and `test/promises.test.mjs`:

- After `init` on the loader fixture: the sidecar has `flight` on `loading`; `sm prove` reports `broken` with a
  story of three steps; `sm check` reports `sm/stale-answer` at the write's line in the `.tsx`; `sm/late-answer` is
  not also reported.
- The fixed twin (a run number checked after the await): `kept`.
- A hand-edited sidecar with a token: behaves as today.
- The hook after an edit that removes the run check: one finding, `stale-answer`, with the story.

### 5.6 Size, risks, dependencies

About 250 lines (`draft` 60, `tla` 80, `model` 50, `check` and `bugs` 30, `pins` 30), four to five days with the
measuring. Risks: the model change is small but touches what every proof means for sidecar machines, so all of
`test/promises.test.mjs` must pass unchanged; cost on large repositories; a default (`ifLeft: drop`) that is intent
written by a tool. Depends on LLD 2 step 4 and on fix 0.

---

## 6. LLD 5: recall bench

### 6.1 The problem

- Bug recall has never been measured. Machine recall has not either (0.4).
- Every label is one person's, and that person also wrote the rules.
- Gaps 6 and 7 list frameworks and patterns to add. Nothing says which of them real bugs fall into.

Fix commits answer all three. A maintainer who fixed a stuck spinner is a second judge who never saw sm.

### 6.2 Design

Everything goes in a new folder, `bench/recall/`, with no change under `src/`.

- **`mine.mjs <repo> [--since <date>]`.** Two samples per repository.
  - *By shape*, for the rules sm has: commits to `.ts`/`.tsx`/`.js` files whose diff adds one of: a `finally` or a
    `catch` that holds a setter or a `this.x =` (stuck-wait); a cleanup `return` or an `AbortController` in a
    `useEffect` (effect-race); `clearTimeout` (timer-overlap); a `disabled`/`loading` prop or an early return on a
    busy value (double-submit); a comparison of a run number or `signal.aborted` after an await (late-answer). Found
    with `git log -G`, then confirmed by parsing the file before and after with `src/parse.mjs`: the construct is new
    and sits in a function that sets state before an await.
  - *By words*, for what sm does not have: commits whose message matches `race|stale|stuck|spinner|twice|double
    (click|submit)|loading forever|cancel|rollback|optimistic`, sampled at random, 100 per repository.
- **Labels**, `bench/recall/<repo>.fixes.json`:

  ```json
  [{ "sha": "…", "file": "…", "fn": "…", "class": "stuck-wait | effect-race | … | optimistic-no-rollback | other",
     "where": "useState | class | reducer | zustand | store | other", "is": "state-bug | not", "by": "a", "note": "…" }]
  ```

  `class` ranks gap 7; `where` ranks gap 6.
- **`score.mjs <repo> <fixes.json>`.** For each `state-bug`: materialise the file at `sha^` and at `sha` in a
  scratch tree with a minimal `.state/config.json`, run `sm check <file> --no-baseline --no-log --no-cache`, and
  record: flagged before (the right rule, in the labelled function), and not flagged after. Prints, per rule: fixes,
  flagged before, share, and "still flagged after the fix" (a false positive made visible by the fix). After LLD 1
  the file alone is not enough; the scorer then checks out the whole tree at each commit (on vm-agent, one
  repository at a time).
- **A second labeller.** On a random 50 of the existing 144 machine labels and all 37 bug labels, a second person
  labels blind. Report agreement (Cohen's kappa) per label kind in `bench/precision/README.md`. Disagreements are
  settled in writing and the reason goes into the label definitions. If no second person is available, the README
  says so, and the mined fixes are the independent evidence.
- **Repositories.** The nine public ones already cloned, plus React apps with long histories. **Guess** at a list:
  Mattermost web app, Grafana, Outline, Plane, Supabase Studio; check licences and size first.

### 6.3 Edge cases and failure modes

- Mining by shape finds the bugs sm is shaped to find, so recall from that sample is an upper bound. The by-words
  sample is the honest one; report both, apart.
- A fix commit often touches several things. The label names one function; a fix that cannot be pinned to a function
  is labelled `other`.
- The pre-fix file may not parse with today's parser options, or may import files that no longer exist: counted as
  "not checked", never as a miss.
- Small numbers per rule. Report the count beside every share, and no share under 10 fixes.

### 6.4 What it must deliver

- Recall per rule, by-shape and by-words, with counts. Aim for 30 or more fixes each for stuck-wait and effect-race.
- A table of state-bug classes by frequency from the by-words sample. The top classes sm lacks become gap 7's order.
- A table of where the state lived. If reducers and stores hold a large share, gap 6 moves up and the table says
  which framework first.
- Agreement between two labellers, or a plain statement that there was one.
- The same scorer rerun after LLD 1 and LLD 4, so each has a before and an after.

### 6.5 Tests

One integration test, `test/recall.test.mjs`: build a git repository with two commits in a temp folder (a stuck wait,
then its `finally`), run `mine.mjs` and `score.mjs` on it, and assert one fix found, flagged before, clean after.

### 6.6 Size, risks, dependencies

Two days of tooling and three to five of labelling; the clones and full-tree runs go on vm-agent. Risk: too few
fixes for the rarer rules to give a number. Depends on nothing, and nothing in `src/` conflicts with it.

---

## 7. Order of work

Rank is by user impact. Order is by dependency and by what unblocks measuring.

```text
day 0     fix 0 (3.0) ───────────────► release 0.13.1
            │
            ├─► A  LLD 5  recall bench: mining and labelling      (bench/ only; runs throughout)
            ├─► B  LLD 2  draft precision                         (writes, draft, implicit → pins)
            ├─► C  LLD 1  cross-file facts                        (resolve, summary, clients, bugs, cache, collect)
            └─► D  LLD 3  PR output: formats, init report         (bin, format)
                              │
B done ─────────────────────► E  LLD 4  flights and prove         (draft, tla, model, check, bugs, pins)
B done ─────────────────────► D' `sm diff --text` in the workflow
A's first numbers ──────────► score C before and after; later, pick gap 7's patterns and gap 6's framework
```

- **Serial**: fix 0 before C and E (all three edit `src/bugs.mjs`). B before E (E needs where a late write comes
  home from, and `src/pins.mjs`). B before D' (the sentence form is noise until tables are precise).
- **Parallel**: A, B, C and D touch different files. The overlaps are small: C and D both add a flag or a field in
  `src/bin.mjs` and the finding shape (`evidence` → SARIF `relatedLocations`); B and C both pass through
  `src/analyze.mjs`. Agree the `evidence` field first.
- **One release per track**: B is one release because it rewrites every generated table once. C can ship behind
  nothing; unknown falls back to today's answer.
- **Measuring**: one run of `bench/precision` and the timing table on vm-agent at the end of each track, plus the
  new scorers. A's scorer is rerun after C and after E.

After the five: gap 7 and gap 6 in the order A's tables give, and gap 8 (flag grouping) once B has shown how much of
the VS Code noise was widening and how much was grouping.

## 8. Not verified

- Every row of the client table in 2.2.
- GitHub's annotation limit and the conditions for SARIF upload (4.2).
- The cost of an uncached `prove` per table on a large repository (5.3).
- That VS Code's labelled stuck-wait is hidden after `init`: shown by reading and on a fixture of the same shape,
  not by running on VS Code (0.1).
- Why class stuck-wait was suppressed for bound fields in the first place (3.0).
- pnpm and Yarn workspace resolution (2.2).
- All days and line counts are estimates.
- The scratch runs used four small files written for this document, in a temp folder; none are in the repository.
