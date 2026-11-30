# sm

A deterministic state oracle for coding agents. Each piece of state declares its machine as plain data: a
`/** @machine */` object literal in its own file, or a sidecar in `.state/machines/<id>.json` bound to code that never
changed for the oracle. `sm` reads those declarations by parsing alone, checks the code against them, and answers
questions about them as JSON: the same input always gives the same output, with no LLM inside.

```sh
npm install --save-dev @unlocalhosted/sm   # Node 22 or later
```

```sh
sm list | show <machine|system> | on <machine> <state> <event> | paths <machine> <state> | gaps | check [files…] | prove [machines|systems…] | conform <runs.jsonl…> | diff <ref> | baseline write|show
```

A project opts in with `.state/config.json` (which files to read, and `mode`: `in-file`, `config` or `both`). See
`docs/spec.md` for the in-file format and its binding pattern (`#send` as the only writer, flight tokens around `await`),
the sidecar format and write-site checking (section 13), every rule and the CLI's JSON shapes.

`check` also blocks state that behaves like a machine and has no table (spec 3.10).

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

- `docs/brief.md`: the problem and the decision. `docs/research.md`: the prior art it was chosen against.
- `docs/journey.md`: how the project came about, layer by layer, with proofs. `docs/references.md`: every reference
  behind it.
- The spec was written while the tool lived in React Plumber (`tools/sm/`, `e2e/sm-*`); here those are `src/` and
  `test/`. History before the move: branch `state-oracle` of unlocalhosted/plumb, commits 4786a33, 26e3b62, 276bfc8.

```sh
npm test         # integration tests: the real CLI on fixtures cut from real bugs
npm run bench    # timings (median of 20 runs)
```
