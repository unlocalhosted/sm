<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-dark.png">
    <img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-light.png" width="840" alt="sm, a state oracle for coding agents: every order of events tried, the one that breaks found. A tree of eight orders from start; seven end in a tick, one is traced in red through notice.show, upload.send and upload.cancel and ends broken.">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@unlocalhosted/sm"><img src="https://img.shields.io/npm/v/@unlocalhosted/sm?style=flat-square&label=npm&labelColor=191817&color=f5f3ee" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@unlocalhosted/sm"><img src="https://img.shields.io/npm/dm/@unlocalhosted/sm?style=flat-square&label=downloads&labelColor=191817&color=f5f3ee" alt="npm downloads a month"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/@unlocalhosted/sm?style=flat-square&label=license&labelColor=191817&color=f5f3ee" alt="license"></a>
  <img src="https://img.shields.io/badge/node-22%2B-f5f3ee?style=flat-square&labelColor=191817" alt="Node 22 or newer">
  <img src="https://img.shields.io/badge/llm%20inside-none-23905f?style=flat-square&labelColor=191817" alt="No LLM inside">
</p>

<p align="center">
  <a href="#get-started">Get started</a> · <a href="docs/spec.md">Spec</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="https://react-plumber.com/docs/sm">In React Plumber</a>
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
```

A project opts in with `.state/config.json`: which files to read, and whether tables live in the code, in sidecars, or
both.

```json
{ "schema": 1, "mode": "both", "include": ["src/**/*.ts", "src/**/*.tsx"], "exclude": ["**/*.test.*"] }
```

```sh
npx sm check            # what in the code breaks its table, and state that acts like a machine with no table
npx sm draft --write    # write the tables your components already imply, to .state/machines/
npx sm prove            # every table's promises, over every order of events
```

Every command, each answering as JSON:

| Command | What it answers |
| --- | --- |
| `list`, `show <machine\|system>` | The machines and systems, and one in full |
| `on <machine> <state> <event>`, `paths <machine> <state>`, `gaps` | Where an event leads, the ways into a state, what a table leaves undecided |
| `check [files…]` | What the code does that its table does not say, and machines with no table |
| `prove [machines\|systems…]` | Each promise, kept or broken, with the steps that break it |
| `conform`, `coverage`, `affected` | Recorded runs against the tables, the edges no test took, the tests a change needs |
| `contract <file>`, `reach <machine…>` | What a file's machines may do, and how a driver gets into each state in a running app |
| `draft [files…] [--write]` | The table the code already implies, for state that has none |
| `diff <ref>`, `baseline write\|show` | What changed in the tables since a commit, and findings recorded as known |

The format, the binding pattern (`#send` as the only writer, flight tokens around `await`), every rule and the JSON
shapes are in [`docs/spec.md`](docs/spec.md).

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

Four mistakes in a component's state are plain in the code alone (spec 21). Each is an order of events a person can
cause, and the message says what they would see:

| Rule | The order of events | What goes wrong |
| --- | --- | --- |
| `sm/stuck-wait` | the request fails | `saving` was set before the await and is put back only on success: the button stays disabled |
| `sm/late-answer` | Cancel while a load is out | the answer lands anyway and moves the state back to `done` |
| `sm/effect-race` | the prop changes while the effect's request is out | the older answer can land last and show data for the old prop |
| `sm/timer-overlap` | a second click within the delay | the first timer puts "Copied" back early |

How often it is right, on apps it was not built on (hand labels and the scripts in [`bench/precision`](bench/precision)):
on Twenty and cal.com, all 7 machines it reports are real (before this rule, 6 of the 21 it reported were, besides 26
busy flags that the bug checks now read); of its 11 bug findings there, 8 are bugs a person can hit, 2 are not, and 1
turns on whether a library call can fail.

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
