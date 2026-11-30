# How sm works

This document explains sm in two passes. Part 1 is the high-level design: the problem, the idea, the parts and how they
fit. Part 2 is the low-level design: the files, the data, and how each check reads code. The exact rules, messages and
JSON shapes are in `spec.md`; this document points there by section number (§) when it needs to.

One example runs through both parts: a copy button that says "Copied" or "Failed" for a moment after a click.

```tsx
export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState('idle');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
    setTimeout(() => setState('idle'), 1500);
  }
  return <button onClick={copy}>{state === 'copied' ? 'Copied' : state === 'failed' ? 'Failed' : 'Copy'}</button>;
}
```

---

# Part 1. High-level design

## The problem

Most bugs in interactive code are state bugs, and they come in a few kinds:

- a combination of flags nobody meant (`saving` and `editing` both true);
- a state with no way out (nothing handles Esc while a save runs);
- an answer that lands after the user moved on, and overwrites the newer state;
- a timer or listener that outlives the state that started it;
- an order of events nobody tried (close the panel while the write is still in the air).

The rules that would prevent these live in nobody's head for long. In the code they are spread across `if`s, booleans
and strings. A coding agent is worse at this than a person: it edits one function and can't see the other eight that
change the same state.

## The idea

Write the rules of each piece of state down as a small table, and let a tool check the code against the table.

The table lists the states, the events, and which event moves which state where. It is plain data: a JSON file, or an
object literal in the code. sm reads the table and the code **by parsing them**. It never runs the app, never evaluates
the table, and has no AI inside. The same files always give the same answer, as JSON.

For the copy button, the table is:

```json
{
  "schema": 1,
  "id": "copy-button-state",
  "binding": { "file": "src/CopyButton.tsx", "owner": "module", "function": "CopyButton", "field": "state" },
  "initial": "idle",
  "states": {
    "idle":   { "on": { "copyCopied": "copied", "copyFailed": "failed" } },
    "copied": { "on": { "copyTimeout": "idle" } },
    "failed": { "on": { "copyTimeout": "idle" } }
  }
}
```

It says: the button starts `idle`; a click takes it to `copied`, or to `failed` when the clipboard refuses; a timer
brings it back. Anything the code does that this table does not allow is a finding.

## Who uses it

sm is built for a coding agent first, and a person second.

- **An agent editing code.** After every edit, a hook runs `sm check` on the edited file. Findings come back as JSON with
  a file, a line, a message and one fix. Before an edit, the agent can ask questions: "in `copied`, what does
  `copyTimeout` do?" (`sm on`), "how do I get to `failed`?" (`sm paths`), "what does this file promise?" (`sm contract`).
- **CI and pre-commit.** `sm check` over the repo, against a baseline of findings already accepted, so old debt passes and
  only new findings fail.
- **plumber.** The every-state feature asks `sm reach` for the way into each state of a component (which element to click,
  which await to fail), then drives the real app there and judges what the person sees.

## The five jobs

```mermaid
flowchart LR
  code["Your JS/TS code"] --> sm
  tables["Tables<br/>(.state/machines/*.json<br/>or /** @machine */ in code)"] --> sm
  systems["Systems<br/>(.state/systems/*.json)"] --> sm
  runs["Recorded runs<br/>(runs.jsonl, optional)"] --> sm
  sm --> j1["1 · Find state with no table,<br/>and draft one"]
  sm --> j2["2 · Check the table itself"]
  sm --> j3["3 · Check the code<br/>against the table"]
  sm --> j4["4 · Prove what must always hold"]
  sm --> j5["5 · Answer questions"]
  j1 & j2 & j3 & j4 & j5 --> out["Sorted JSON<br/>(findings and answers)"]
```

**1. Find state that behaves like a machine but has no table.** sm looks for the shapes such state takes: a string field
written with several values and compared against them (a phase), several booleans that are set and tested together
(flags), a boolean set before an `await` and cleared after it (a latch). Each one is a finding. `sm draft` then writes
the table the code already implies, and lists what only a person can decide (which events cancel, what a late answer
should do).

