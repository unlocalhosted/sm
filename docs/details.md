<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-dark.png">
    <img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-light.png" width="840" alt="sm, a state oracle for coding agents: every order of events tried, the one that breaks found. A tree of eight orders from start; seven end in a tick, one is traced in red through notice.show, upload.send and upload.cancel and ends broken.">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@unlocalhosted/sm"><img src="https://img.shields.io/npm/v/@unlocalhosted/sm?style=flat-square&label=npm&labelColor=191817&color=f5f3ee" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@unlocalhosted/sm"><img src="https://img.shields.io/npm/dm/@unlocalhosted/sm?style=flat-square&label=downloads&labelColor=191817&color=f5f3ee" alt="npm downloads a month"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/npm/l/@unlocalhosted/sm?style=flat-square&label=license&labelColor=191817&color=f5f3ee" alt="license"></a>
  <img src="https://img.shields.io/badge/node-22%2B-f5f3ee?style=flat-square&labelColor=191817" alt="Node 22 or newer">
  <img src="https://img.shields.io/badge/llm%20inside-none-23905f?style=flat-square&labelColor=191817" alt="No LLM inside">
</p>

<p align="center">
  <a href="#get-started">Get started</a> · <a href="spec.md">Spec</a> · <a href="../CHANGELOG.md">Changelog</a> · <a href="https://react-plumber.com/docs/sm">In React Plumber</a>
</p>

Every piece of state in your app has a table: the states it can be in, the events that move it, what must always hold.
`sm` reads the tables and your code by parsing alone, checks the one against the other, and tries every order of
events against what the tables promise. The same input always gives the same answer, as JSON an agent can act on.

Here, an upload and the notice that says it is on its way. In one order of events the notice shows while nothing is
sending, which breaks the promise its system makes, and `sm check` says so at the line that made the promise:

```text
sm/promise-broken  .state/systems/upload-notice.json:24
```

> `upload-notice` breaks its promise `noticeOnlyWhileSending` (a notice says something is on its way): starts with
> `upload` in `idle`, `notice` in `hidden`; `notice`: `show` in `hidden` → `shown`.
>
> **Fix:** Make one wait for the other. When the code already keeps them apart, say how: a link on the event that
> starts one, `{ "when": "<machine>.<event>", "unless": ["<machine>.<state>"] }` (or `only`). When it does not, make
> that event wait in the code first, then add the link.

The same finding comes as JSON, with `rule`, `file`, `line`, `message` and `fix`, for an agent to act on.

<table>
  <tr>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-data-dark.png"><img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-data-light.png" width="48" height="48" alt="A table with its header row filled"></picture>
      <h3>State as data</h3>
      <p>A table is a <code>/** @machine */</code> object beside the state it describes, or a sidecar for code that never changes for it. Parsed, never run.</p>
    </td>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-orders-dark.png"><img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-orders-light.png" width="48" height="48" alt="A fan of paths from one state: two end in a tick, one in a red cross"></picture>
      <h3>Every order tried</h3>
      <p><code>sm prove</code> tries every order of clicks, late answers and closes against what each table promises, and names the steps of the one that breaks.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-react-dark.png"><img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-react-light.png" width="48" height="48" alt="Two states, one empty and one filled, with an arrow from the first to the second"></picture>
      <h3>Read from React</h3>
      <p><code>useState</code> and refs are read as fields. A value whose next state depends on its last, with no table, blocks <code>sm check</code>; four bugs a component's state can have are found with no table at all.</p>
    </td>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-agents-dark.png"><img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/glyph-agents-light.png" width="48" height="48" alt="A terminal prompt beside a pair of braces"></picture>
      <h3>Answers for agents</h3>
      <p><code>sm contract</code> hands an agent what a file's machines may do before it edits; the edit hook says what the edit changed in behaviour.</p>
    </td>
  </tr>
</table>

## Get started

```sh
npm install --save-dev @unlocalhosted/sm   # Node 22 or later
npx sm init                                # onboard this repository without editing a line of its code
```

