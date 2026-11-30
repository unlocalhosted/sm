# sm

A deterministic state oracle for coding agents. Each piece of state declares its machine as plain data: a
`/** @machine */` object literal in its own file, or a sidecar in `.state/machines/<id>.json` bound to code that never
changed for the oracle. `sm` reads those declarations by parsing alone, checks the code against them, and answers
questions about them as JSON: the same input always gives the same output, with no LLM inside.

```sh
npm install --save-dev @unlocalhosted/sm   # Node 22 or later
```

```sh
sm list | show <machine|system> | on <machine> <state> <event> | paths <machine> <state> | gaps | check [files…] | prove [machines|systems…] | conform <runs.jsonl…> | coverage <runs.jsonl…> | affected <ref> <runs.jsonl…> | contract <file> | reach <machine…> | draft [files…] [--write] | diff <ref> | baseline write|show
```

A project opts in with `.state/config.json` (which files to read, and `mode`: `in-file`, `config` or `both`). See
`docs/spec.md` for the in-file format and its binding pattern (`#send` as the only writer, flight tokens around `await`),
the sidecar format and write-site checking (section 13), every rule and the CLI's JSON shapes.

`check` also blocks state that behaves like a machine and has no table (spec 3.10).

## React

State in React components is read too (spec 18): `const [x, setX] = useState(…)` is a field written by `setX`, and a
`useRef` holding a literal is a field read and written as `r.current`. A component or custom hook with a phase, booleans
that move together, or a flag held across an `await` and no table is reported, and `sm draft` writes the table its code
already implies:

```sh
sm draft src/components/CopyChip.tsx           # print the drafted sidecars, with what the code leaves open
sm draft --write                               # write them to .state/machines/ (never over an existing file)
```

A drafted table holds the states the code writes and compares, and each transition whose source a guard pins down. A
write with no guard is drafted from every other state, and the `open` list says so, along with what only a person can
decide: which events cancel, and what a late answer does. React tables are sidecars; the component does not change.
`sm/stale-read` reports a decision made on state after an `await`, or in a timer or promise callback, where it is an
earlier render's value.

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