For the copy button, `sm check` first reports `CopyButton().state` as "a machine without a table: it holds `copied`,
`failed`, `idle`, is written from 3 places and steered on by 2 comparisons". `sm draft --write` then writes the table.
None of the three writes has a guard that says which state it leaves, so the draft lets each one happen from every
other state (`copied` can go to `failed`, for example). The draft lists those edges as open, along with which events
cancel and who owns the `await`. Trimming them gives the table above.

**2. Check the table itself.** Before looking at code, sm checks the table as a graph: a state nothing can reach, a state
with no way out that isn't marked final, a state from which you can never get home, a state that doesn't decide what
Esc or close does, a state that waits on async work but has no event for its answer.

**3. Check the code against the table.** Every place the code changes the state must be a move the table allows. An
answer that comes back after an `await` must check that it is still the current run before it writes. A timer's handle
must be kept so the timer can be cleared, and a window listener must be removed. In React, a decision made on a state
variable after an `await` reads the old render's value, and sm says so.

For the copy button, `sm check` reports that the `setTimeout` handle is dropped. If the person clicks twice, the first
timer can reset the second "Copied" early.

**4. Prove what must always hold.** A table can carry promises: "an answer to the write is never lost", "the save
always ends, even if the server never answers", "these two parts never write at once". sm turns the tables into a model
and has everystate (a TLA+ model checker that needs no Java) try every order of events: clicks, answers that come back
late, a close in between. A broken promise is a finding at the line that made it, with the steps that break it.

**5. Answer questions, and work with real runs.** Queries answer from the tables alone, in milliseconds. If the test
suite records the steps its machines take, sm can also check that each run moved the way the tables say
(`conform`), list the table edges no test takes (`coverage`), and pick the tests a change needs (`affected`).

## Two ways to write a table