`sm init` writes only `.state/`:

| File | What it is |
| --- | --- |
| `.state/config.json` | which files to read (the source folders it found; tests, stories and builds left out) |
| `.state/machines/<id>.json` | a table for each real machine it found, generated from the code: the code is never edited |
| `.state/generated.json` | which tables sm generated, with a hash of each, so it knows the ones no person has touched |
| `.state/baseline.json` | today's findings, recorded as known: only what is new fails from here on |
| `.state/hooks/` | the hook scripts (pre-commit, the agent hook settings, a CI workflow) |

Then `sm check` and `sm prove` work on the whole codebase from the first day, and the tables stay in step as people and
agents change the code (below). Teams that may edit their code can keep tables in it instead (`"mode": "both"`).

## Keeping the tables in step

Generated tables follow the code. On every run, `sm sync`:

| When the code… | the table… |
| --- | --- |
| gains a machine | is drafted, and recorded as generated |
| renames the component, class or field, or moves the file | is bound again to where the code went (matched by its field and states) |
| changes (a new step, a removed state) | is redrafted, if no person has edited it |
| loses the machine | is removed, if no person has edited it; an edited one is kept and reported as orphaned |

A table a person edited is theirs: sync rebinds it when its code moves, and never rewrites its states. The baseline
follows a moved file too, so a rename never brings back findings the team already accepted.

Where sync runs, from fastest feedback to last word:

| Where | Wire it with | What it does |
| --- | --- | --- |
| The agent's edit | `sm init --claude` (merges into `.claude/settings.json`) | after each edit: syncs that file's tables, then tells the agent only what its edit brought (below); before an edit, a Read hands it the file's contract |
| The commit | `sm init --git`, or `sh .state/hooks/pre-commit` in husky or lefthook | syncs the staged files, adds the updated tables to the commit, blocks only on new findings |
| CI | `sm init --ci`, or copy `.state/hooks/github-workflow.yml` | `sm sync --check` fails when a change came in without its tables; `sm check --format github` fails on new findings and puts each one on its line in the pull request |

The agent hook keeps tables in step while the work happens; the commit hook catches people and agents without it; CI is
the one that cannot be skipped. A pre-push hook adds nothing CI does not, and a post-commit hook would leave the tree
dirty after every commit, so neither is used. A failure of sm itself never blocks an edit or a commit: the hook says so
in a line and lets it through.

## Findings on the pull request

The workflow `sm init --ci` writes does three things on a pull request:

```yaml
- run: ./node_modules/.bin/sm sync --check --format github
- run: ./node_modules/.bin/sm check --format github --no-log
- run: ./node_modules/.bin/sm diff origin/${{ github.base_ref }} --text >> "$GITHUB_STEP_SUMMARY"
  if: always()
```

The second step turns each new finding into an annotation on its line in the Files view. GitHub shows 10 error
annotations per step; the eleventh error becomes a notice with the count and the command that lists them all. The third
writes one sentence per changed state table on the run's summary page (the checkout needs `fetch-depth: 0`, which the
workflow has, so the base branch is there). Annotations need no token, so they work on pull requests from forks.

SARIF is not wired by default. It needs code scanning, which is free on public repositories and a paid feature on
private ones, and the `security-events: write` permission (a fork's pull request does not get it). To add it:

```yaml
permissions:
  contents: read
  security-events: write
steps:
  # … checkout, setup-node, npm ci …
  - run: ./node_modules/.bin/sm check --format sarif --no-log > sm.sarif || true
  - uses: github/codeql-action/upload-sarif@v3
    with: { sarif_file: sm.sarif }
```

The `|| true` keeps the upload from being skipped when `check` exits 1; keep the `--format github` step above it so the
job still fails. Not verified here: the permission name and code scanning's availability on private repositories come
from GitHub's documentation as I recall it, and no SARIF was uploaded.

## How long it takes

Measured on vm-agent (8 cores, Node 22), on each codebase as a fresh git repository, 2026-12-03:

| Codebase | Files | `init` | Tables | Known | Check, first | Check, cached | Edit hook | Commit hook | CI `sync --check` | `init` memory |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| VS Code `src/vs` | 8,485 | 34 s | 188 | 40 | 27 s | 1.7 s | 1.3 s | 1.0 s | 4.2 s | 531 MB |
| Twenty front end | 6,727 | 4.6 s | 2 | 15 | 3.5 s | 0.4 s | 0.6 s | 0.5 s | 0.6 s | 406 MB |
| Next.js `packages/next/src` | 2,414 | 14 s | 5 | 37 | 12 s | 0.7 s | 0.5 s | 0.5 s | 2.0 s | 745 MB |
| cal.com web, features, ui | 1,867 | 2.7 s | 6 | 6 | 2.2 s | 0.2 s | 0.4 s | 0.4 s | 0.4 s | 179 MB |
| Excalidraw `packages` | 517 | 1.7 s | 4 | 5 | 1.5 s | 0.2 s | 0.3 s | 0.3 s | 0.2 s | 216 MB |
| NestJS `packages` | 736 | 1.0 s | 1 | 0 | 0.8 s | 0.2 s | 0.2 s | 0.3 s | 0.2 s | 142 MB |
| Node.js `lib` | 436 | 2.0 s | 10 | 2 | 1.7 s | 0.2 s | 0.2 s | 0.3 s | 0.3 s | 208 MB |

*Known* is the number of findings recorded in the baseline. *Edit hook* is one edit to a file with a machine: it syncs
that file's tables, checks it, and compares with the file as committed. The edit hook peaks at 148 MB on VS Code. The
first VS Code run found two slow spots: a class check that read every file once per table (cached check: 20 s) and one
git process per table in the hook (4.4 s). Both now run once per check.

## What the agent sees

After an edit, the hook answers in a few lines of text, only for what that edit brought, measured against the file as
last committed:

```text
Your edit to src/billing/Checkout.tsx brought 1 finding:

src/billing/Checkout.tsx:42  stuck-wait
  `Checkout().paying` is set to `true` before the await on line 44 and put back only when it succeeds: if `pay(…)` fails, `paying` stays `true` until the component remounts.
  Fix: Put it back in a `finally`: `try { await … } finally { setPaying(false) }`, or in the `catch` as well.
```

The exit code is 2, which Claude Code shows to the agent. Findings that were in the file before the edit are counted in
one line and not listed, so the agent fixes what it did and is not sent after old debt. When the edit changed a table,
the hook says how first ("This edit adds state `review`…"), and when sync updated a table, which one. `sm check --text`
prints the same form for people and CI logs; without `--text`, every command answers in JSON with a `fix` on each finding.

Every command, each answering as JSON:

| Command | What it answers |
| --- | --- |
| `list`, `show <machine\|system>` | The machines and systems, and one in full |
| `on <machine> <state> <event>`, `paths <machine> <state>`, `gaps` | Where an event leads, the ways into a state, what a table leaves undecided |
| `check [files…]` | What the code does that its table does not say, and machines with no table |
| `prove [machines\|systems…]` | Each promise, kept or broken, with the steps that break it |
| `conform`, `coverage`, `affected` | Recorded runs against the tables, the edges no test took, the tests a change needs |
| `contract <file>`, `reach <machine…>` | What a file's machines may do, and how a driver gets into each state in a running app |
| `init`, `sync [files…] [--staged] [--check]` | Onboard a repository from `.state/` alone; keep its tables in step with the code |
| `draft [files…] [--write]` | The table the code already implies, for state that has none |
| `diff <ref>`, `baseline write\|show` | What changed in the tables since a commit, and findings recorded as known |

The format, the binding pattern (`#send` as the only writer, flight tokens around `await`), every rule and the JSON
shapes are in [`docs/spec.md`](spec.md).

## React

State in React components is read too (spec 18): `const [x, setX] = useState(…)` is a field written by `setX`, and a
`useRef` holding a literal is a field read and written as `r.current`. A value is reported as a machine with no table when
what it becomes next depends on what it is now: a step reached only from the one before it, a "Copied" that goes back
to idle, booleans one handler moves together. A tab bar, a radio choice or a value copied from data is not one: any
value can follow any other. `sm draft` writes the table the code already implies:

```sh
sm draft src/components/CopyChip.tsx           # print the drafted sidecars, with what the code leaves open
sm draft --write                               # write them to .state/machines/ (never over an existing file)
```

A drafted table holds the states the code writes and compares, and each transition whose source a guard pins down. A
write with no guard is drafted from every other state, and the `open` list says so, along with what only a person can
decide: which events cancel, and what a late answer does. React tables are sidecars; the component does not change.
`sm/stale-read` reports a decision made on state after an `await`, or in a timer or promise callback, where it is an
earlier render's value and another handler can change it meanwhile.

## Bugs found without a table

Five mistakes in state are plain in the code alone (spec 21). Each is an order of events a person can cause, and the
message says what they would see:

| Rule | The order of events | What goes wrong |
| --- | --- | --- |
| `sm/stuck-wait` | the request fails, or an early `return` skips the reset | `saving` stays `true`: the button stays disabled, or a server's `this.running` never clears and the work never runs again |
| `sm/late-answer` | Cancel while a load is out | the answer lands anyway and moves the state back to `done` |
| `sm/effect-race` | the prop changes while the effect's request is out | the older answer can land last and show data for the old prop |
| `sm/timer-overlap` | a second click within the delay | the first timer puts "Copied" back early |
| `sm/double-submit` | a second press before a create answers | two records, two API keys: nothing is held and nothing is disabled |

`sm/stuck-wait` reads classes as well as components, so it works on server code (Node, Nest, a CLI). The others read
React components; state kept in a store (`useAtom`, `useRecoilState`, a value hook beside its setter hook) counts.

### Calls into other files

Whether a wait can fail depends on what the awaited call does. sm asks four sources in order and takes the first that
knows (spec 21.2):

1. Your list, `calls` in `.state/config.json`. Use it for a client sm cannot read:

   ```json
   "calls": { "request": ["client.**"], "byValue": ["safeFetch"], "safe": ["track*"], "change": ["client.**.create*"] }
   ```

   `request` leaves the page and throws; `byValue` hands its failure back in the answer; `safe` cannot fail; `change`
   counts for `sm/double-submit`. A pattern matches the call as written, with `.` between names.
2. The function itself, read in its own file and followed through imports, barrels, `tsconfig` paths, workspace
   packages and what a hook returns, up to three files. A helper that catches its own failure is not reported. One
   that awaits `fetch` without a `catch` is, whatever it is called.
3. A table of known clients, each row taken from the library's documentation: `fetch`, axios, ky, got,
   graphql-request, Apollo's lazy query and client, TanStack Query's `mutateAsync`, supabase-js, `node:fs/promises`.
4. The call's name, as before, for anything still unknown.

When the reason is in another file, the message names the line (``it awaits `fetch(…)` in src/api.ts:3 and does not
catch``) and the JSON finding carries it as `evidence: [{ file, line, text }]`. A cached result is read again when a
file it stood on changes. The edit hook still checks only the edited file: removing a `catch` from a helper shows up
in its importers at commit and in CI.

## How often it is right

Measured on twelve codebases, ten of which sm was never tuned on, by reading every finding (or a random sample) and
calling it real or not. The labels for the public ones and the scoring scripts are in [`bench/precision`](../bench/precision).

| Codebase | Kind | Machines reported | Share real (labelled) | Bugs: real / not / unsure |
| --- | --- | --- | --- | --- |
| Twenty | React CRM, 6,650 files | 3 | 1.00 | 10 / 2 / 1 |
| cal.com | Next.js app, 1,770 files | 6 | 1.00 | 4 / 2 / 0 |
| Excalidraw | React editor | 4 | not labelled | 3 / 0 / 1 |
| Node.js `lib/` | runtime, JS | 12 | 1.00 | none found |
| Bun `src/js` | runtime, TS | 12 | 0.92 | none found |
| Next.js `packages/next/src` | framework | 5 | 0.80 | none found |
| NestJS `packages` | server framework | 1 | 1.00 | none found |
| socket.io | client and server | 3 | 1.00 | none found |
| VS Code `base`, `platform` | editor, large classes | 40 | 0.78 | 1 / 2 / 2 |
| Fastify | server framework | 0 | | none found |
| algorecall, crafting-ui | the author's own apps | 580 | 0.98, 0.95 | 7 / 1 / 1 |

Over all twelve: 139 of 144 labelled machines are found, 91% of reported machines are real, and 25 of the 32 bug
findings that could be judged are bugs a person can hit. Where it is weakest: big classes with many unrelated flags
(VS Code), and whether a library call can fail at all.

## How sm compares with everystate, XState and Spock

They answer different questions, and sm uses everystate inside.

| | sm | everystate | XState | Spock |
| --- | --- | --- | --- | --- |
| What it is | a static checker for state in TS/JS code | a TLA+ model checker (TLC-compatible), in Rust | a library to run state machines and actors in your app | a model checker with its own spec language |
| What you write | nothing to start; a table beside the state, when you want proofs | a `.tla` spec and a `.cfg` | your machine, in XState's API | a `.spock` model |
| Reads your existing code | yes, by parsing | no | no (your code calls it) | no |
| Finds state machines nobody declared | yes | no | no | no |
| Finds bugs with no model written | yes, five kinds | no | no | no |
| Checks the code against the model | yes (`check`, and `conform` on recorded runs) | trace conformance, given a log | the machine is the code | no |
| Tries every order of events | yes, through everystate, on the tables | yes, on the spec | no (`@xstate/graph` walks paths for tests) | yes, on the model |
| Runs in your app | no | no | yes | no |
| Output | JSON findings with a fix, an agent hook | TLC text, or JSON | a running machine, a visual editor | per its docs |

**What sm is good for**: finding the state in an existing app that behaves like a machine, and the bugs in it that
need no model (a stuck spinner, a cancel undone, a stale answer, a double create); giving a coding agent a contract and
a check on every edit; turning a component into a table you can prove things about, without rewriting it.

**What it can't do**:
- prove anything about state that has no table: the five bug checks are patterns, not proofs;
- follow a request or an error handler further than three files, into `node_modules`, or through a method on a field
  (`this.client.send`);
- say whether a library call can fail, beyond the clients it has a documented row for and your own `calls` list (for
  the rest it reads names: `save…`, a mutation);
- tell a tab bar from a lifecycle that is set from three places and never tests itself;
- read state that lives outside the file's components and classes (a store written from many files is seen one
  component at a time);