| | In the code (`/** @machine */`) | Beside the code (a sidecar) |
|---|---|---|
| Where | an `export const` object literal in the owner's file | `.state/machines/<id>.json` |
| The code | is shaped around it: one `#send(event)` method is the only thing that writes the state | stays as it is |
| How writes are checked | every `#send('x')` names an event the table knows; nothing else writes the field | every write the code already makes is checked where it stands |
| Strength | exact, so findings block | some writes can't be pinned down (no guard says which state they leave); those are advice |
| Used for | classes written for sm (plumber's overlay) | existing code, and all React state |

A project picks one with `mode` in `.state/config.json` (`in-file`, `config` or `both`).

## Where it fits in a project

```
your-repo/
  .state/
    config.json        which files sm reads, and the mode          (committed)
    baseline.json      findings already accepted                   (committed)
    machines/*.json    sidecar tables                              (committed)
    systems/*.json     machines that act on each other             (committed)
    cache/             per-file results, for speed                 (ignored)
    models/            generated TLA+ models                       (ignored)
    log.jsonl          every question and finding, over time       (ignored)
```

sm runs anywhere Node 22 runs. It reads `.js`, `.jsx`, `.ts`, `.tsx` and `.mjs`, so it works the same on browser
code, React components, Node servers, workers and CLIs. It does not read other languages, or the inside of `.vue` and
`.svelte` files.

## Why sm is built this way

- **Read, never run.** Parsing is fast (a file in milliseconds), safe (nothing executes) and gives the same answer
  every time. The cost is that sm sees only what the syntax says. Where the syntax doesn't say, sm reports "unknown"
  as advice and never guesses.
- **The table is data.** Literals only, no functions or computed values. An agent can read it, diff it and write it,
  and a model checker can use it without running anything.
- **Events are words from the domain.** Events are named `escape`, `close` or `take`, never `Escape` or `keydown`.
  One event has many sources (the Esc key, a close button, a parent closing), and the table says what the state does
  with the intent.
- **No runtime library.** The app ships nothing from sm. All of the checking happens in the editor, the hook and CI.
- **Findings have stable keys.** A finding's key doesn't contain its line number, so an edit above it doesn't make it new.
  That is what lets a baseline work, and lets the log track when a finding was opened and when it was fixed.
- **Blocking rules have no known false alarms.** A rule that can't be exact is advice. Every rule was tuned on real false
  alarms read in real code (plumber's overlay and engine, crafting-ui), and the tuning is written in the rule.

## What sm can't check

- It does not follow calls deeply. Writes made through more than one method call are not seen (the limits are stated
  per rule in the spec).
- A system's links are claims about the code. sm checks their names, and recorded runs check them against what happened.
  The code itself is not proven to keep them.
- A proof holds up to a bound: each machine may start up to 2 or 3 async jobs in one run of the checker.
- A write of a variable (`setState(next)`) gives sm no state name, so that move is unknown.

---

# Part 2. Low-level design

## The files

All source is plain ESM (`src/*.mjs`) with `// @ts-check`. There is no build step. It has four dependencies:
`oxc-parser` (parses JS, JSX, TS and TSX), `tinyglobby` and `picomatch` (find files), and `everystate` (model checking).

| Layer | Files | Job |
|---|---|---|
| Entry | `bin.mjs` | parse the arguments, run a command, print sorted JSON, set the exit code |
| Project | `config.mjs` | find the repo root (the folder with `.state/config.json`), read the config, list included files |
| Reading | `parse.mjs` | oxc parse, line and column from byte offsets, AST helpers |
| | `machine.mjs` | find `@machine` literals, read a table (in-file or sidecar), format errors, bind it to its owner, make the canonical table |
| | `sidecar.mjs`, `systems.mjs` | read `.state/machines/*.json` and `.state/systems/*.json` with positions |
| | `scope.mjs` | which identifiers inside a function refer to the owner's variable (shadowing) |
| Pipeline | `collect.mjs`, `analyze.mjs` | pair each code file with its sidecars, run one file through every check |
| | `cache.mjs` | per-file results keyed by the file's text, its sidecars, the mode and sm's version |
| Checks on a table | `graph.mjs` | unreachable, dead end, no way home, cancel gap, flight never lands; also `on` and `paths` |
| Checks on code | `lint.mjs` | in-file machines: single writer, known events, flight check, timer handle, send shape |
| | `writes.mjs` | sidecar machines: each write of the field checked where it stands |
| | `owners.mjs` | drag without `pointercancel`, window listeners never removed (no table needed) |
| | `implicit.mjs` | state with no table: phase, flags, latch, numbered phase, flags in an object |
| | `react.mjs` | `useState`/`useRef` as fields; decisions on a stale render's value |
| Proving | `tla.mjs`, `model.mjs`, `promises.mjs` | tables to TLA+, promises to invariants, everystate runs, verdicts cached |
| Runs | `trace.mjs`, `conform.mjs`, `coverage.mjs` | record steps in the running app, check runs against the model, count edges |
| Answers | `draft.mjs`, `reach.mjs`, `contract.mjs`, `diff.mjs` | write a table from code, the way into each state, a file's contract, what changed since a ref |
| Output | `findings.mjs`, `log.mjs` | finding shape, stable keys, sort order; the log and the open set |

## The life of one `sm check`

```mermaid
flowchart TD
  A["bin.mjs: parse args"] --> B["config.mjs: find root, read config"]
  B --> C["collect.mjs: load sidecars,<br/>map each code file to its sidecars"]
  C --> D{"cache.mjs:<br/>same text, sidecars,<br/>mode, version?"}
  D -- hit --> H
  D -- miss --> E["analyze.mjs, per file"]
  E --> E1["parse.mjs: oxc AST"]
  E1 --> E2["machine.mjs: tables found,<br/>format errors, owner bound,<br/>canonical table"]
  E2 --> E3["graph.mjs: the table as a graph"]
  E3 --> E4["lint · writes · owners ·<br/>implicit · react"]
  E4 --> H["findings for the file"]
  H --> I["tla.mjs: prove machines with<br/>async work or promises, and their systems"]
  I --> J["owner-unused (advice)"]
  J --> K["drop baseline keys, sort"]
  K --> L["log.mjs: drift / aligned"]
  L --> M["stdout: JSON, exit 0 or 1"]
```

Step by step:

1. **Arguments and root.** `bin.mjs` reads the command and flags. `config.mjs` walks up from the working folder to the
   first `.state/config.json`. That folder is the root, and every path sm prints is relative to it.
2. **Files.** With no files named, sm reads every file in `include`. For queries, it only reads files whose text contains
   `@machine`, plus files a sidecar binds. With `--staged` or `--changed-since <ref>`, it asks git.
3. **Sidecars.** Each `.state/machines/<id>.json` is read as JSON, then parsed again with oxc as an expression, so
   every finding inside it has a line and column. Sidecars are grouped by the code file they bind.
4. **Cache.** A file's result is reused when its text, the text of its sidecars, the mode and sm's version are all
   unchanged. The cache only saves time: `--no-cache` gives byte-identical output, and a test checks that.
5. **One file** (`analyze.mjs`):
   - parse with oxc. If the file doesn't parse, there is one `sm/parse` finding and nothing else is checked, but its
     sidecars' tables still answer queries;
   - find the tables, check their format, bind each to its owner, and build its canonical form;
   - run the graph checks on each valid table;
   - run the code checks (`check` only; queries skip them).
6. **Proving.** Machines in the checked files that start async work or make promises, and the systems they belong to,
   go to everystate. Verdicts are cached by a hash of the model, so an unchanged model answers at once.
7. **Baseline.** Findings whose key is in `.state/baseline.json` are dropped and counted as `suppressed`.
8. **Output.** Findings are sorted by file, line, column, rule and key. The log records new findings as `drift` and fixed
   ones as `aligned`. The answer is printed as JSON with every object's keys sorted. The exit code is 1 when an
   error-level finding remains.

## The data

### A canonical table

Every table, from code or from a sidecar, is normalised to one shape before anything else uses it: defaults filled
in, lists sorted, states as an array sorted by name. Its SHA-1 is the table's identity. That is how the log notices
when a table changed, and how `diff` compares two versions.

```
{ id, form, owner, field | flags, token, send, initial, cancel[],
  states: [{ name, final, flight, ignores[], on: [{ event, to }], is }],
  flights: [{ name, ifLeft, timeout, checksPhase }],
  promises: [...] }
```

### A finding

```
{ rule, level, file, line, column, endLine, endColumn, machine, key, message, fix }
```

`level` is `error` (blocks) or `advice`. `fix` is one instruction. `key` is
`rule|file|scope|detail|n`, for example `sm/timer-handle|src/CopyButton.tsx|CopyButton.copy|setTimeout|1`. The scope
is the method or machine, the detail is what was written or sent, and `n` counts findings with the same first four parts
in source order. There is no line number in the key.

## How each check reads the code

Every check walks the oxc AST. None of them runs code. Each one is described below in plain words, with its section
in `spec.md` for the exact shapes.

### Finding and binding a table (§1, §2, §13, §14, §18)

- **In code:** a block comment containing `@machine` directly before `export const NAME = { … }`. The literal is read
  key by key. A function, a spread, a variable or a template literal inside it is a format error. sm never evaluates it.
- **The owner** is where the state lives. It can be a class (`owner: 'FixPanel'`), the module's top-level `let`s
  (`owner: 'module'`), or a function's local state (`binding.function`). A React component is a function owner whose
  `useState` and `useRef` declarations are its fields.
- **Binding** checks that the owner and its fields exist in the file. A table whose binding fails still answers queries,
  but its code checks are switched off.

### The table as a graph (§4)

A breadth-first search from `initial`. States and events are visited in sorted order, so ties always break the same
way. The five checks are: unreachable, dead end, no way home, cancel gap, and flight with no landing. `paths` is the same
search, returning the shortest route. `on` is one lookup.

### One writer (in-file tables, §3.1, §3.8)

The field may be assigned only inside `send`, and `send` must have the canonical shape: look up `table.states[current].on[event]`
and assign it once. So every change of state goes through the table at runtime too. Every `send('x')` call must pass a
literal, and the literal must be an event the table knows.

### Late answers: the flight check (§3.3)

This is the rule behind "an answer that lands after the user moved on".

- A **write** is an assignment to an owner field, a `send` call, or a call of a method whose own body does one of
  those.
- An **await point** is an `await`, a `for await`, or the start of a `.then`/`.catch`/`.finally` callback.
- A **token** is a field that says which run is current. The code captures it in a `const` before the await
  (`const run = ++this.#run`) and tests it after (`if (run !== this.#run) return`).
- A write after an await point is a finding unless such a test guards it. The test must be inline. A helper call like
  `if (!this.#live(run))` doesn't count, which keeps the rule exact.

Comparing the phase (`if (this.#phase === 'writing')`) doesn't count as a guard: the state can be left and entered again
while the answer is in the air, and only the token can tell the difference.

### Writes checked where they stand (sidecar tables, §13.4)

For code that wasn't written around a `send`, sm walks each function top to bottom and tracks what it knows about
the state, a set of possible states called **K**:

- K starts unknown at the top of every function (a callback runs later, and the caller's checks aren't its own).
- `if (state !== 'idle') return;` makes K `{idle}` for the rest of the block. `if (state === 'idle') { … }` makes K
  `{idle}` inside the block only. `switch` cases work the same way.
- A write sets K to what was written. An `await`, or a call of a method that writes the state, makes K unknown again.
- At each write: a target that isn't a state is an error. A known source with no event leading to the target is an
  error. An unknown source is advice ("add a guard so this move can be checked").

For the copy button, `setState('copied')` comes right after an `await`, so its source is unknown. That is advice,
and it is why the draft lets these moves come from every state.

### React state (§18)

`const [state, setState] = useState('idle')` makes `state` a field and `setState(v)` a write of `v`. `setState(prev =>
v)` writes what the arrow returns. `const r = useRef(x)` makes a field read and written as `r.current`.

**Stale reads:** after an `await`, or inside a timer or promise callback, `state` is still the value from the render
that started the work. A decision on it there (an `if`, a comparison) is `sm/stale-read`. Frame callbacks don't count,
and neither does a read right after the function's own `setState` of the same variable (that is often on purpose).

### State with no table (§3.10, §18.3)

For each owner, on the fields no table binds, sm counts writes, comparisons and tests:

- **phase:** a field written with two or more string values and compared against at least one of them;
- **flags:** two or more booleans each set both ways and read in tests. In React, they count as one machine only when
  one function writes them or one condition reads them together;
- **latch:** a single boolean set `true` before an await and `false` after it, with no token;
- **numbered phase** and **flags kept in an object** are the same ideas for numbers and object properties.

`sm draft` turns each one into a sidecar. The states are every value written or compared. Each write whose source is
known becomes an edge. A write whose source is unknown becomes an edge from every other state, and it is listed in
`open`. Events are named after the function that writes. When one function writes two different states, the state is
added to the name (`copyCopied`, `copyFailed`), and a timer's write gets `Timeout` (`copyTimeout`).

### Timers and listeners (§3.4 to §3.6)

- A `setTimeout`, `setInterval` or `requestAnimationFrame` whose return value is thrown away, inside an owner with a
  table, is `sm/timer-handle`. (`new Promise(r => setTimeout(r, ms))` is the sleep idiom and isn't matched.)
- A `window` or `document` listener with no matching `removeEventListener`, no `once` and no `signal` is
  `sm/listener-pair`.
- An owner that listens for `pointermove` and `pointerup` but never `pointercancel` is `sm/pointer-pair`.

### Proving (§15, §16)

`tla.mjs` and `model.mjs` write one TLA+ module per machine that has async work or promises, and one per system.

- **Variables:** `st` (each machine's state), `run` (each token, as a counter), `air` (answers still in flight, each
  with the run that started it), `last` (the step just taken).
- **Steps:** the person sends any event the current state handles. Entering a state with async work starts it, and
  puts its answer in the air. An answer lands at any later moment: when its run is still current and the state handles
  its event, the table moves; otherwise it is dropped. With a `timeout`, an answer may never come and the timeout fires
  instead. Answers and timeouts are fair (they eventually happen). The person is not (they might never click).
- **What is read from code:** which events are answers (sent after an await, one call deep), and which events change
  the token.
- **Checks:** built in, a late answer never moves a state it doesn't belong to. Then each promise: `answered`,
  `oneAtATime`, `settles`, a system's `never`, or any TLA+ expression.
- **Systems** add links between machines. `then` means one event also sends another. `only` and `unless` mean an event
  can happen only in, or never in, certain states of other machines.

A broken check comes back as a story in the tables' words ("open; write starts; close; the write lands in closed") and as
a script of calls that reproduces it.

### Recorded runs (§17, §19)

`trace.mjs` rewrites a machine's single assignment in `send` so that it also records the step. It adds the recorder on
line 1, so no line numbers move. A test suite run this way writes `runs.jsonl`. `conform` asks everystate whether each run
is a behaviour of the model. `coverage` counts which table edges the runs took, and which tests took them. `affected`
maps a change since a git ref to the tests whose runs touched the changed files or machines.

### The way into every state (§20)

`sm reach` takes each state's shortest path and finds, for every step, the write in the code that makes it:

- the handler that writes it, and the JSX elements that set the handler off (`onClick={copy}`), with their file, line
  and column. That is where plumber's stamp points, so plumber can find the element on the page;
- the `await` before the write, and whether the write is in its `catch` (a failure) or after it (an answer);
- a timer's delay, or an effect.

plumber uses this to put a live component into each state, and to tell a failure state from a success state when it
judges them.

## Speed and determinism

- **Budgets** (§7): under 100 ms per file, including Node's start-up, and under 2 s for a whole repo.
- **Same input, same bytes.** Every object's keys are sorted. Lists are sorted as each command states. There are no
  timestamps, absolute paths or durations in any answer. git is called with `LC_ALL=C`. The log's timestamp never reaches
  stdout.
- **Exit codes.** 0 means answered. 1 means error-level findings. 2 is a usage error (unknown machine, bad flag, no
  config). 3 means sm itself failed.
- **The edit hook.** `sm check --hook` reads Claude Code's hook JSON from stdin, checks the one edited file, and prints
  findings to stderr with exit 2, so the agent sees them right after its edit. With no findings, it reports what the edit
  changed in behaviour ("this edit now lets `retry` take `sending` to `idle`").

## How to add a rule

1. Write the case it must catch, from real code, as a fixture under `test/fixtures/<rule>/` (a `before` that fails and
   an `after` that passes).
2. Write the rule in the module for its layer (`lint.mjs` for in-file tables, `writes.mjs` for sidecars, `implicit.mjs`
   for state with no table, `react.mjs` for React reads). It walks the AST and returns findings through `finding()`,
   with a stable `scope` and `detail`.
3. Make it `error` only if it has no known false alarm. Otherwise make it advice, and say why in the spec.
4. Add the rule, its message, its fix and its limits to `spec.md`. Run it on a real repo and write down in the build
   notes what it found.
5. Bump the version: the cache key holds it, and a new rule changes results.