- check speed, rendering, or anything that is not a value moving between states.

## Promises and systems

A table can promise what must always hold, and everystate checks it over every order of events: clicks, answers that
come back late, a close in between. A broken promise is reported at the line that made it, with the steps that break it.

```js
flights: { write: { ifLeft: 'handOff', timeout: 'slow' } },
promises: {
  writeTaken: { answered: 'write', why: 'a fix that was written always reaches the panel, with its Undo' },
  writingEnds: { settles: 'writing' },        // every wait ends, even when the answer never comes (the timeout)
  oneWrite: { oneAtATime: 'write' },
  bounded: { tla: 'run.fix_panel <= 3' },     // anything else, as a TLA+ expression
},
```

Several machines go together in `.state/systems/<id>.json`, with the links the code makes between them:

```json
{
  "schema": 1, "id": "fix-flow", "about": "the fix panel and the clean-up it hosts",
  "machines": ["fix-panel", "cleanup"],
  "links": [
    { "when": "fix-panel.close", "then": ["cleanup.stop"] },
    { "when": "fix-panel.take", "only": ["cleanup.idle"] },
    { "when": "cleanup.write", "unless": ["fix-panel.writing"] }
  ],
  "promises": { "oneWriterAtATime": { "never": ["fix-panel.writing", "cleanup.writing"] } }
}
```

A broken promise, as `sm check` (and the edit hook) reports it:

```json
{
  "rule": "sm/promise-broken",
  "file": ".state/systems/upload-notice.json",
  "line": 24,
  "message": "`upload-notice` breaks its promise `noticeOnlyWhileSending` (a notice says something is on its way): starts with `upload` in `idle`, `notice` in `hidden`; `notice`: `show` in `hidden` → `shown`.",
  "fix": "Make one wait for the other. When the code already keeps them apart, say how: a link on the event that starts one, `{ \"when\": \"<machine>.<event>\", \"unless\": [\"<machine>.<state>\"] }` (or `only`). When it does not, make that event wait in the code first, then add the link."
}
```

`prove` prints JSON (each check's verdict, story and fix); `check` and the edit hook report the same as findings at the
promise's line. Every mistake in a table or a system names the closest valid name and the one edit that fixes it.
Verdicts are kept until the model changes, so an edit that leaves it alone is checked at once. Spec section 16 has every
kind, link and rule; section 15 the late-answer check every table with a flight gets for free.

## Recorded runs

`prove` shows that the tables keep their promises. `conform` shows that the code moves the way the tables say. Record
the steps a real run takes (`instrument` in `src/trace.mjs` adds one call beside each machine's state assignment), then
check them:

```sh
sm conform runs.jsonl
```

Each run is checked against the same model `prove` uses, by everystate's trace conformance. Here the fix panel closed
one task after Blueprint left, though the link says the two happen together:

```json
{
  "id": "fix-flow",
  "status": "differs",
  "step": ["blueprint: on --leave--> leaving"],
  "before": ["blueprint: off --enter--> entering", "blueprint: entering --shown--> on", "fix-panel: closed --open--> resting"],
  "why": "in the model, `blueprint.leave` also moves `fix-panel` to `closed` (the run left it in `resting`), by the link `blueprint.leave` → `fix-panel.close`; the code did not take that step in the same task",
  "fix": "Take the linked step in the same task as this one (no await or timer between them), or, if the code means them to be apart, change the link to say so."
}
```

Spec section 17 has the step format, what each kind of difference means and how plumb records its browser tests.

The same runs answer two more questions (spec 19). `sm coverage runs.jsonl` lists, per machine, the edges no test took
and, per test, the edges only it takes. `sm affected <ref> runs.jsonl` lists the test files to run for the change since
`ref`: the tests that drove a changed machine or loaded a changed module, or every test when a change reaches code the
runs say nothing about.

## For agents

`sm contract <file>` prints what the machines in a file may do: their tables, promises and the links they are part of.
As a Claude Code hook after a Read (`sm contract --hook`), it hands an agent that contract before it edits; `check --hook`
after an edit says what the edit changed in behaviour ("now lets `retry` take `sending` to `idle`") before any finding.
A promise `prove` finds broken comes with `reproduce`: the counterexample as calls on the owner's methods, in order.

- `docs/brief.md`: the problem and the decision. `docs/research.md`: the prior art it was chosen against.
- `docs/journey.md`: how the project came about, layer by layer, with proofs. `docs/references.md`: every reference
  behind it.
- The spec was written while the tool lived in React Plumber (`tools/sm/`, `e2e/sm-*`); here those are `src/` and
  `test/`. History before the move: branch `state-oracle` of unlocalhosted/plumb, commits 4786a33, 26e3b62, 276bfc8.

```sh
npm test         # integration tests: the real CLI on fixtures cut from real bugs
npm run bench    # timings (median of 20 runs)
```
