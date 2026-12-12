# State oracle: implementation spec

Status: buildable spec, written from the signed-off draft (`docs/briefs/state-oracle.md`). The draft's architecture is
fixed; this document makes it exact. Research: `docs/research/state-machine-tooling.md`. The audit it answers:
`docs/state-machines/{overlay,engine}.md` (48 implicit machines; rows are cited as "overlay #N" and "engine #N").
Hand conversions that shaped the binding: commits `190efd1` (fix panel), `78bee38` (words editor), `2d49db8`
(clean-up `#run` tokens), `630d16f` (reader `#live(run)`), `87fb314` (pointercancel) on branch `explicit-machines`.

Owner decisions this spec does not reopen: no runtime library; static enforcement (lint + graph checks + CLI); the
consumer is a coding agent; JSON output, byte-identical across runs, no LLM inside; machines are plain-data
`/** @machine */` literals read by parsing alone; code changes state only through `#send(event)`; async work uses a
flight token; under 100 ms per file and 2 s per repo; blocking rules have no known false positives; typed phase
unions and strictness levels are a later, separate extension (section 12).

## Words used in this document

- **machine**: the declared table: states, events, transitions.
- **owner**: the class (or the module) whose field holds the machine's state.
- **phase**: the one field that holds the current state. `field` in the table.
- **event**: a name the code sends (`this.#send('close')`). The table says what each state does with it.
- **transition**: state + event → target state.
- **cancel event**: an event every state must decide about (`cancel` in the table). Esc, close, unmount.
- **flight**: async work that belongs to a state (a write to the server, a read).
- **token**: the field that says which flight is current. A result compares its own token to it before it writes.
- **guard**: the `if` that does that comparison.
- **finding**: one error or one piece of advice the tool reports: rule, file, line, column, message, fix.
- **key**: a finding's stable address that survives line shifts (section 6.2).
- **baseline**: the list of finding keys the repo already carries; CI refuses new ones.
- **sm**: the command-line tool this spec describes.

## 0. Repo layout and names

- Tool source: `tools/sm/` (plain ESM `.mjs` with `// @ts-check`, no build step, Node ≥ 22). Entry: `tools/sm/bin.mjs`.
  `package.json` gets `"sm": "node tools/sm/bin.mjs"`, so `npm run sm -- <command>` works; `sm` below means that.
- Type for TS owners: `tools/sm/types.d.ts` exports `Machine` (section 2.4).
- Project state: `.state/config.json` (committed), `.state/baseline.json` (committed), `.state/log.jsonl` and
  `.state/cache/` (git-ignored). The directory that holds `.state/config.json` is the **repo root**. Every path the
  tool prints is relative to it, with forward slashes.
- Tests: `e2e/sm-*.test.mjs`, run by the existing `scripts/test.mjs` (`node --test`). Fixtures: `e2e/fixtures/sm/`.

`.state/config.json`:

```json
{
  "schema": 1,
  "include": ["overlay/src/**/*.js", "src/**/*.ts"],
  "exclude": ["**/*.test.*", "**/fixtures/**", "src/**/*.d.ts"]
}
```

`include`/`exclude` are picomatch globs (both already dependencies). A file outside `include` is never read for
machines or findings. An optional `calls` key says what the project's own calls do (section 21.2); to answer what an
imported function does, a file outside `include` but inside the repo root may be read.

## 1. The declared format

### 1.1 Where it lives and how it is found

A machine is a named `export const` whose initializer is an object literal, in the **same file as its owner**. The
block comment immediately before the `export` (only whitespace between them) contains the word `@machine`. Example,
the fix panel as it will be declared (its `MOVES` table from `190efd1` is replaced by this):

```js
/** @machine */
export const FIX_PANEL = {
  id: 'fix-panel',
  owner: 'FixPanel',
  field: '#phase',
  token: '#flight',
  initial: 'closed',
  cancel: ['escape', 'close', 'unmount'],
  states: {
    closed:  { on: { open: 'resting', openWriting: 'writing', openUndoing: 'undoing' }, ignores: ['escape', 'close', 'unmount'] },
    resting: { on: { hold: 'holding', undo: 'undoing', close: 'closed', escape: 'closed', unmount: 'closed' } },
    holding: { on: { take: 'writing', keep: 'keeping', release: 'resting', hold: 'holding', undo: 'undoing', escape: 'resting', close: 'closed', unmount: 'closed' } },
    keeping: { on: { keepIt: 'writing', closeKeep: 'holding', release: 'resting', undo: 'undoing', escape: 'holding', close: 'closed', unmount: 'closed' } },
    writing: { flight: 'write', on: { landedNext: 'holding', landedNone: 'resting', close: 'closed', unmount: 'closed' }, ignores: ['escape'] },
    undoing: { flight: 'undo', on: { landed: 'resting', close: 'closed', unmount: 'closed' }, ignores: ['escape'] },
  },
  flights: {
    write: { ifLeft: 'handOff' },
    undo: { ifLeft: 'drop' },
  },
};
```

In TypeScript the same literal may carry a type annotation or `as const`/`satisfies` (section 2.4). Nothing else may
wrap it.

### 1.2 Grammar

Values are literals only: string literals, array literals of string literals, object literals with plain
identifier or string keys, and the booleans `true`/`false` for `final`. No identifiers, spreads, computed keys,
template literals, numbers, functions, `null`, or calls. The tool never evaluates the file.

Top level (`Machine`):

| key | required | type | meaning |
|---|---|---|---|
| `id` | yes | string, `^[a-z][a-z0-9-]*$`, unique in the repo | the name the CLI uses |
| `owner` | yes | string | the class name in this file, or `'module'` for module-level state |
| `field` | yes | string | the phase field: `'#name'` (JS private), `'name'` (public or TS `private`), or a module-level `let` name when `owner` is `'module'` |
| `initial` | yes | string | a state name |
| `states` | yes | object, ≥ 1 key | state name → `State` |
| `token` | when the owner has any `await` or `.then` | string, same shape as `field` | the flight token field. Default `'#flight'` (`'flight'` for module owners) |
| `send` | no | string, same shape as `field` | the send method name. Default `'#send'` (`'send'` for module owners) |
| `cancel` | no | array of event names | events every non-final state must handle or ignore. Default `[]` |
| `flights` | when any state has `flight` | object | flight name → `Flight` |

`State`:

| key | required | type | meaning |
|---|---|---|---|
| `on` | no | object: event name → state name | transitions. Self-targets are allowed |
| `ignores` | no | array of event names | events this state deliberately does nothing with |
| `flight` | no | string | the name of the async work that belongs to this state |
| `final` | no | `true` | a terminal state. Must have no `on` and no `flight`. Exempt from `cancel` |

`Flight`:

| key | required | type | meaning |
|---|---|---|---|
| `ifLeft` | yes | `'drop'` or `'handOff'` | what the code does with a result that lands after its state was left: discard it, or hand it to something outside the owner (a host callback, History) |

Naming: state names, event names and flight names match `^[a-z][a-zA-Z0-9]*$` (lower camel case). A sidecar (13)
may also name its states as the code spells them, and a sidecar bound to a field the code sets with whole numbers names
them `"0"`, `"1"`, `"2"` (2026-12-11): a write of `2` is the state `"2"`, `step + 1` and `s => s - 1` are read from
each state the field can be in, and `step >= 2` is a test that holds in the states it names. An unknown key
anywhere is an error. A key written twice in one object literal is an error (JavaScript allows it; the tool does not).

### 1.3 Semantics

- **Transition**: `states[s].on[e] = t` means: in state `s`, event `e` moves the phase to `t`. The code never computes
  a target by hand; `#send` looks it up (section 2.2).
- **`ignores`**: `e` in `states[s].ignores` means `#send(e)` in `s` returns `false` and changes nothing, on purpose.
  `sm on` answers `ignored`. An event in neither `on` nor `ignores` of `s` is **unhandled**: `#send` also returns
  `false`, but the oracle reports it as a gap when `e` is a cancel event.
- **`cancel`**: every non-final state must have each cancel event in `on` or in `ignores`. This is how "missing Esc,
  close, unmount" (audit class C) becomes a compile-time-style error.
- **`flight`**: the state owns async work named `flight`. Leaving the state (by any transition) orphans that work.
  `flights[name].ifLeft` records the decision for the orphaned result. The lint rule `sm/flight-check` enforces the
  code shape that makes the decision real (section 3.3); the oracle only records which decision was made.
- **`final`**: nothing happens after it. A sticky failure (audit class F) is only legal when it is declared final, which
  makes the decision visible (overlay #17's `fallback` is a real final; overlay #16's `batched = false` latch is not).
- Two machines may not name the same owner. A file may hold several machines with different owners.

### 1.4 Decision: events are domain words, never DOM key names

The draft mixed `Escape` with `take`. The table uses **domain events only** (`escape`, `close`, `unmount`, `take`).
The key-to-event mapping lives in code, in one place per owner (`key(k) { if (k === 'Escape') return this.#send('escape'); … }`).
The name pattern (`^[a-z]…`) makes `Escape` a format error (`sm/machine-name-shape`), so the decision is enforced,
not advised.

Why:
1. One event has many sources. Esc, the close button, `host.close()` and a parent's `destroy()` all mean `close` or
   `escape`. The table should say what the owner does with the intent, not which key arrived.
2. Node owners (engine `Session`, the Vite host) have no keys. One naming rule for both sides keeps `sm` output
   uniform.
3. `sm on fix-panel holding escape` reads as a sentence in the domain's words, which is what an agent writes a test
   from.
4. The key router (overlay #5) is itself a machine the owner may declare later; its events are then `escape` too, and
   the two tables compose.

Convention, not enforced: `escape` for the Esc key's intent (back out one level), `close` for "the surface goes away",
`unmount` for the owner's `destroy()`/`disconnectedCallback`, `cancel` for `pointercancel`/abort.

### 1.5 Format errors

All are blocking. `file`, `line`, `column` point at the offending key or value. Messages are exact; `<x>` is filled in.

| rule | when | message | fix |
|---|---|---|---|
| `sm/machine-not-literal` | a value is not a string/array/object literal (or `true` for `final`) | `A machine holds only string, array and object literals; <kind> is not allowed.` | `Replace <kind> with a literal; put computed values in code, not in the table.` |
| `sm/machine-not-exported` | the tagged literal is not `export const NAME = {…}` | `A @machine must be \`export const NAME = { … }\`.` | `Export it as a const; the oracle reads the file, it never runs it.` |
| `sm/machine-key-missing` | a required key is absent | `Machine <id or NAME> is missing \`<key>\`.` | `Add \`<key>\`: <one-line meaning from 1.2>.` |
| `sm/machine-key-unknown` | an unknown key at any level | `\`<key>\` is not a machine key (allowed here: <list>).` | `Remove it, or rename it to one of: <list>.` |
| `sm/machine-key-duplicate` | the same key twice in one object literal | `\`<key>\` appears twice.` | `Keep one.` |
| `sm/machine-id-shape` | `id` fails the pattern | `Machine ids are lower-case, digits and dashes: \`<id>\`.` | `Rename it to <kebab-cased suggestion>.` |
| `sm/machine-id-duplicate` | two files declare the same `id` (whole-repo runs only) | `Machine id \`<id>\` is also declared in <other file>.` | `Give one of them a new id.` |
| `sm/machine-name-shape` | a state, event or flight name fails the pattern | `\`<name>\` is not a lower-camel domain name. Key names (\`Escape\`) are mapped in code: \`if (k === 'Escape') this.#send('escape')\`.` | `Rename \`<name>\` to \`<suggestion>\`.` |
| `sm/machine-initial-unknown` | `initial` names no state | `\`initial\` is \`<name>\`, which is not a state (states: <list>).` | `Set \`initial\` to one of <list>, or add the state.` |
| `sm/machine-target-unknown` | an `on` value names no state | `\`<state>.on.<event>\` points to \`<target>\`, which is not a state.` | `Add state \`<target>\`, or point the event at one of <list>.` |
| `sm/machine-event-both` | an event is in both `on` and `ignores` of one state | `\`<state>\` both handles and ignores \`<event>\`.` | `Keep it in one of the two.` |
| `sm/machine-ignores-duplicate` | an event listed twice in `ignores` or `cancel` | `\`<event>\` is listed twice.` | `Keep one.` |
| `sm/machine-flight-unknown` | `state.flight` names no entry in `flights` | `\`<state>\` has flight \`<name>\`, but \`flights.<name>\` is not declared.` | `Add \`flights: { <name>: { ifLeft: 'drop' } }\` (or \`'handOff'\`).` |
| `sm/machine-flight-undecided` | a flight has no `ifLeft`, or an unknown value | `Flight \`<name>\` does not say what happens to a result that lands after its state was left.` | `Set \`ifLeft\` to \`'drop'\` (discard it) or \`'handOff'\` (give it to the host).` |
| `sm/machine-flight-unused` | a `flights` entry no state names | `Flight \`<name>\` belongs to no state.` | `Add \`flight: '<name>'\` to the state that runs it, or remove the entry.` |
| `sm/machine-final-shape` | a final state has `on` with keys, or a `flight` | `A final state has no transitions and no flight; \`<state>\` has <which>.` | `Remove \`final\`, or remove \`<which>\`.` |
| `sm/machine-owner-missing` | no class named `owner` in this file (or `owner: 'module'` in a file with no top-level `let`) | `Owner \`<owner>\` is not declared in this file.` | `Put the machine in the owner's file, or fix \`owner\`.` |
| `sm/machine-owner-duplicate` | two machines in one file name the same owner | `\`<owner>\` already has machine \`<id>\`.` | `One machine per owner. Merge them, or split the owner.` |
| `sm/machine-field-missing` | the owner declares no field named `field` (or `token`) | `\`<owner>\` has no field \`<field>\`.` | `Declare \`<field> = <NAME>.initial;\` on the owner.` (token: `Declare \`<token> = null;\`.`) |
| `sm/machine-token-missing` | the owner has `await` or `.then` and no `token` field exists | `\`<owner>\` has async work but no flight token.` | `Declare \`#flight = null;\` and, if you name it differently, \`token: '<name>'\` in the machine.` |

### 1.6 Canonical JSON of a machine

For hashing, `diff` and `show`, a machine is normalized to: keys in this order `id, owner, field, token, send,
initial, cancel, states, flights`; defaults filled in; `cancel` sorted; `states` as an array sorted by name, each
`{ name, final, flight, ignores (sorted), on (array of { event, to } sorted by event) }`; `flights` as an array sorted
by name. The hash is SHA-1 of that JSON.

## 2. Binding: how code uses its machine

### 2.1 Owner lookup

- `owner: 'FixPanel'`: a `ClassDeclaration` named `FixPanel`, or `const FixPanel = class …`, at the file's top level.
  Custom elements (`class PlumbOverlay extends HTMLElement`), `EventEmitter` subclasses (engine `Session`) and plain
  classes all bind the same way. Static members are never part of the owner.
- `owner: 'module'`: the file's top-level scope. Fields are top-level `let` (or `var`) declarations; "methods" are
  every function at any depth in the file (`this` is not involved). A `const` cannot be a field (it cannot change).
- `field`, `token`, `send` are looked up on the owner: `'#x'` matches a `PropertyDefinition`/`MethodDefinition` with
  `PrivateIdentifier` `x`; `'x'` matches an `Identifier` key (JS public field or TS `private x`); for module owners,
  a top-level `let x` or `function x`.

### 2.2 Canonical `#send` (JS)

```js
#phase = FIX_PANEL.initial;
#flight = null;
#send(event) {
  const next = FIX_PANEL.states[this.#phase]?.on?.[event];
  if (next) this.#phase = next;
  return !!next;
}
```

Rules the lint enforces (section 3): the field initializer is `<NAME>.initial` (or the same string literal); `#send`
is the only method that assigns the field; its one assignment is `this.#phase = next` where `next` is bound exactly as
shown (optional chaining may be present or absent at each `?.`). Anything else in the body is free (a
`console.warn` on a refused event, as `190efd1` does, is fine).

A refused event (`#send` returns `false`) is not an error at runtime and the caller decides what to do with `false`.
That is the one place where "ignored" and "unhandled" meet: the table decides which it is, `sm on` reports it.

### 2.3 Canonical flight (JS)

```js
async #write(said, key) {
  if (!this.#send('take')) return;
  const flight = (this.#flight = {});                 // this run's token
  let left;
  try { left = await this.#host.applyAll(…); } catch (error) { left = { count: 1, why: error?.message }; }
  if (this.#flight !== flight) {                      // left or replaced while it ran
    this.#host.handOff?.(left);                       // ifLeft: 'handOff' (for 'drop': just return)
    return;
  }
  this.#flight = null;
  this.#send(left.count ? 'landedNone' : 'landedNext');
}
```

The counter form from `2d49db8` is equally canonical: `#run = 0;` as the token, `const run = ++this.#run;` to capture,
`if (run !== this.#run) return;` to guard. Choose per owner; the machine's `token` names the field.

What makes it exact: the token is captured in a `const` before the `await`; after the `await`, the first thing that
touches the owner is the guard; the "left" branch writes nothing on the owner (it may call out); everything after the
guard is the owner's again. Section 3.3 gives the AST shapes.

### 2.4 TypeScript variant

```ts
import type { Machine } from '../../tools/sm/types.js';

/** @machine */
export const SESSION: Machine = {
  id: 'session-worker', owner: 'Session', field: 'worker', token: 'flight', initial: 'created',
  cancel: ['close'],
  states: {
    created:    { on: { start: 'starting', close: 'closed' } },
    starting:   { flight: 'spawn', on: { ready: 'ready', failed: 'invalid', close: 'closed' } },
    ready:      { on: { died: 'dead', restart: 'restarting', close: 'closed' } },
    restarting: { flight: 'spawn', on: { ready: 'ready', failed: 'invalid', close: 'closed' } },
    dead:       { on: { restart: 'restarting', close: 'closed' } },
    invalid:    { on: { changed: 'restarting', close: 'closed' } },
    closed:     { final: true },
  },
  flights: { spawn: { ifLeft: 'drop' } },
};

export class Session extends EventEmitter {
  private worker: string = SESSION.initial;   // the phase (the handle moves to its own field)
  private flight: object | null = null;
  private send(event: string): boolean {
    const next = SESSION.states[this.worker]?.on?.[event];
    if (next) this.worker = next;
    return !!next;
  }
}
```

`tools/sm/types.d.ts`:

```ts
export interface MachineState { on?: Record<string, string>; ignores?: string[]; flight?: string; final?: true }
export interface Machine {
  id: string; owner: string; field: string; token?: string; send?: string; initial: string;
  cancel?: string[]; states: Record<string, MachineState>; flights?: Record<string, { ifLeft: 'drop' | 'handOff' }>;
}
```

The annotation form (`: Machine`) is the canonical TS form because its index signatures let the canonical `send` body
type-check under `noUncheckedIndexedAccess`. `as const` and `satisfies Machine` are accepted by the parser for owners
who want literal types now, but then `send` needs a cast, which is their business. The parser strips
`TSTypeAnnotation`, `TSAsExpression` (`as const` only) and `TSSatisfiesExpression` and reads the literal beneath.
Type-only imports are ignored (the "no imports" rule is about values in the table).

### 2.5 Module-level owners

`overlay/src/api.js` (overlay #16) holds its state in `let batched, queued, flushing`. Its machine:

```js
/** @machine */
export const BATCHER = {
  id: 'api-batcher', owner: 'module', field: 'mode', token: 'run', send: 'send', initial: 'batched',
  states: {
    batched: { on: { refused: 'direct' } },
    direct:  { on: { serverRestarted: 'batched' } },   // the latch gets a way home (overlay #16)
  },
};
let mode = BATCHER.initial;
let run = 0;
function send(event) {
  const next = BATCHER.states[mode]?.on?.[event];
  if (next) mode = next;
  return !!next;
}
```

Lint rules treat assignments to a top-level `let` named in the machine like `this.<field>` writes, except where a
parameter or inner declaration shadows the name.

### 2.6 Node owners

An `EventEmitter` subclass or a class that holds a child process binds like any class. The emitter's or process's
events are mapped to machine events in the one place they are subscribed:

```ts
worker.on('exit', (code) => { if (this.worker === 'ready' && code !== 0) this.send('died'); });
child.on('close', () => this.send('exited'));
```

Those callbacks are not `.then` chains, so `sm/flight-check` does not apply to them; the `send` inside them is a
synchronous reaction, and the table decides whether `died` is handled in the current state. For the engine's worker
(engine #2, "dead worker, no replacement") the table above makes `dead` a state with a way out, which is the bug.

## 3. Lint rules

Each rule applies to files in `include`. "Owner with a machine" means a class or module that a valid machine in the
same file names. A file whose machine has format errors still gets lint rules that need no machine (3.4, 3.5, 3.6).
All rules walk the oxc AST (ESTree shape; TS nodes are unwrapped). Positions are 1-based line and column.

Finding shape (section 5.2): `{ rule, level, file, line, column, endLine, endColumn, machine, key, message, fix }`.

### 3.1 `sm/single-writer` (error)

**Applies to**: owners with a machine.

**Matches**: an `AssignmentExpression` (any operator) or `UpdateExpression` whose target is
`MemberExpression { object: ThisExpression, property: PrivateIdentifier|Identifier = field }` (module: an `Identifier`
bound to the top-level `let` named `field`), anywhere in the owner except inside the method named `send`. Also:
the field's declaration initializer is neither `<NAME>.initial` nor a string literal equal to `initial`.

**Not matched**: writes to other fields; writes through aliases (`const self = this; self.#phase = …` is a syntax
error for private names anyway; for public fields it is not matched and not supported); writes inside nested
`function` expressions (where `this` is rebound) are matched only for module owners.

**Message**: `` `<field>` is written outside `<send>`. `` **Fix**: `` Call `this.<send>('<event>')` instead; add `<event>` to the states that accept it if it is missing. `` (for the initializer: `` Initialize it as `<field> = <NAME>.initial;`. ``)

**Fail** (overlay #2, risk 3: `stop()` sets `idle`, then a read lands and sets `ready`):

```js
stop() { this.#settle(); this.#state = 'idle'; this.#host.render(); }
async #read() { this.#state = 'reading'; … }
```

**Pass**:

```js
stop() { this.#settle(); this.#send('stop'); this.#host.render(); }
async #read() { if (!this.#send('read')) return; … }
```

### 3.2 `sm/known-event` and `sm/send-literal` (error)

**Applies to**: owners with a machine.

**`sm/send-literal` matches**: a `CallExpression` whose callee is `this.<send>` (module: `<send>`) whose first
argument is not a string literal, and not a `ConditionalExpression` whose both arms are string literals (nesting of
conditionals allowed).

**Message**: `` `<send>` takes a string literal (or a conditional of literals), so the oracle can read it. ``
**Fix**: `` Replace the argument with the literal event names, one per branch. ``

**`sm/known-event` matches**: such a call whose literal (each literal, for conditionals) is in no state's `on`.
Events only in `ignores` count as unknown (an event nobody handles is a typo or a missing transition).

**Message**: `` `<send>('<event>')`: no state handles `<event>` (events: <sorted list>). ``
**Fix**: `` Add `<event>` to the `on` of the states that accept it, or use one of <three nearest by edit distance>. ``

**Fail** (overlay #7: `refused` is announced but never stored, a name the lifecycle table does not know; in the
declared world this is a send of a nameless event):

```js
if (!health.ready) { this.#send('refuse'); return; }   // table has no 'refuse'
```

**Pass**: `this.#send('refused')` after `refused` is added to `off.on` and `leaving.on`.

### 3.3 `sm/flight-check` (error)

**Applies to**: owners with a machine. Within them, to every function that is lexically inside the owner and binds
`this` lexically: async methods, async arrow functions, and the callback arguments of `.then(…)`, `.catch(…)`,
`.finally(…)` when the callback is an arrow or an async arrow (module owners: every function). A `function`
expression inside a class is skipped (`this` is something else). A `.then(this.#landed)` with an identifier callback is
skipped (nothing to look inside; the referenced method is checked on its own only if it is async).

**Definitions**:

- A **write** is: an `AssignmentExpression`/`UpdateExpression` whose target is a depth-one owner field
  (`this.<any field>`, private or public, including `field` and `token`; module: any top-level `let`); a
  `CallExpression` of `this.<send>` (module: `<send>`); or a `CallExpression` of `this.<m>` where `<m>` is a
  **writing method** of the owner: a method whose own body (not its nested functions) contains such an assignment,
  update or `send` call. The set of writing methods is computed once per owner, without recursion through calls
  (a method that only calls another writing method is not one; that keeps the set exact and cheap). `this.#el.hidden = x`
  (depth two), `this.#map.set(…)` (a call on a field), and writes to locals are not writes.
- An **await point** is: an `AwaitExpression`; the head of a `for await`; or the start of a then/catch/finally
  callback body (the callback runs after the promise settles, which is an await in all but spelling, and overlay #4's
  bug lives in a `.catch`).
- A write W is **after** an await point A when A ends before W starts in the same function body, or A is inside W's
  right-hand side (`this.#page = await read()` completes after the await).
- A **token capture** is `const <id> = <init>` where `<init>` is `this.<token>`, `++this.<token>`, or
  `this.<token> = {}` (with or without parentheses). It may sit in the function itself or in any enclosing function of
  the owner (a method captures `run`, its `.then` callback uses it). `this.<token>++` as an initializer is not a
  capture (it yields the old value; that is a bug the rule should not bless).
- A **token test** is `<id> !== this.<token>` / `this.<token> !== <id>` (negative) or the same with `===`
  (positive), where `<id>` is a captured token in scope. `!(positive)` is negative.
- A **guard** is either
  - **G1, early return**: `if (<test>) <stop>` where `<test>` is a negative token test, or a `||` chain with a negative
    token test as a direct operand, and `<stop>` is `return …;`, `throw …;`, or a block whose last statement is one of
    those. Every statement after G1 in the same block (and everything nested in them) is guarded, until the next await
    point. Nothing inside `<stop>` is guarded (so a write in the left branch is reported, which is what `ifLeft`
    demands).
  - **G2, wrapping**: `if (<test>) <then>` where `<test>` is a positive token test, or an `&&` chain with one as a
    direct operand. Everything inside `<then>` is guarded. The `else` is not.
- A write W is **guarded** when some guard G, with G after W's nearest preceding await point, guards W.

**Matches**: a write that is after an await point and not guarded.

**Not matched**: writes before the first await point; `if (!this.#live(run)) return` or any other helper call (the test
must be inline, so the rule stays exact; `630d16f`'s `#live(run)` becomes `if (!this.#running || run !== this.#run)
return`); phase comparisons (`if (this.#phase === 'writing')`, the `mine` pattern in `190efd1`) are not guards, because
a state can be left and re-entered while the flight is out, and only the token knows; writes in synchronous event
callbacks (`on('exit', …)`, `addEventListener`), which are not after an await.

**Message**: `` `<target>` is written after an await with no check that this run is still current. ``
**Fix**: `` Before the await: `const flight = (this.<token> = {});` (or `const run = ++this.<token>;`). After it: `if (this.<token> !== flight) return;` then the write. ``

**Fail 1** (overlay #2, risk 3; `cleanup.js` `#read` before `2d49db8`):

```js
async #read() {
  this.#state = 'reading'; this.#err = null; this.#host.render();
  try {
    const said = await post('system', { census, scope: 'project', route: location.pathname });
    this.#p = said?.proposal ?? null;                                   // reported
    this.#state = this.#page.moves ? 'ready' : 'nothing';              // reported
  } catch (error) {
    this.#state = /no census/i.test(error?.message ?? '') ? 'no-census' : 'error';   // reported (catch is after the await)
  }
}
```

**Pass** (`2d49db8`'s shape, with `#send`):

```js
async #read() {
  if (!this.#send('read')) return;
  const run = ++this.#run;
  try {
    const said = await post('system', …);
    if (run !== this.#run) return;
    this.#p = said?.proposal ?? null;
    this.#send(this.#page.moves ? 'ready' : 'nothing');
  } catch (error) {
    if (run !== this.#run) return;
    this.#err = error?.message ?? null; this.#send('failed');
  }
}
```

**Fail 2** (overlay #4: a `.catch` guarded by `#running` only; an old request's failure parks the new run):

```js
const run = this.#run;
this.#host.readMarks(item.el, …)
  .then((state) => { if (this.#running) this.#landed(item, state); })      // reported: #landed is a writing method
  .catch((error) => { if (this.#running) this.#parked([item], error); })   // reported: #parked writes #pending
  .finally(() => { if (run === this.#run) this.#inflight--, this.#settle(); });   // guarded (G2)
```

`#parked` is synchronous, so its own body is clean; the call to it inside the `.catch` callback is the write, and
`this.#running` is not a token test. Message for this case:
`` `#parked` (which writes `#pending`) is called after an await with no check that this run is still current. ``

**Pass**: `.catch((error) => { if (!this.#running || run !== this.#run) return; this.#parked([item], error); })`,
and the same for `.then`.

**Fail 3** (engine #1, TS, module `src/session/engine.ts`): `this.tag = previous` in a `finally` after `await
… .apply(this, args)` with no token. **Pass**: capture `const flight = ++this.flight` before, `if (flight !== this.flight) return` in `finally` before the restore (the unguarded restore is the LIFO bug the audit names).

**Fail 4** (overlay #16, module owner): `if (!response.ok) { batched = false; … }` after `await fetch(…)` in
`flush()`. **Pass**: `const run = ++flushRun;` at the top of `flush`, `if (run !== flushRun) return;` after the fetch,
then `send('refused')`.

### 3.4 `sm/pointer-pair` (error)

**Applies to**: every class and every module in `include` (a drag needs no machine to need a cancel).

**Matches**: an owner in which there is a call `X.addEventListener('pointermove', …)` **and** a call
`Y.addEventListener('pointerup', …)` (any targets, any handlers; the bare global `addEventListener(…)` counts) and no
call `Z.addEventListener('pointercancel', …)`. Reported once per owner, at the `pointermove` call.

**Not matched**: owners with `pointermove` only (hover tracking, overlay #24's marks layer); `onpointermove` property
assignments; React props. A drag is an owner that tracks both move and up.

**Message**: `` This owner tracks pointermove and pointerup but never pointercancel; a cancelled pointer leaves the drag live. ``
**Fix**: `` Add `addEventListener('pointercancel', cancel)` where pointerup is added, with `cancel = () => end(false)`, and remove it where pointerup is removed. ``

**Fail** (overlay #6, `elementcard.js` `#press` before `87fb314`): `addEventListener('pointermove', move); addEventListener('pointerup', up);` with no cancel. Also overlay #22, `scrub.js` (module owner).
**Pass**: `87fb314`'s shape: `const cancel = () => end(false); … addEventListener('pointercancel', cancel);`.

### 3.5 `sm/listener-pair` (error)

**Applies to**: every class and module in `include`.

**Matches**: a call `T.addEventListener(<string literal ev>, <Identifier h>, …)` where `T` is `window`, `document`,
`globalThis`, or absent (bare call), the third argument (if any) is not an object literal with a `once: true` or a
`signal` property, and no call `T'.removeEventListener('<ev>', h, …)` with the same literal and the same identifier
exists anywhere in the same owner (any `T'` in the same set). Also: such a call whose handler is an inline function
or arrow (it has no name, so it can never be removed), under the same `once`/`signal` exemption.

**Not matched**: element targets (`this.#el.addEventListener`, the owner's own DOM goes with the owner); `once` and
`signal` listeners; handlers that are member expressions (`this.#unhint`): these are matched by text equality of the
member chain instead (`addEventListener('keydown', this.#unhint, true)` pairs with `removeEventListener('keydown', this.#unhint, true)`).
A call at a module's top level, outside any function (an app's entry file listening for `load`): it runs once, as the
module loads, and lives as long as the page; nothing is left to remove it (2026-12-03, algorecall's two entry files).

**Message**: `` `<ev>` is listened for on <target> and never removed in this owner. `` (inline: `` …with a handler that has no name, so it cannot be removed. ``)
**Fix**: `` Name the handler, add `removeEventListener('<ev>', <h>)` on the exit path (`close`/`destroy`/`disconnectedCallback`), or pass `{ signal }` from an AbortController the exit aborts. ``

**Fail** (overlay #11: `elementcard.js:256` `addEventListener('keydown', space, true); addEventListener('keyup', space, true);` with no destroy; overlay #12 risk 6: history's scroll/resize listeners).
**Pass** (overlay #1, risk 6): `#undo` adds `pagehide` with `leave` and removes it on every path.

### 3.6 `sm/timer-handle` (error)

**Applies to**: owners with a machine.

**Matches**: an `ExpressionStatement` whose expression is a `CallExpression` of `setTimeout`, `setInterval`,
`window.setTimeout`, `window.setInterval`, `globalThis.setTimeout`, `globalThis.setInterval`, or
`requestAnimationFrame` (bare or on `window`), i.e. the handle is dropped.

**Not matched**: the call as an initializer, assignment value, argument, return value, or arrow expression body
(`new Promise((r) => setTimeout(r, ms))` is the sleep idiom and is not an `ExpressionStatement`). Timers in owners
without a machine (elsewhere an untracked timer is a judgment call; inside a machine it can fire into a state that
left).

**Message**: `` The <timer> handle is dropped; it can fire after this owner moved on. ``
**Fix**: `` Store it: `this.<name>Timer = <timer>(…)`, and `clear<Timeout|Interval>(this.<name>Timer)` on the exit path and before starting it again. ``

**Fail** (overlay #1, risk 2: `celebrate()` clears `#foldTimer` but `fold` returns a timer never stored; overlay #12
risk 1: the inner `setTimeout(() => { this.#toast.hidden = true; }, 160)` in `#say`; overlay #20: the 0 ms timer in
`help.js:122`). **Pass**: `190efd1`: `this.#foldTimer = setTimeout(…)`.

### 3.7 `sm/mode-flags` (retired 2026-11-29)

Replaced by 3.10, which finds the same booleans with lower thresholds, finds string phases and in-flight flags too,
and blocks. The owner, 2026-11-29: "make sure such things never exist". Its fixture
(`test/fixtures/mode-flags/fixpanel-six-flags`) now proves 3.10.

### 3.8 `sm/send-shape`, `sm/send-missing` (error)

**Applies to**: owners with a machine.

**`sm/send-missing`**: the owner has no method/function named `send`. Message: `` `<owner>` has no `<send>`. ``
Fix: the canonical body from 2.2 (module: 2.5), as text.

**`sm/send-shape`** matches a `send` method where any of these fails: it has exactly one parameter; it contains
exactly one assignment to `field`, of the form `this.<field> = <id>`; `<id>` is declared in the same body as
`const <id> = <NAME>.states[this.<field>].on[<param>]` with optional `?.` at each of the three steps; that assignment
is the consequent of `if (<id>)`, or the first statement of a block that is (the statements after it say what leaving
a state means for the owner, such as ending the state's scope; they cannot assign `field`, which has one assignment). Message: `` `<send>` must look up the next state in the table and assign it once. ``
Fix: the canonical body.

### 3.9 `sm/parse` (error)

A file in `include` that oxc cannot parse. Message: oxc's first error message. Fix: `` Fix the syntax error; nothing in this file was checked. `` Line and column from oxc's span.

### 3.10 `sm/implicit-machine` (off by default since 25; a project sets it to `error` or `advice`)

**Applies to**: every top-level class in `include`, and the module (its top-level `let`/`var`s), on the fields no
machine of that owner binds (a machine binds its `field`, its `token` and its `flags`). A function expression inside a
class is skipped (`this` is something else); a module identifier shadowed in an inner scope is another variable (14.2).

**Writes** are `=` assignments to the field, and calls of a **setter** with one argument: a method (module: a top-level
function) whose first parameter is assigned to the field in its own body. `this.#set('off')` writes `'off'`.
**Comparisons** are `===`, `!==`, `==`, `!=` against a string literal, and the `case` labels of `switch (field)`.
**Tests** are the field read as the test of `if`, `?:`, `while`, `do`, an operand of `&&`/`||`, or under `!`.

**Matches**, one finding per shape per owner:

- **phase**: a field whose writes and initializer hold two or more string literals, with two or more literal writes,
  and at least one comparison against a value it holds; or a field with a string initializer, two or more writes of
  any kind and comparisons against two or more values (the dock's `#health = next`). States named: every literal
  written or compared. Key detail `phase:<field>`.
- **flags**: two or more fields each written `true`/`false` (literal) two or more times, holding both values, and read
  in a test. Key detail `flags:<fields sorted, comma-joined>`, so a flag added to the group is a new key and is not
  covered by the baseline.
- **latch**: when only one such boolean exists, it is set `true`, an await point follows (an `await` in the same
  function, or the write of `false` sits in a `.then`/`.catch`/`.finally` callback inside it), then it is set `false`.
  Key detail `latch:<field>`. A latch inside a flags group is named in the group's message instead.

**Message** (phase): `` `<Owner.field>` is a machine without a table<beside>: it holds <states>, is written from <n> places and steered on by <m> comparisons. ``
(flags): `` `<owner>` steers on <n> booleans (<names>) set from <m> places<beside>; together they are a machine without a table.<latches> ``
(latch): `` `<Owner.field>` is set true before an await and false after it<beside>: an in-flight state with no table and no token, so a second call or a close while it waits is decided by accident. ``
`<beside>` is `` beside its machine `<id>` `` when the owner already has one.

**Fix** by mode (13.6). `file`/`both`: `` Declare a `/** @machine */` table for `<Owner>` with one `field` holding the phase, list the states these values encode, and route every write through `#send`; an awaited answer gets a `token` and a `flight`. `` (`both` adds `` Or declare it in `.state/machines/<owner>.json` with no code change. ``).
`config`: `` Declare the states in `.state/machines/<owner>.json` (`binding.field` for a phase, `binding.flags` for booleans); the code need not change. ``

**Fail** `test/fixtures/implicit/upload/before.js` (phase `#status`, latch `#busy`); the old fix panel's six flags.
**Pass** `after.js` of both. On plumb at `8f1cd81c`: 17 findings, all in the baseline.

Two more shapes (2026-11-29, measured on plumb before they were added):

- **numbered phase**: a field whose initializer is a number, written with two or more numbers from two or more places,
  compared (`===`, `!==`) with a number it holds, and never counted (`++`, `+=`: a counter is no phase). Key detail
  `phase:<field>`. Message: `` `<Owner.field>` is a numbered machine without a table<beside>: it holds `0`, `1`, …, is written from <n> places and steered on by comparing it with … ``
- **flags in an object**: a property of an owner field's object (`this.#dk.busy`, or through an alias, `const dk =
  this.#dk; dk.busy = true`) set to two or more literals from two or more methods and read as a condition: the field
  keeps a machine in its properties (a step's `{ plan, open, busy, done, err }`; a panel's `hidden`). One finding per
  field. Key detail `nested:<field>:<props sorted>`. Message: `` `<Owner.field>` keeps a machine in its object<beside>: `.busy`, `.open` are set from <n> methods and steered on. ``
- A field that only holds an object or `null` is not flagged: on plumb, of six such fields three were modes and three
  were results waiting to be shown, which a reading of the code cannot tell apart. The modes among them showed through
  the flags they kept (the second shape).

**Limits**: a write through a second method call is not followed.

### 3.12 `sm/owner-unused` (advice)

A machine whose class nothing uses, in a file the repo does use: the class's file is imported somewhere in `include`,
and no import names the class, nothing writes `new <Owner>` or `extends <Owner>`, and no custom element is defined with
it. Its table describes code that never runs (plumb's spacing layer, found by a person before this rule). A one-file
repo, or a library whose classes are made by its users, is not reported: its file is not imported. Message:
`` Nothing in the code creates `<Owner>` (no `new <Owner>`), so machine `<id>` describes code that never runs. `` Fix:
`` Remove `<Owner>` and its table, or create it where it belongs. ``

## 4. Graph checks

Run on the canonical table alone, after format checks pass. All blocking. Reported at the machine's `states` key, or
at the named state's key. Reachability uses BFS over states in sorted order, events in sorted order.

| rule | definition | message | fix |
|---|---|---|---|
| `sm/graph-unreachable` | a state not reachable from `initial` by following `on` edges | `` `<state>` can never be entered: no path from `<initial>` reaches it. `` | `` Add a transition into `<state>` from a reachable state, or remove it. `` Example: overlay #25, the walkthrough's steps with no entry. |
| `sm/graph-dead-end` | a non-final state whose `on` is empty or absent | `` `<state>` has no way out and is not final. `` | `` Add transitions out of `<state>`, or mark it `final: true` if nothing can happen after it. `` Example: overlay #17's `fallback` must say `final: true`. |
| `sm/graph-no-way-home` | the non-final states from which neither `initial` nor any final state is reachable: one finding per machine, at the first of them, key detail `latch` (2026-12-11; one per state before) | `` From `<state>`, `<state>` and `<state>` there is no path back to `<initial>` or to a final state: latches. `` | `` Add the event that ends it (a restart, a reset), or mark the end of the road `final: true`. `` Example: overlay #16, `batched = false` forever; engine #3, a failed host Session never evicted. |
| `sm/graph-cancel-gap` | a cancel event in neither `on` nor `ignores` of a non-final state | `` `<state>` does not decide what `<event>` does. `` | `` Add `<event>: '<target>'` to its `on`, or `'<event>'` to its `ignores` with a comment saying why. `` Example: overlay #1 risk 1, `writing` with no answer for Esc. |
| `sm/graph-flight-no-landing` | a state with `flight` whose `on` has only cancel events (or none) | `` Flight `<flight>` can never land: `<state>` has no non-cancel event out. `` | `` Add the event the result sends (`landed`, `failed`). `` |

`sm gaps` is these five checks; `sm check` includes them.

## 5. The CLI

Invocation: `node tools/sm/bin.mjs <command> [args] [flags]`. All output is JSON on stdout, 2-space indented, keys
sorted at every level, trailing newline, no timestamps, no colours. Nothing goes to stderr except in `--hook` mode.
Paths are relative to the repo root with `/`. Lists are sorted as stated per command; where not stated, by the first
field.

Global flags: `--no-cache`, `--no-log`, `--root <dir>` (the repo root; default: nearest ancestor of the cwd holding
`.state/config.json`), `--advice` (include advisory findings; default off for queries, on for `check`).

Exit codes, for every command: `0` answered; `1` the answer contains error-level findings (`check`, `gaps`);
`2` usage error (unknown command, unknown machine, unknown state, bad flag, missing config); `3` the tool itself
failed (uncaught error, unreadable cache). Codes 2 and 3 print `{ "error": { "code", "message" }, "schema": 1 }`.

Usage error codes: `unknown-command`, `unknown-machine` (message lists the ids), `unknown-state` (lists the states),
`no-config`, `bad-flag`, `bad-ref` (diff), `file-outside-include`.

Every success object carries `"schema": 1` and `"command": "<name>"`.

### 5.1 Commands

**`sm list`** → every machine in `include`.

```json
{ "command": "list", "machines": [ { "cancel": ["close","escape","unmount"], "events": ["close","escape",…], "field": "#phase", "file": "overlay/src/fixpanel.js", "final": [], "flights": ["undo","write"], "id": "fix-panel", "initial": "closed", "line": 283, "owner": "FixPanel", "states": ["closed","holding",…] } ], "schema": 1 }
```

Sorted by `id`. Files with format errors appear in `"invalid": [{ "file", "findings": […] }]` and exit code stays 0
(use `check` to fail on them).

**`sm show <id>`** → the canonical JSON (1.6) plus `file` and `line`:

```json
{ "command": "show", "machine": { "cancel": […], "field": "#phase", "file": "…", "flights": [ { "ifLeft": "handOff", "name": "write" } ], "id": "fix-panel", "initial": "closed", "line": 283, "owner": "FixPanel", "send": "#send", "states": [ { "final": false, "flight": null, "ignores": [], "name": "closed", "on": [ { "event": "open", "to": "resting" } ] }, … ], "token": "#flight" }, "schema": 1 }
```

**`sm on <id> <state> <event>`**:

```json
{ "command": "on", "event": "escape", "machine": "fix-panel", "result": "to", "state": "holding", "to": "resting", "schema": 1 }
```

`result` is `to` (with `to`), `ignored` (`to: null`), or `unhandled` (`to: null`). Unknown machine/state → exit 2. An
unknown event is a legal question: `unhandled`.

**`sm paths <id> <state>`** → the shortest event path from `initial`:

```json
{ "command": "paths", "machine": "fix-panel", "path": [ { "event": "open", "from": "closed", "to": "resting" }, { "event": "hold", "from": "resting", "to": "holding" } ], "reachable": true, "state": "holding", "schema": 1 }
```

BFS, states visited in sorted order, events in sorted order, so ties break the same way every run. Unreachable:
`"path": null, "reachable": false`.

**`sm gaps [<id>]`** → `{ "command": "gaps", "findings": [ … ], "schema": 1 }` for one or all machines. Exit 1 if any.

**`sm check [files…] [--baseline <path>] [--staged] [--hook] [--changed-since <ref>]`** → lint, format and graph
findings for the given files (default: every file in `include`; `--staged`: files in the git index; `--changed-since`:
files changed since a ref, through `git diff --name-only`; when those name no file, nothing is checked). Files given
but outside `include` go to `skipped`; a file outside the root is `outside-root`.

```json
{ "command": "check", "files": ["overlay/src/cleanup.js"], "findings": [ { "column": 7, "endColumn": 29, "endLine": 186, "file": "overlay/src/cleanup.js", "fix": "…", "key": "sm/flight-check|overlay/src/cleanup.js|Cleanup.#read|#p|1", "level": "error", "line": 186, "machine": "cleanup", "message": "…", "rule": "sm/flight-check" } ], "schema": 1, "skipped": [], "suppressed": 0, "summary": { "advice": 0, "error": 1 } }
```

Findings sorted by `file`, `line`, `column`, `rule`, `key`. With `--baseline`, findings whose `key` is in the baseline
are dropped and counted in `suppressed`. Exit 1 if any error-level finding remains.

`--hook` (section 8.1): read Claude Code's hook JSON from stdin, take `tool_input.file_path`, run `check` on that one
file with `--baseline .state/baseline.json` if it exists; if error-level findings remain, print the JSON to **stderr**
and exit 2; otherwise print nothing and exit 0. A file outside `include` exits 0 silently.

**`sm diff <ref> [files…]`** → machines changed between `<ref>` (`git show <ref>:<path>`) and the working tree:

```json
{ "command": "diff", "machines": [ { "change": "changed", "id": "fix-panel", "states": { "added": ["keeping"], "removed": [] }, "transitions": { "added": [ { "event": "keep", "from": "holding", "to": "keeping" } ], "removed": [] }, "cancel": { "added": [], "removed": [] }, "flights": { "added": [], "removed": [], "changed": [] }, "ignores": { "added": [ { "event": "escape", "state": "writing" } ], "removed": [] } } ], "ref": "main", "schema": 1 }
```

`change` is `added`, `removed` or `changed`; `added`/`removed` machines carry empty detail. Sorted by `id`. Files
at the ref are those matching `include` in `git ls-tree -r --name-only <ref>`, pre-filtered by the text `@machine`.

**`sm baseline write [--allow-growth]`** → regenerates `.state/baseline.json` from a full `check`. If the new key
set contains keys not in the old file and `--allow-growth` is absent: write nothing, print
`{ "error": { "code": "baseline-growth", "message": "…", "new": [keys] } }`, exit 1. **`sm baseline show`** prints
the file. Shape: `{ "schema": 1, "keys": [sorted keys] }`.

**`sm cache clear`** → removes `.state/cache/`.

### 5.1a Output forms: `--format`

`check` answers in JSON unless `--format <text|github|sarif|json>` says otherwise (`--text` is the older spelling of
`--format text`). Exit codes do not change with the form. An unknown form is a `bad-flag` error (exit 2).

| form | what it writes | for |
|---|---|---|
| `json` | the answer of 5.1, the default | tools |
| `text` | the error findings as short paragraphs: where, what goes wrong, the fix | a person, an agent, a log |
| `github` | one `::error` workflow command per error finding, at most 10, then one `::notice` for the rest | annotations on a pull request |
| `sarif` | SARIF 2.1.0, one run, every finding (advice as `note`) | code scanning, SARIF viewers |

`github` line: `::error file=<path>,line=<line>,endLine=<endLine>,col=<column>,endColumn=<endColumn>,title=<rule>::<message> Fix: <fix>`.
`col` and `endColumn` appear only when the finding sits on one line. In the message, `%`, CR and LF are escaped as
`%25`, `%0D`, `%0A`; in `file` and `title` so are `:` (`%3A`) and `,` (`%2C`). GitHub shows 10 error annotations per
step, so the eleventh error becomes a notice saying how many were left out and the command that lists them. A
finding on a line the pull request did not touch shows in the checks tab, not in the Files view.

Paths are relative to the git repository, not to sm's root: when `.state/` sits in `packages/app/`, the path is
`packages/app/src/x.ts`.

`sarif`: `ruleId`, `level` (`error`, or `note` for advice), `message.text` (message, then `Fix:` and the fix), one
location with the full region, and `partialFingerprints["sm/key"]`, the finding's key without its ordinal, so a finding
keeps its identity when lines move. A finding that carries `evidence` (`{ file, line, text }` list) gets
`relatedLocations`. `helpUri` points at this file.

`sm sync --check --format github` writes `::error::<n> state tables are behind the code. Run \`sm sync\` and commit
.state/.`, a note that a new sm version can redraft every generated table once, and the list of what sync would do. In every other form the sentence goes to stderr and the
JSON stays on stdout. `sm diff <ref> --text` writes, for each table the range changed, one paragraph in words
(`This edit adds state …`), for a job summary.

### 5.2 Finding schema

| field | type | notes |
|---|---|---|
| `rule` | string | `sm/…` |
| `level` | `"error"` or `"advice"` | |
| `file` | string | repo-relative |
| `line`, `column`, `endLine`, `endColumn` | integers, 1-based | from the oxc span of the matched node |
| `machine` | string or null | the id, when the finding belongs to one |
| `key` | string | section 6.2 |
| `message` | string | exact text from sections 1.5, 3, 4 |
| `fix` | string | one instruction |
| `evidence` | array of `{ file, line, text }`, optional | where the finding's reason lies in other files (section 21.2): `file` repo-relative, `line` 1-based, `text` one plain sentence. Absent when the reason is all in the finding's own file |

### 5.3 Determinism rules

- Keys sorted at every object level (`JSON.stringify` with a replacer that sorts), arrays ordered as each command says.
- No timestamps, durations, absolute paths, machine names, or environment values in any answer.
- The cache changes speed only: `--no-cache` must give byte-identical output. A test asserts it (section 9).
- Spans come from the parser; the tool never reads the clock in an answer path.
- `diff` and `--staged` call `git` with fixed arguments and `LC_ALL=C`; output depends on the repo contents only.

## 6. The log

### 6.1 Schema

`.state/log.jsonl`, one JSON object per line, written by every command unless `--no-log`. Fields:

```json
{ "seq": 1041, "at": "2026-11-07T10:12:03.412Z", "kind": "drift", "rule": "sm/flight-check", "file": "overlay/src/cleanup.js", "line": 186, "machine": "cleanup", "key": "sm/flight-check|overlay/src/cleanup.js|Cleanup.#read|#p|1", "detail": "`#p` is written after an await with no check that this run is still current." }
```

`kind`:
- `asked`: a query (`list`, `show`, `on`, `paths`, `gaps`, `diff`). `detail` is the argv joined by spaces; `machine`
  when one was named.
- `drift`: a `check` reported an error-level finding whose key is not already open. Opening it adds the key to
  `.state/open.json`.
- `aligned`: a `check` covered the file and the open key was not reported. Carries `resolves: <seq of the drift>`.
  The key is removed from `open.json`.
- `machine-changed`: a `check` or `list` saw a machine whose canonical hash (1.6) differs from the hash stored for
  that id in the cache index. `detail` is the `diff`-style summary against the cached table (states and transitions
  added/removed).

`seq` is a monotonic integer from `.state/open.json` (`{ "nextSeq": n, "open": { "<key>": seq } }`). `at` is the
only timestamp the tool ever writes; it never reaches stdout.

### 6.2 The stable key

`<rule>|<file>|<scope>|<detail>|<n>`:

- `scope`: `Owner.method` (`Cleanup.#read`), `Owner.<field>` for a field-declaration finding, `module.flush` for a
  module function, `Owner` for class-level findings (`pointer-pair`, `mode-flags`), `machine:<id>` for format and
  graph findings.
- `detail`: the written field or sent event (`flight-check`, `single-writer`, `known-event`), `<ev>:<handler>`
  (`listener-pair`), the timer name (`timer-handle`), the state or key name (format, graph), empty otherwise.
- `n`: 1-based ordinal among findings that share `rule|file|scope|detail`, in source order.

Line numbers are not part of it, so an edit above the method does not open a new drift. Renaming the method or
reordering the writes does; that is accepted. When one of two same-detail findings in a method is fixed, the survivor
takes `n = 1` and `n = 2` is logged as aligned; the view built later reads this as "one of two fixed".

### 6.3 Rotation

When `log.jsonl` exceeds 5 MB after a write, it is renamed to `log.1.jsonl` (replacing any previous one) and a new
file starts. `seq` keeps counting (it lives in `open.json`), so a `resolves` can point into the rotated file; a reader
looks in `log.jsonl` then `log.1.jsonl`. Older history is gone by design.

## 7. Implementation choices

### 7.1 Parser: oxc-parser (recommended)

`oxc-parser@0.153.0` is already in `dependencies` and used by `src/data-config.ts`, `src/try.ts`,
`src/collect/*.ts`. It parses JS, JSX, TS and TSX from one `parseSync(filename, text, { lang })` call, returns an
ESTree-shaped `program`, the `comments` array with spans (needed to find `/** @machine */`), and error diagnostics
with spans. It is a native binding (`@oxc-parser/binding-darwin-arm64` is installed) with a wasm fallback.

Rejected: **acorn** parses JS only; TS needs `acorn-typescript`, which is unmaintained, so the engine's `.ts` owners
would need a second parser. **TypeScript's parser API** parses everything but is a different AST shape, is slower
(prediction: tens of ms per file against low single-digit ms for oxc), and tempts type-checker use on the per-edit
path, which the owner excluded.

Node positions: oxc gives `start`/`end` byte offsets; the tool computes line/column once per file from a line-start
table. With `range: true` the ESTree `range` is also present; the tool uses `start`/`end`.

### 7.2 Lint host: inside `sm check` (recommended)

Not an ESLint plugin, not an oxlint plugin. Reasons:
- `known-event`, `single-writer`, `send-shape` and `flight-check` need the machine table and the AST in one pass; a
  lint plugin would parse and extract the table again, or read it from a side channel.
- One parse per file serves machine extraction, graph checks and lint. An ESLint run adds its own parse, config
  loading and startup (prediction: hundreds of ms per invocation, which alone breaks the 100 ms budget).
- oxlint's JS plugin API is alpha (research, section 4); building on it means tracking its churn.
- The output schema, exit codes and the log are ours; a host would wrap them.

An ESLint adapter that shells out to `sm check --format eslint` can be added later for editors (section 12). It adds
nothing to the checks.

### 7.3 Caching

- Per file: `.state/cache/<sha1>.json` where `sha1 = SHA-1(toolVersion + '\0' + configHash + '\0' + file + '\0' + contents)`. Contents: `{ machines: [canonical…], findings: [...], hash }`. Findings are per file by construction
  (owner and machine share a file), so a cache hit is exact. The whole-repo-only check (`machine-id-duplicate`) runs on
  the aggregate, outside the cache.
- Index: `.state/cache/index.json`: `{ "<id>": { "file", "hash" } }` so `on`/`show`/`paths` open one file: read it,
  hash it, use the cache entry if the hash matches, else re-extract and update. If the id is not in the index (or the
  file moved), fall back to scanning `include` for the text `@machine` and parsing those files only.
- `machine-changed` log entries come from comparing the new canonical hash with the index's.
- Nothing in the cache is needed for correctness. `--no-cache` ignores and does not write it.
- (21.2) A finding may stand on other files: an imported helper, a `tsconfig.json`, a `package.json`. The entry keeps
  them as `deps: { "<file>": <sha1 of its text, or null when it was looked for and not there> }`. On a hit each is
  hashed again (once a run); one that differs makes the hit a miss. The key is unchanged. A file's summary (21.2) is
  kept as `.state/cache/sum-<sha1(toolVersion, file, contents)>.json`. `calls` joins `configHash` when it is set.

### 7.4 File discovery

`tinyglobby` (already a dependency) over `include` minus `exclude`, results sorted. For `check` on named files, no
glob: the names are matched against the patterns with `picomatch`. For whole-repo commands, a file is parsed only
when it is in `include`; machine extraction is attempted only when the text contains `@machine` (a substring test
before parsing), but lint rules 3.4, 3.5, 3.7 need every file parsed, so whole-repo `check` parses them all and the
cache carries the repeated runs.

### 7.5 Bench plan

Run with no dev servers up (`~/.claude/bin/dev-server --list` first; the laptop has 16 GB). Numbers are not known
until this runs; everything below marked *prediction* is a guess to be replaced by the measurement.

```sh
# 0. the floor: Node start-up alone
hyperfine --warmup 3 --runs 30 'node -e 0'
# 1. parser floor: every included file, 20 passes, min/median per file and for the set
node tools/sm/bench/parse.mjs
# 2. per-file budget (< 100 ms median, process start included)
hyperfine --warmup 3 --runs 30 'node tools/sm/bin.mjs check overlay/src/fixpanel.js --no-log'
hyperfine --warmup 3 --runs 30 'node tools/sm/bin.mjs check src/session/engine.ts --no-log'   # the biggest file, 1.9k lines
hyperfine --warmup 3 --runs 30 'node tools/sm/bin.mjs on fix-panel holding escape --no-log'
# 3. whole repo (< 2 s), cold cache and warm cache
hyperfine --warmup 1 --runs 10 --prepare 'rm -rf .state/cache' 'node tools/sm/bin.mjs check --no-log'
hyperfine --warmup 1 --runs 10 'node tools/sm/bin.mjs check --no-log'
hyperfine --warmup 1 --runs 10 'node tools/sm/bin.mjs check --no-cache --no-log'
```

If `hyperfine` is not installed (`brew install hyperfine`), `node tools/sm/bench/cli.mjs` spawns the same commands 30
times and prints min/median. The bench scripts live in `tools/sm/bench/` and are not run by the test suite.

Predictions, to be replaced: Node start-up 35–50 ms on this machine; oxc parse 1–3 ms per thousand lines, so the
included set (~48k lines: 22k overlay JS, 26k engine TS) parses in 100–200 ms; a per-file `check` lands at 50–80 ms
with Node start-up as the largest part; whole-repo cold under 1 s, warm under 300 ms. If the per-file number misses
100 ms, the first lever is start-up (`--snapshot-blob`, or lazy-loading the git and diff code paths), not the parser.

## 8. Agent-loop wiring

### 8.1 Post-edit hook (Claude Code)

`.claude/settings.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit|Write|MultiEdit", "hooks": [ { "type": "command", "command": "node tools/sm/bin.mjs check --hook" } ] }
    ]
  }
}
```

Claude Code pipes the tool call as JSON on stdin; `--hook` reads `tool_input.file_path`. Exit 2 with the findings on
stderr is what Claude Code feeds back to the agent; exit 0 is silent. The baseline applies, so the agent sees only
drift it introduced (plus anything it touched that was not yet in the baseline, which is the point).

### 8.2 Pre-commit and CI

- `scripts/pre-commit.mjs` (wired by `git config core.hooksPath .githooks`, with `.githooks/pre-commit` calling it):
  `node tools/sm/bin.mjs check --staged --baseline .state/baseline.json`; a non-zero exit blocks the commit and
  prints the JSON.
- CI step: `node tools/sm/bin.mjs check --baseline .state/baseline.json`. Same exit rule.
- Debt only shrinks: `sm baseline write` refuses new keys (5.1). Removing fixed keys is a normal commit; adding keys
  needs `--allow-growth` in the commit message's reasoning and the flag on the command.

### 8.3 Project instruction

One line in each project `CLAUDE.md`:

> State: every phase field has a `/** @machine */` table in its file; change it only through `#send(event)`; before
> writing async code or a test, ask `npm run sm -- on|paths|gaps <machine> …`; `sm check` runs on every edit and its
> JSON is the fix list.

## 9. Test plan

Integration tests only: every test spawns the real CLI (`node tools/sm/bin.mjs …`) on fixture files inside a
temporary repo root (a temp dir with its own `.state/config.json` whose `include` is `*.js`/`*.ts`), parses the JSON,
and asserts rule, line, key and exit code. No module of the tool is imported by a test. Files: `e2e/sm-format.test.mjs`,
`e2e/sm-graph.test.mjs`, `e2e/sm-lint.test.mjs`, `e2e/sm-cli.test.mjs`, `e2e/sm-loop.test.mjs`, picked up by
`scripts/test.mjs` as every `e2e/*.test.mjs` is.

Each lint/graph fixture is a pair `before.<ext>` / `after.<ext>` under `e2e/fixtures/sm/<rule>/<name>/`, where
`before` is the audited code cut down to the owner and the lines around the bug, with a machine added, and `after` is
the same with the canonical fix. The test asserts: `before` yields exactly the expected finding(s) (rule, line, key),
`after` yields none for that rule, and running `check` twice on `before` gives byte-identical stdout.

Fixtures:

| rule | fixture | source |
|---|---|---|
| `sm/single-writer` | `single-writer/cleanup-stop` | overlay #2 risk 3, `cleanup.js` `stop()`/`#read` |
| `sm/known-event`, `sm/send-literal` | `known-event/blueprint-refused`, `known-event/template-arg` | overlay #7 |
| `sm/flight-check` | `flight-check/cleanup-read` (await + catch), `flight-check/reader-catch` (then/catch chain, sync helper write), `flight-check/engine-traced.ts` (TS, finally), `flight-check/api-flush` (module owner), `flight-check/assign-await` (`this.#x = await f()`), `flight-check/capture-in-parent` (token captured in the method, tested in the callback: must pass) | overlay #2, #4, engine #1, overlay #16 |
| `sm/pointer-pair` | `pointer-pair/elementcard-press`, `pointer-pair/scrub-module`, `pointer-pair/marks-hover` (pointermove only: must pass) | overlay #6, #22, #24 |
| `sm/listener-pair` | `listener-pair/elementcard-space`, `listener-pair/history-scroll-inline`, `listener-pair/fixpanel-pagehide` (must pass), `listener-pair/signal` (must pass) | overlay #11, #12, #1 |
| `sm/timer-handle` | `timer-handle/fixpanel-fold`, `timer-handle/history-toast-inner`, `timer-handle/help-zero`, `timer-handle/sleep-idiom` (must pass) | overlay #1, #12, #20 |
| `sm/mode-flags` | `mode-flags/fixpanel-six-flags` (advice, level `advice`, exit 0) | overlay #1 |
| `sm/send-shape`, `sm/send-missing` | `send-shape/to-state` (the `#to(next)` shape from `190efd1`: fails), `send-shape/canonical-ts.ts` (passes) | `190efd1` |
| format (1.5) | one fixture per rule under `format/<rule-suffix>`; `format/escape-key-name` for `Escape` | draft open question 3 |
| `sm/graph-unreachable` | `graph/walkthrough-steps` | overlay #25 |
| `sm/graph-dead-end` | `graph/sourcemap-fallback` (fails without `final`, passes with) | overlay #17 |
| `sm/graph-no-way-home` | `graph/api-latch` | overlay #16 |
| `sm/graph-cancel-gap` | `graph/fixpanel-writing-escape` | overlay #1 risk 1 |
| `sm/graph-flight-no-landing` | `graph/flight-only-cancel` | constructed |
| `sm/parse` | `parse/broken.js` | constructed |

CLI tests (`sm-cli.test.mjs`): `list`/`show`/`on`/`paths` against the fix-panel fixture, including `ignored` and
`unhandled` answers and an unreachable `paths`; exit codes 1/2/3 with the documented error shapes; `--no-cache`
equals cached output byte for byte; `diff` against a temp git repo with two commits (state added, transition removed,
machine removed); determinism across two runs for every command.

Loop tests (`sm-loop.test.mjs`): `--hook` with a stdin payload (exit 2 + stderr JSON, then exit 0 after the fix);
`baseline write` refusing growth and accepting shrink; the log: a `drift` line on the first check, an `aligned` line
with the right `resolves` after the fix, a `machine-changed` line after editing the table, and rotation when the file
is pre-filled past 5 MB.

Real-app proof (owner rule: real app first): after layer 3, `e2e/blueprint.test.mjs` "Esc while a fix is being
written…" and `e2e/text-edit.test.mjs` "while the words are being saved…" must still pass on the converted owners, and
`sm check overlay/src/fixpanel.js overlay/src/text-edit.js` must be clean.

## 10. Build order

Each layer is committed alone with its proof. No layer starts before the previous one's proof passes.

1. **Format, graph, queries.** `tools/sm/`: config, discovery, oxc parse, `@machine` extraction, canonical JSON,
   format errors, graph checks, `list`/`show`/`on`/`paths`/`gaps`, exit codes, sorted output. Done when
   `sm-format.test.mjs`, `sm-graph.test.mjs` and the query half of `sm-cli.test.mjs` pass, and `hyperfine` step 2 for
   `on` is under 100 ms (recorded in the commit message).
2. **Core lint.** `single-writer`, `send-shape`/`send-missing`, `known-event`/`send-literal`, `flight-check`;
   `check` with the finding schema; `parse`. Done when their fixtures pass before/after and the determinism test
   passes.
3. **First users.** Convert `fixpanel.js` (from `MOVES`/`#to` to the table and `#send`; its events as in 1.1) and
   `text-edit.js` on `explicit-machines`, plus `cleanup.js` (already has `#run`). Done when `sm check` is clean on the
   three files, the three existing e2e proofs still pass, and `sm paths fix-panel keeping` answers.
4. **Remaining rules, diff, log.** `pointer-pair`, `listener-pair`, `timer-handle`, `mode-flags`, `diff`, the
   log with `open.json` and rotation, the cache and index. Done when `sm-lint.test.mjs` is complete, the log tests
   pass, and `hyperfine` step 3 is under 2 s cold.
5. **Loop.** `--hook`, `.claude/settings.json`, pre-commit, CI step, `baseline write` and the first baseline (the
   repo's current debt, committed). Done when `sm-loop.test.mjs` passes and one real edit in a Claude Code session
   shows the stderr JSON.
6. **Engine owners.** Declare machines for engine #2 (worker lifecycle) and engine #4 (transaction/hold) in TS using
   2.4; fix the dead-worker and overlapping-apply bugs through them. Done when `sm check src/session/engine.ts
   src/hosts/vite.ts` is clean and the apply-all e2e tests pass.
7. **Human view** of the log: its own design pass, after everything above.

## 11. Risks and open questions

Risks:
- **Node start-up may eat the per-file budget.** If step 2 of the bench shows start-up above ~60 ms, a `check` cannot
  reach 100 ms by parser work alone. Levers, in order: lazy `import()` of git/diff/log code; a V8 startup snapshot;
  as a last resort, a `--batch` mode that checks several files per process so the hook amortizes (one process per
  edit is still the model; no daemon, by the memory rule).
- **`flight-check` strictness on legitimate post-await writes.** A write such as `this.#inflight--` in a `.finally`
  is reported unless guarded. The rule is exact (no false matches of its pattern) but demanding; the repo's own
  reader already guards exactly that way (`630d16f`). Accepted.
- **Phase-check idiom is rejected.** `190efd1`'s `const mine = this.#phase === 'writing'` must become a token guard
  in layer 3. The behaviour is the same; the code moves a few lines.
- **`listener-pair` by identifier name** can miss a removal that uses a different alias for the same function. That
  produces a finding, not a missed bug; the fix is to use the same name. Accepted.
- **Dead code that declares no machine** (overlay #26, #27) is never seen by the oracle. Deleting it is a separate
  task.
- **Duplicated state across memory, DOM and sessionStorage** (audit class E, overlay #8, #9) is not covered by any
  rule here. The draft's `persists` idea is deferred (section 12).

Open questions (settled here unless the owner objects):
- `token` must exist whenever an owner has `await`/`.then` even if no state declares a flight. Settled: yes; a flight
  without a state is still a result that can land late.
- Should `pointer-pair` and `listener-pair` run on owners without a machine? Settled: yes (3.4, 3.5); the audit's
  drags and leaks are in owners that will not all get tables.
- Should `timer-handle` run outside machine owners? Settled: no (3.6); outside a machine it is advice territory.
- Where the repo root is when a worktree has no `.state/config.json`: settled by `--root`; the hook passes nothing and
  relies on the cwd Claude Code gives it (the project dir).

## 12. Later, not core

Kept apart so nothing above depends on it.

- **Typed phase.** Owners may type the field as a union of the machine's states (TS: `private phase: 'created' |
  'ready' | …`; JS: `/** @type {'closed' | 'resting' | …} */`). A rule `sm/union-matches-table` (advice first, then
  error on request) requires the union's members to equal the table's state set. Needs no type checker: the union is
  read from the annotation's AST.
- **Strictness ladder** (advice, one finding per owner naming the current rung and the next): flags → string field
  with a table → literal union → tagged union (`{ t: 'writing', flight }`) → exhaustive `switch` with `never`.
- **`ifLeft: '<event>'`**: deliver the late result as an event in whatever state the owner is in now. Needs a rule that
  the event is handled or ignored in every state the flight state can reach.
- **`persists`**: list the storage keys an owner mirrors state into, and a rule that every `sessionStorage.setItem`
  key in an owner is listed. Covers audit class E by declaration, not proof.
- **Hierarchy and parallel regions.** The flat table is enough for the 48; nested states would come as `states.<s>.states`.
- **ESLint adapter** for editors: `sm check --format eslint`.
- **MCP wrapper**: `tools/sm/mcp.mjs`, one tool per command, no logic of its own.
- **Human view** of the log (layer 7).

## 13. Config-bound machines

Owner's words (2026-11-07): "is there no way to achieve the same without changing like code file, config file is fine".
Sections 1 to 3 require a `/** @machine */` literal in the owner's file and `#send` as the only writer: the table is in
the code, and the code is shaped around it. This section adds a second place for the table, a **sidecar** under
`.state/machines/`, and a second way to check the code against it that asks for **no edit to the code**: the writes
the code already makes are checked where they are. The in-file form (sections 1 to 3) is unchanged and exact; a
project may use either form, or both, as 13.1 says.

Words: a **config-bound** machine is one declared in a sidecar; an **in-file** machine is one declared as section 1
says. `form` is `config` or `file`. The **code file** of a config-bound machine is `binding.file`; its **table file**
is the sidecar.

### 13.1 Mode

`.state/config.json` gains `"mode"`: `"in-file"`, `"config"` or `"both"`. Absent means `both`. Any other value is the
usage error `bad-config` (exit 2) for every command: `` `mode` is `<value>`; it is one of `in-file`, `config`, `both`. ``

| mode | tables are read from | a sidecar in `.state/machines/` | a `@machine` literal in code | fixes may ask for |
|---|---|---|---|---|
| `in-file` | code only (section 1); today's behaviour | `sm/machine-mode` (error, below); not read | as section 1 | `#send`, a literal, a token field |
| `config` | sidecars only | as 13.2 | `sm/machine-mode` (error); not bound, not listed, no lint | the sidecar, a guard, a handler; never `#send` or a literal |
| `both` | either, per machine | as 13.2 | as section 1 | both; `sm/mode-flags` names both ways |

`sm/machine-mode` (error, blocking) at line 1 of the sidecar (`in-file` mode): `` `<sidecar>` is not read: `mode` is `in-file`. `` fix: `` Set `mode` to `config` or `both` in .state/config.json, or remove the file. `` At the tagged statement
(`config` mode): `` Machine `<id>` is declared in code, but `mode` is `config`. `` fix: `` Move the table to `.state/machines/<id>.json` with a `binding`, or set `mode` to `both`. `` Key scope `machine:<id>`.

One id, one declaration: an id declared in a sidecar and in a literal (`both` mode) is `sm/machine-id-duplicate` on
both, with the other's path in the message (`` Machine id `<id>` is also declared in .state/machines/<id>.json. ``), and
both leave `list.machines` until one goes, as build note 3 says for two literals. Whole-repo runs only.

### 13.2 The sidecar

`.state/machines/<id>.json`, one machine per file, named after its `id`. JSON, read by parsing (never evaluated; the
same grammar as 1.2, with JSON's spelling). `.state/machines/` is read whole, sorted by name; nothing else under
`.state/` is a machine.

```json
{
  "schema": 1,
  "id": "text-edit",
  "binding": { "file": "overlay/src/text-edit.js", "owner": "TextEditor", "field": "#phase", "token": "#flight" },
  "initial": "idle",
  "cancel": ["cancel", "unmount"],
  "states": {
    "idle":      { "on": { "start": "resolving" }, "ignores": ["cancel", "unmount"] },
    "resolving": { "flight": "resolve", "on": { "edit": "editing", "refused": "idle", "unmount": "idle" }, "ignores": ["cancel"] },
    "editing":   { "on": { "save": "saving", "cancel": "idle", "unmount": "idle" } },
    "saving":    { "flight": "write", "on": { "saved": "idle", "failed": "error", "unmount": "idle" }, "ignores": ["cancel"] },
    "error":     { "on": { "dismiss": "idle", "unmount": "idle" }, "ignores": ["cancel"] }
  },
  "flights": { "resolve": { "ifLeft": "drop" }, "write": { "ifLeft": "handOff" } }
}
```

Top level: `schema` (optional; when present, the number `1`), `id`, `binding`, `initial`, `states`, `cancel`, `flights`,
with `id`, `initial`, `states`, `cancel`, `flights` exactly as 1.2 (required where 1.2 requires them). `owner`, `field`,
`token` and `send` do not appear at the top level: the first three live in `binding`, and there is no `send` (the code
has none; 13.4 checks the writes instead).

`binding` (required):

| key | required | meaning |
|---|---|---|
| `file` | yes | the code file, repo-relative with `/`, inside `include` |
| `owner` | yes | as 1.2's `owner`: a top-level class in that file, or `'module'` |
| `field` | one of `field`, `flags` | as 1.2's `field`: the one field that holds the phase as a string. **Field form**, 13.4 |
| `flags` | one of `field`, `flags` | a non-empty array of field names (same shape as `field`) whose values together encode the state. **Flag form**, 13.5 |
| `token` | no | as 1.2's `token`. No default: a config-bound machine without `token` has no flight checking (13.3) |

In the flag form every state carries `is`: an object with one entry per flag, in any order, whose value is `true`,
`false`, `null` or the string `"set"` (not null). A flag is **boolean** when every state gives it `true`/`false`, and
**nullable** when every state gives it `null`/`"set"`; a flag given both kinds is an error. Two states may share a
combination: the flags are a projection of the state, and the oracle says only what that projection can say (13.5).
`is` is not allowed in the field form.

Everything else about the table (semantics 1.3, naming 1.4, canonical JSON 1.6, graph checks 4) is the same. The
canonical JSON (1.6) gains `form` (`file`/`config`), `flags` (sorted; `[]` in the field form) and, per state, `is`
(`null` in the field form; the flag values with keys sorted, in the flag form); `field` is `null` in the flag form,
`send` and `token` are `null` when the form has none. The hash covers it all.

### 13.3 Sidecar errors

Positions are inside the sidecar: `file` is the sidecar's path, `line`/`column` the offending key or value. Key scope
is `machine:<id>` (`machine:<file name>` while `id` cannot be read). Table errors (first grade, build note 2) make the
machine invalid; binding errors (second grade) leave the table answerable and switch 13.4/13.5 off for that machine.

| rule | when | message | fix |
|---|---|---|---|
| `sm/parse` | the file is not JSON | the parser's first message | `` Fix the JSON; nothing in this file was checked. `` |
| every table rule of 1.5 | as 1.5 | as 1.5 | as 1.5, with the sidecar as the place to edit |
| `sm/machine-key-missing` | `binding`, `binding.file` or `binding.owner` absent, or neither `field` nor `flags` | `` Machine <id> is missing `binding.<key>`. `` (`binding` itself: `` …missing `binding`. ``) | `` Add `binding.<key>`: <meaning from 13.2>. `` |
| `sm/machine-key-unknown` | a key not listed in 13.2, at any level (`owner`, `field`, `send` at the top level included) | as 1.5 | as 1.5 |
| `sm/machine-id-file` | `id` is not the file's name | `` `.state/machines/<name>.json` declares id `<id>`; a sidecar is named after its id. `` | `` Rename the file to `<id>.json`, or set `id` to `<name>`. `` |
| `sm/machine-binding-shape` | `binding` has both `field` and `flags`; `flags` is empty; `is` in the field form; a state without `is` in the flag form; `is` naming a flag not in `flags`, or missing one; an `is` value other than `true`/`false`/`null`/`"set"`; a flag boolean in one state and nullable in another; `schema` other than `1` | one sentence naming the key: `` `binding` names both `field` and `flags`; a machine has one. `` / `` `binding.flags` is empty. `` / `` `<state>.is` is for the flag form; this machine binds `field`. `` / `` `<state>` has no `is`; in the flag form every state says what each flag is. `` / `` `<state>.is` names `<flag>`, which is not in `binding.flags`. `` / `` `<state>.is` does not say what `<flag>` is. `` / `` `<state>.is.<flag>` is <kind>; a flag is `true`, `false`, `null` or `"set"`. `` / `` `<flag>` is boolean in `<state>` and nullable in `<other>`. `` / `` `schema` is <value>; this sidecar format is schema 1. `` | the one edit that resolves it |
| `sm/machine-file-missing` (binding) | `binding.file` is not a file under the repo root, or is outside `include` | `` `binding.file` `<file>` <does not exist / is outside `include`>. `` | `` Point `binding.file` at the owner's file (repo-relative), or add it to `include` in .state/config.json. `` |
| `sm/machine-owner-missing` (binding) | as 1.5, read in the code file | `` Owner `<owner>` is not declared in <code file>. `` | `` Fix `binding.owner` in <sidecar>, or `binding.file`. `` |
| `sm/machine-owner-duplicate` (binding) | the owner already has a machine (in-file or another sidecar) | as 1.5 | `` One machine per owner. Remove one declaration, or split the owner. `` |
| `sm/machine-field-missing` (binding) | the owner declares no field named `binding.field`, `binding.token`, or a flag | `` `<owner>` has no field `<name>`. `` | `` Fix `binding.<field / token / flags>` in <sidecar>: it names a field the owner declares. `` |
| `sm/machine-token-missing` (**advice**) | the owner has `await`/`.then` and `binding` has no `token` | `` `<owner>` has async work but no flight token. `` | `` Name the field a result compares itself to in `binding.token` (or add one to the owner); until then nothing checks a result that lands late. `` |

`token-missing` is advice here, not an error as in 1.5: the point of the form is to check code that was not written
for the oracle, and such code often has no token. What it costs is said in the fix. When `token` is bound and
present, `sm/flight-check` (3.3) runs on the code file exactly as for in-file machines, with the bound token. 3.6
(`timer-handle`) runs for every bound owner. 3.1, 3.2 and 3.8 (`single-writer`, `send-literal`/`known-event`,
`send-shape`/`send-missing`) do not run for config-bound machines: there is no `send`. 13.4 and 13.5 take their place.

### 13.4 Write-site checking (field form)

The code may assign the phase wherever it likes. Every assignment is a transition the table must know. What the
oracle reads at each write: the **target** (the assigned value) and the **source** (the state the code is in when it
writes), both from syntax alone. Never a guess: a source the syntax does not pin down is reported as unknown, as
advice.

**Applies to**: the bound owner (class or module, 2.1) of a valid, bound config-bound machine in the field form; every
function lexically inside it (`function` expressions in a class owner are skipped: `this` is another object, as 3.1;
module owners: every function, minus shadowed names, as 2.5).

**A write** is an `AssignmentExpression` with operator `=` whose target is `this.<field>` (module: `<field>`). The
field's declaration initializer is also checked (against `initial`). Compound assignment (`+=`), `UpdateExpression`,
destructuring targets and aliases (`const self = this`) are not reads of the phase the oracle makes: the first two are
`sm/target-unknown`; the last two are not matched.

**Target**: a string literal, or a conditional whose arms are (recursively) string literals, gives the targets (one
per arm, as 3.2's `send-literal`). Anything else is unknown.

**Source**: a set of states, or unknown, computed by walking each function body in order with a knowledge value
*K: field → set of states, or unknown*. K starts unknown at the top of every function (a callback runs later; the
caller's guards are not its own), except where "Knowledge at a function's entry" below says otherwise. Then:

- A **phase test** is `this.<field> === '<s>'` (either side) with `<s>` a string literal, or the same with `!==`. The
  knowledge a test gives when it is **true** and when it is **false**: `=== 's'` true → `{s}`, false → unknown;
  `!== 's'` true → unknown, false → `{s}`; `!x` swaps the two; `a && b` true → both (intersection), false →
  whichever is known of the two when both are, else unknown (union); `a || b` true → union of the two when both are
  known, false → intersection (both). Any other expression, and any test containing an `await`, gives unknown both
  ways. Unknown intersected with a set is the set; unknown in a union makes it unknown.
- `if (t) A else B`: A runs under K ∩ true(t), B (or the fall-through when there is no `else`) under K ∩ false(t);
  after the `if`, K is the union over the branches that do not **stop** (end in `return`, `throw`, `break` or
  `continue`, directly or as the last statement of their block). So `if (this.#p !== 'x') return;` leaves K = `{x}` for
  the rest of the block; `if (this.#p === 'x') { … }` holds `{x}` inside the block and gives nothing after it; an
  `else` of `=== 'x'` knows nothing.
- `switch (this.<field>)`: a `case '<s>':` clause runs under `{s}` together with the labels of the empty clauses just
  before it; a clause reached by falling through from a clause that does not stop, and a `default:`, run under
  unknown. Any other discriminant: every clause runs under K.
- `cond ? a : b` as the written value: arm `a` is written under K ∩ true(cond), `b` under K ∩ false(cond).
- **A write sets K**: after `this.<field> = 'x'`, K = `{x}` (a conditional: the union of its arms); after a write
  whose target is unknown, K = unknown.
- **An await resets K**: after an `AwaitExpression` or the head of `for await` in this function body, K = unknown
  until the next test or write. A guard checked before an await says nothing about the state after it: the state
  can change while the function is suspended (3.3's reason). A `.then`/`.catch`/`.finally` callback is its own
  function and starts unknown.
- **A call that may write resets K**: a call of `this.<m>()` (module: `<m>()`) where `<m>` is a method whose own body
  assigns the field (the writing-method set of 3.3, computed for the field alone) sets K = unknown. Other calls do
  not: the oracle does not follow calls, and says so here as a limit (a call that writes the phase through two
  methods is not seen).
- Loops: the body of `while (t)`/`for (…; t; …)` runs under true(t) when the body contains a write, an await or a
  writing call (an iteration starts where the last one left off), else under K ∩ true(t); the body of `do`,
  `for…of`, `for…in` and `for (;;)` runs under unknown when it contains such an effect, else under K. After any loop,
  `switch` or `try` statement that contains an effect, K = unknown; otherwise K passes through. A `catch` or
  `finally` body starts unknown when its `try` block contains an effect, else under K (an exception can come from
  anywhere after an await).
- A write nested inside a larger expression (an argument, a condition) is checked under K as it stands at the start
  of its statement, and K is unknown after that statement.

**Added 2026-12-04 (draft precision).** Five things the walk now reads. Each one only adds knowledge the syntax shows;
none widens or guesses.

- **Not this state.** `=== 's'` false and `!== 's'` true give every other state of the table, when the field is
  **closed**: its initializer is a state name, and every write to it anywhere in the owner is a state name the syntax
  shows (a literal, or a conditional of literals). A field that starts as `null`, or is set from a variable
  (`this.#phase = next`), may hold something the table does not name; for it the two tests give unknown, as before.
  So the `else` of `=== 'x'` knows every other state for a closed field, and nothing for an open one.
- **A write of the state it is in is no move.** A source state equal to the target is skipped: `if (p !== 'idle')
  p = 'done'` asks every state but `idle` and `done` for a way to `done`.
- **The arms of `?:`, `&&` and `||`** that hold a write, an await or a writing call run under their test (`enabled ?
  setOff(true) : setOn(true)`: the first under `enabled`, the second under not `enabled`). After the expression K is
  the union over the arms.
- **A function that is a whole expression** (`const go = () => { … }` inside a method, `return () => { … }`) is its
  own function, walked on its own. Before, its writes were read as part of the code around it.
- **Knowledge at a function's entry.**
  - *A component's handler* (React state only, 18.1). A handler runs with the values of the render that made it, and
    that is the current value when the event fires. So a handler written in the component's body, or in a callback
    the render runs at once (`items.map(…)`), starts with what the tests around it say: the arm of the `if` or `?:` it
    sits in, the left of the `&&` or `||` it follows, the labels of its `case`, and every early `return` above it
    (`if (step !== 'pick') return null;`). An inline handler is read where it is written. A named one (`const back =
    () => …`, `function back() {…}`, also through `useCallback`) is read at every place that names it, and K is the
    union over those places; a place with no test, or inside another function, makes it unknown. Not read for a ref, a
    class or a module (a callback made under a test can run after the value moved), for an effect, or for a callback
    another call keeps (`debounce(() => …)`).
  - *A named test.* `const isPick = step === 'pick'` in the component's body, declared once in the component, is read
    where `isPick` is tested. One level, state only.
  - *A callback that runs where it is written* (`items.forEach(() => …)`, a function called on the spot) starts with
    K as it stood there. Any owner.
  - Every other function starts unknown.

**Home: where a late write comes from.** Beside what a field holds, the walk keeps where the function last knew it to
be. An await drops what the field holds and keeps this *home*; a write sets both. A `catch` starts from the home of
its `try` block (where the block started, and every value the block writes with something after it that can throw),
when the block awaits. A callback that runs later (a timer, an answer, a listener: any callback handed to a call that
does not run it at once) starts with the knowledge of the place it was written as its home. A home is widened by what
the function's other steps can leave meanwhile: the values its other nested functions write, and for a callback, the
values the function's own body writes after setting it up. A step that cannot be read (a value from a variable, a
call of a writing method) leaves no home. **A home never judges a write**: the rules below read only what the field
holds. A write whose source is unknown and whose home is known is still `sm/source-unknown`; the finding carries the
home states for `sm draft` (18.5) in a field that is not printed (`_home`).

**Rules** (fix texts name the sidecar or the guard; never `#send`, never a literal in code):

| rule | level | when | message | fix |
|---|---|---|---|---|
| `sm/write-state` | error | a target is not a state | `` `<field>` is set to `'<x>'`, which is not a state of `<id>` (states: <sorted list>). `` | `` Add `<x>` to `states` in <sidecar>, or set one of <list>. `` |
| `sm/write-initial` | error | the declaration initializer is a string literal other than `initial` | `` `<field>` starts as `'<x>'`, but `<id>` starts in `<initial>`. `` | `` Set `initial` to `<x>` in <sidecar>, or initialize the field with `'<initial>'`. `` |
| `sm/write-transition` | error | the source is a known set and a state `<s>` in it has no event in `on` whose target is the written state `<x>` | `` `<field>` goes from `<s>` to `<x>`, but no event of `<s>` leads there. `` | `` Add an event to `<s>.on` that points at `<x>` in <sidecar>, or guard this write with the state it belongs to. `` |
| `sm/source-unknown` | advice | the target is a state and the source is unknown | `` `<field>` is set to `'<x>'` with no guard that says which state it leaves. `` | `` Wrap the write in `if (this.<field> === '<from>')`, or make an earlier `if (this.<field> !== '<from>') return;` the last thing before it (no await between), so the transition can be checked. `` Writes from callbacks that run later (a timer's, an answer's, `after(300, () => …)`) are one finding per machine when there are two or more, key detail `later`: `` `<field>` is set from <n> callbacks that run later, and none says which state it leaves: line <l> (`'<x>'`), …`` (2026-12-11). Draft and prove still read them one by one. |
| `sm/target-unknown` | advice | the assigned value is not a string literal (or conditional of literals), or the operator is not `=`, or an update; the initializer is not a string literal | `` `<field>` is set to something that is not a state name the oracle can read. `` | `` Assign a string literal state name, one per branch, so the write can be checked. `` |

One `write-transition` per missing `(s, x)` pair, keyed `<rule>|<file>|<Owner.method>|<s>-><x>|<n>`; `write-state`
and the advice rules are keyed by `<x>` (or empty when there is no literal). The source is never widened to make a
pair pass and never narrowed to make one fail: `{a, b} → x` needs both `a.on` and `b.on` to reach `x`.

**Fail** (a cut of the fix panel's old `MOVES`/`#to` shape, written with the field form; the table declares
`resting.on.hold → holding` and `holding.on.release → resting` only):

```js
hold(g) {
  if (this.#phase !== 'resting') return;
  this.#held = g;
  this.#phase = 'holding';                 // from {resting}: resting → holding is in the table; clean
}
async take() {
  if (this.#phase !== 'holding') return;
  this.#phase = 'writing';                 // sm/write-transition: holding → writing is not in the table (writing is a state)
  await this.#host.applyAll(this.#held);
  this.#phase = 'resting';                 // sm/source-unknown (advice): the guard was before the await
}
close() { this.#phase = 'closd'; }         // sm/write-state: 'closd' is not a state
```

**Pass**: `take` after the table says `holding: { on: { take: 'writing' } }` and the code re-reads the phase after the
await (`if (this.#phase !== 'writing') return; this.#phase = 'resting'` with `writing.on.landed → resting`): the
source is `{writing}` again, from the guard after the await.

**What this form checks that `#send` checked, and what it does not**: every literal target is a state (as
`known-event` did for events); every known transition is in the table (as the `#send` lookup did at runtime); what
`#send` guaranteed by construction, that an unguarded write cannot happen, is here advice (`source-unknown`): the
code is not required to change, so the oracle names the places it cannot see rather than failing them.

### 13.5 Flag-combination form (advice only)

For owners whose state is a set of booleans (3.7's `mode-flags`, overlay #1 before `190efd1`) or nullable fields (the
old words editor's `#edit`), with no phase field to bind. `binding.flags` names the fields; each state's `is` names
the combination it is. **Every rule here is advice**: the flags are a projection, and an unknown flag makes any
combination possible, so nothing here can be exact enough to block.

**Rule `sm/flags-combination`** (advice). The same walk as 13.4, with one knowledge value per flag (*K: flag → set of
values, or unknown*); a flag's domain is `{true, false}` (boolean) or `{null, set}` (nullable), as the table declares
it (13.2). Tests: `this.<flag>` as a condition is true → `{true}`/`{set}`, false → `{false}`/`{null}`; `=== null` /
`!== null` / `=== true` / `=== false` and their `!==` mirrors give the single value or its complement in the two-value
domain; `!`, `&&`, `||` as 13.4. Writes: `this.<flag> = true|false` sets `{true}`/`{false}`; `= null`/`= undefined`
sets `{null}`; an object, array, `new`, function, template or string/number literal sets `{set}`; any other value
(an identifier, a call, a member) makes the flag unknown. Awaits, writing calls, loops and `try` as 13.4.

A **write group** is a maximal run of consecutive statements in one block each of which is an assignment (or a
sequence of assignments) to flags. After the group, K is compared with every state's `is`: a state **fits** when, for
every flag K knows, the state's value for it is in K's set. When no state fits, one finding at the group's first
statement (span: first to last):

`` After this write the flags are <flag = value, …>, a combination no state of `<id>` has. `` fix: `` Add the state this combination is to `states` in <sidecar> (with its `is`), or set the flag this write forgot. `` Key `sm/flags-combination|<file>|<Owner.method>|<flags written, sorted, comma-joined>|<n>`.

Also, once per machine, the declaration initializers: the flags' initial values (read as writes are) are compared with
`initial`'s `is`; when `initial` does not fit, the same rule at the first flag's initializer: `` The fields start as <flag = value, …>, which is not `<initial>`'s combination. ``

**Fail** (the six-flags cut of overlay #1, `test/fixtures/mode-flags/fixpanel-six-flags/before.js`, with a sidecar whose
states are `closed resting holding keeping writing undoing` and no `done`): `celebrate() { this.#done = true; this.#holding = false; … }` → `` After this write the flags are `#done = true`, `#holding = false`, a combination no state of `fix-panel-flags` has. `` **Pass**: the sidecar gains `done: { is: { "#on": true, "#holding": false, "#done": true, … } }`.

Limits, stated: a flag written through a local or a parameter (`this.#on = on`) is unknown, so a group that only
writes such values never reports; the group is judged at its end, so a transient combination inside it is not
reported; flags written in two different methods are two groups and are never combined; what another method did to
a flag before this one ran is unknown unless a test in this function re-reads it.

### 13.6 Everything else works the same

- **Queries**: `list`, `show`, `on`, `paths`, `gaps` answer for config-bound machines exactly as for in-file ones.
  `list`/`show` entries carry `form`, `code` (the code file) and, as before, `file`/`line`: for a config-bound machine
  `file` is the sidecar and `line` the line of its `id`; for an in-file machine `code` equals `file`. Graph findings
  (section 4) are reported in the sidecar, at the state's key.
- **`check`**: a whole-repo `check` covers every sidecar; `check <code file>` covers that file and the sidecars bound
  to it (their findings come too: a table error explains why a lint did not run); `check .state/machines/<id>.json`
  is a legal target (not in `include`, yet never `skipped`) that covers the sidecar and the code file it binds.
  `--hook` with a sidecar `file_path` behaves the same, so an agent editing a table gets the answer. The `files` list
  names what was asked for. Findings in a sidecar have the sidecar as `file`, so the baseline and the log work by the
  same keys; a `check` of a code file covers its sidecars for alignment (6.1).
- **`diff <ref>`**: sidecars at the ref (`git show <ref>:.state/machines/<id>.json`) are compared with the working
  tree's; `files…` may name sidecars or code files. A sidecar with table errors at either side counts as absent there,
  as build note 28 says for literals.
- **Cache** (7.3): a code file's entry is keyed by its contents **and** the texts of the sidecars bound to it and the
  mode, so editing a table misses the cache for its code file and nothing stale is served. The index maps an id to
  its code file; the fast path (`show`/`on`/`paths`) reads the sidecars (a handful of small files) and the one code file.
- **Baseline, log, keys**: unchanged. `machine-changed` lines name the sidecar for config-bound machines.
- **`sm/mode-flags`** (3.7) names the sidecar as the way out: in `config` mode its fix is `` Declare the states those
  flags encode in `.state/machines/<kebab-cased class>.json` with `binding.flags` (13.5), or bind one phase field there (13.4); the code need not change. ``; in `both` mode 3.7's fix is followed by `` Or declare it in `.state/machines/<kebab-cased class>.json` with no code change. ``; in `in-file` mode it is 3.7's text alone.
- **Determinism**: sidecars are read in sorted order; every answer keeps 5.3.

### 13.7 Tests (added to section 9)

`test/config.test.mjs`, fixtures under `test/fixtures/config/`. Each case is the real CLI on a temp root with a
`.state/machines/` directory:

| what | fixture | source |
|---|---|---|
| sidecar errors: every row of 13.3 | `config/sidecar/<rule>/` (one sidecar + a code file each) | constructed |
| `mode`: `in-file` refuses a sidecar, `config` refuses a literal and never says `#send`, `both` takes either, an id in both is `id-duplicate`, an unknown mode is `bad-config` | `config/mode/` | constructed |
| write-site: `write-state`, `write-initial`, `write-transition`, `source-unknown`, `target-unknown`; guards: `===` block, `!==` early return, `switch`, `&&`/`||` chains, after an await, a writing call; module owner | `config/writes/<name>/before.js` + sidecar, `after.js` | the fix panel's `MOVES`/`#to` shape (`190efd1`), the clean-up's `stop()`/`#read` (overlay #2), constructed |
| the old words editor, unedited, with a sidecar | `config/text-edit-old/text-edit.js` (cut of `190efd1^:overlay/src/text-edit.js`) + `.state/machines/text-edit.json` | overlay #3 |
| the old fix panel's flags, flag form | `config/fixpanel-flags/` (the six-flags cut) + two sidecars (without and with `done`) | overlay #1 |
| queries, `gaps`, `diff`, `--hook`, baseline on a config-bound machine; `--no-cache` byte-identical; editing the sidecar misses the cache | the text-edit sidecar root | |

## 14. Several machines per owner; function-scoped owners

Two limits layer 6 met in the engine (journey, chapter 6). `Session` in `src/session/engine.ts` carries two independent
machines, the analysis-worker lifecycle and the apply transaction, and 1.3's "two machines may not name the same owner"
fused them into one five-state product table. The Vite host's hold (`src/hosts/vite.ts`) keeps its state in `let`s
local to the `plumb()` factory, and 2.1 binds a class or the module's top level only, so nothing could bind it. This
section lifts both. Sections 1 to 13 stay as they are except where a line below names them.

### 14.1 Several machines on one owner

An owner holds any number of machines. Each is bound to its **own fields**: `field` (the field form and the in-file
form) or `flags` (the flag form), and, in the in-file form, its `send`. The flight `token` belongs to the **owner**,
not to a machine (1.2 already ties it to "the owner has any `await`": one owner, one token). 1.3's "Two machines may
not name the same owner" is replaced by: *two machines may not bind the same field*. `sm/machine-owner-duplicate` is
retired and never reported.

**Attribution.** A write to a field belongs to the machine that binds it (`field` or one of `flags`); a call of a send
belongs to the machine whose `send` it is; a method is a writing method of the machines whose fields its body writes
or whose sends it calls. A write to a field no machine binds is the owner's, as before.

**Per machine** (run once for each machine, over its own fields and send): `sm/single-writer` (writes to *its* field
outside *its* send), `sm/send-shape`/`sm/send-missing`, `sm/send-literal`/`sm/known-event` (calls of *its* send against
*its* events), 13.4 and 13.5. A call of machine A's send with an event only B knows is `known-event` on A.

**Per owner** (run once, however many machines): `sm/flight-check` (every owner-field write after an await, as 3.3;
a send or writing-method call is a write of the machine it belongs to), `sm/timer-handle`, `sm/pointer-pair`,
`sm/listener-pair`; `sm/mode-flags` is skipped for an owner with any machine. A finding's `machine` is the machine
that binds the written field (for a writing-method call, the first bound field it writes, sorted), else the owner's one
machine when it has exactly one, else `null`. Keys (6.2) do not carry the machine, so nothing about them changes.

**The token.** In-file machines on one owner name the same token, or default to the same one (build note 4: the
default follows the field's spelling, so `#a` and `#b` both default to `#flight`). Config-bound machines that name a
token must agree; one that names none shares the owner's. The `token-missing` advice (13.3) is reported once per
owner, at the first of its machines, only when none names a token. `flight-check` runs once, when the owner's token is
bound. `machine-token-missing` as an in-file error (1.5) is likewise once per owner, at the first machine.

**Declaration order**, for "first" and "later" here: in-file literals in source order, then sidecars by file name.

**Errors** (binding grade, build note 2): reported on the *later* machine, which is then not bound (no lint, as the old
owner-duplicate did); the earlier one keeps its binding. Both tables stay answerable.

| rule | when | message | fix |
|---|---|---|---|
| `sm/machine-field-shared` | a field or flag bound by two machines of one owner; or the owner's token is a field/flag of one of its machines | `` `<field>` is bound by `<other>` and `<id>`; a field holds one machine's state. `` | `` Bind each machine to its own field: one phase (or one set of flags) per concern. `` At the `field`/`flags` entry (the token: the `token` key, or `owner`/`binding` when defaulted) |
| `sm/machine-send-shared` | in-file: two machines of one owner with the same `send` (named or default) | `` `<send>` is the send of `<other>` and `<id>`; a send writes one machine's field. `` | `` Name a `send` for each machine (`#sendA`, `#sendB`); each looks up its own table. `` At the `send` key, or `owner` when defaulted |
| `sm/machine-token-differs` | two machines of one owner name (or default to) different tokens | `` `<owner>` has token `<a>` for `<other>` and `<b>` for `<id>`; an owner has one flight token. `` | `` Name the same `token` in both machines (or drop it from one to share the other's). `` At the `token` key, or `owner`/`binding` when defaulted |

`<owner>` is the owner's label: the class name, `module`, or `<function>()` (14.2).

**`list`/`show`**: unchanged in shape; an owner with two machines appears twice, once per id. The canonical JSON
(1.6, 13.2) is unchanged by 14.1.

### 14.2 Function-scoped owners

A new key, `function` (in-file: top level; sidecar: `binding.function`), names a function declared at the file's top
level: a `function` declaration, `export function`, `export default function NAME`, or `const`/`let NAME = <function or
arrow>` (exported or not). It goes with `owner: 'module'`: the function is a scope of the module, and `this` is not
involved. `function` with a class owner is `sm/machine-binding-shape` in either form, at the `function` key:
`` `function` goes with `owner: 'module'`; `<owner>` is a class. `` fix: `` Set `owner` to `'module'`, or bind the class
without `function`. ``

```json
{ "schema": 1, "id": "vite-hold",
  "binding": { "file": "src/hosts/vite.ts", "owner": "module", "function": "plumb", "flags": ["held"] }, … }
```

**Fields** are the `let`/`var` declarators that are **direct statements of the function's body** (any number of
declarators per statement; `let held: Held | undefined, hotServer …` gives two). Parameters and `const`s are not
fields (a `const` cannot change; a parameter is the caller's). **Methods** are every function nested in the owner that
has a name: `function NAME`, `const NAME = <fn>`, and an object literal's `NAME(…) {}` or `NAME: <fn>`. The writing-method
set (3.3, 13.4) and `send` lookup use them. Key scope (6.2): `<function>` for the owner function's own body,
`<function>.<name>` for a nested named function (an unnamed nested function takes the nearest enclosing named one).
The same naming (object-literal methods) now applies to module owners, whose scopes stay `module` and `module.<name>`.

**Shadowing, exactly.** An identifier `x` inside the owner function refers to the field `x` unless a scope between it
and the owner function declares `x`: a nested function's parameters, its own name (`const f = function x() {}`), a `var`
anywhere in it outside deeper functions, and a `let`/`const`/`class`/`function` that is a direct statement of its body; a
block's direct `let`/`const`/`class`/`function`; a `for`/`for…of`/`for…in` head's `let`/`const`; a `catch` clause's
parameter; a class expression's name inside its body. A shadowed `x` is another variable: not a write, not a test, not a
call. The same resolution now applies to **module owners**: 2.5's "a parameter or inner declaration shadows the name"
is made exact (a `let x` in an inner block shadows within that block only, not the whole function). An identifier
outside the owner function (another top-level `let held`) is never the field.

**Rules**: everything that applies to a module owner applies, with the function's body in place of the module's top
level: `sm/single-writer` (`x = …` outside `send`, including inside callbacks nested at any depth), `sm/send-shape`/
`sm/send-missing` (`send` is a nested named function), `sm/send-literal`/`sm/known-event`, `sm/flight-check` (every
nested function that is async or a then/catch/finally callback, and the owner's own body when it is async),
`sm/timer-handle`, 13.4's write-site walk (the owner's body is walked once like a function body, then each nested
function) and 13.5. `token` is a `let` of the function; `hasAsync` for the token advice reads the function.

**Errors**: `sm/machine-owner-missing` when no top-level function of that name exists: `` Owner `<function>()` is not
declared in this file. `` (sidecar: `…in <code file>.`), fix `` Put the machine in the function's file, or fix
`function`. `` (sidecar: `` Fix `binding.function` in <sidecar>, or `binding.file`. ``). A function with no `let`/`var`
still exists as an owner; what it lacks is the field: `sm/machine-field-missing` `` `<function>()` has no field
`<field>`. `` with fix `` Declare `let <field> = <NAME>.initial;` in `<function>()`. `` (sidecar: as 13.3). Every message
that names the owner uses the label `<function>()`.

**Canonical JSON** (1.6, 13.2) gains `function` (the name, or `null`) after `owner`; `list`/`show` carry it. Every hash
moves once (as build note 45): the first `check`/`list` logs one `machine-changed` per machine.

### 14.3 Tests (added to section 9)

`test/owners.test.mjs`, fixtures under `test/fixtures/owners/`:

| what | fixture | source |
|---|---|---|
| two sidecars on `Session`: the worker lifecycle (`lost`, `starting`, `closed`) and the transaction (`transaction`); clean but for one token advice; a third sidecar binding `transaction` again is `field-shared` and unbound; `list` shows both with `owner: Session`; writing-method attribution; `--no-cache` byte-identical | `owners/engine-split/engine.ts` + `engine-worker.json`, `engine-transaction.json`, `engine-dup.json` | engine #2, #4, cut from `engine.ts` at plumb `b403f96` |
| two in-file machines on one class with `#sendA`/`#sendB`: clean; a write of A's field by `#sendB` is `single-writer` on A; `#sendA('x')` with B's event is `known-event` on A; a flight-check write after an await names the right machine; variants: same field (`field-shared`), both default `#send` (`send-shared`), tokens `#run` vs default (`token-differs`) | `owners/two-in-file/{clean,shared-field,shared-send,token-differs}.js` | constructed |
| the Vite hold as a function-scoped sidecar on `plumb()`'s `held`: binds, token advice only, `list` shows `function: plumb`, `paths vite-hold holding`; against a copy whose `plumb` has no `let held` the binding fails with `` `plumb()` has no field `held` `` | `owners/vite-hold/vite.ts` + `vite-hold.json` | engine #4, cut from `vite.ts` |
| the in-file form on a function owner: `send` as a nested function; a write outside it in a nested callback is `single-writer` with scope `plumb.releaseHeld`; a parameter named like the field, a `let` in an inner block, a `catch` param and an inner `function` named like it are not writes; a top-level `let` of the same name outside the function is not the field; an async nested function writing after an await with no guard is `flight-check`; `function` with a class owner is `binding-shape` | `owners/function-in-file/{before,after}.js`, `class-owner.js` | constructed |

## Build notes (layers 1 and 2, 2026-11-07)

Choices made where the spec was ambiguous or met real code. Each keeps the spec's intent; none is silent.

1. **`check` arrived in layer 1**, with format, graph and `sm/parse` findings, `files`/`skipped`/`summary`/`suppressed`,
   `--baseline <path>` (read only), `--staged` and `--changed-since`; layer 2 added the lint rules. The format and
   graph tests assert through the finding schema, which needed `check`. `--hook` and `baseline write` stay in layer 5.
2. **Two grades of format error.** Table errors (grammar, keys, names, targets, flights, final) make a machine
   invalid: not in `list.machines`, `show`/`on`/`paths` answer `unknown-machine`, no graph or lint. Binding errors
   (`owner-missing`, `owner-duplicate`, `field-missing`, `token-missing`, `id-duplicate`) leave the table answerable,
   so an agent can still ask `on`/`paths`; `owner-missing`, `field-missing` and `owner-duplicate` switch lint off for
   that owner, `token-missing` does not. `list.invalid` lists every file with any format finding, so a file can appear
   in both lists.
3. **`machine-id-duplicate`** is reported by whole-repo `check` and `list` only (a single-file `check` cannot see the
   other file); both machines leave `list.machines` while the id is ambiguous.
4. **Default `send` and `token` follow the field's spelling**: `field: '#phase'` → `#send`/`#flight`;
   `field: 'worker'` (TS `private`, JS public) → `send`/`flight`; module owners → `send`/`flight`. Section 2.4's own
   example (`private send`, no `send` key) needs this; 1.2's flat default of `#send` would reject it.
5. **`machine-not-literal` for a literal of the wrong shape** fills `<kind>` with the shape and what the key takes:
   "an array (`id` takes a string) is not allowed." A number, identifier, call, template, function, spread, computed
   key or `null` is named plainly.
6. **`machine-key-missing`** covers `id`, `owner`, `field`, `initial`, `states` and an empty `states`. A state's
   `flight` with no `flights` entry is `machine-flight-unknown`; a missing token is `machine-token-missing`; an
   `ifLeft` with an unknown value is `machine-flight-undecided`. Never two findings for one gap.
7. **Positions**: `machine-not-exported` at the tagged statement; `machine-token-missing` at the `owner` value;
   `send-missing` at the class name (module: the machine's `send` key, else its `id`); `send-shape` at the send
   method's key; graph findings at the state's key; `single-writer` on the initializer at the initializer.
   `line` in `list`/`show` is the `export` statement's line.
8. **`single-writer` fix text** fills `<event>` with the assigned string literal when there is one
   (`this.#state = 'idle'` → "Call `this.#send('idle')` instead…"), else the word `event`.
9. **`flight-check`**: a `send` call after an await reads "`#send` (which writes `#phase`) is called after an await…",
   the writing-method form, since `send` is one. Only the function's own body counts (spec: "in the same function
   body"): a nested function is never after the enclosing function's awaits; nested async functions and
   then/catch/finally callbacks are analysed on their own. Only `!==`/`===` are token tests. A captured id is taken
   from the function and every enclosing function, at any position.
10. **`check <files>`** resolves names against the cwd (as every CLI does) and reports them repo-relative; a name
    outside `include`, or not a file, goes to `skipped`.
11. **`@machine` must be a block comment** right before the statement (whitespace only between); a `//` comment or a
    comment before a class member is not a tag.
12. **Graph**: the initial state is its own way home (a path of length 0); `no-way-home` is checked only on states
    with a non-empty `on` (an empty one is `dead-end` already).
13. **Tests**: `e2e/sm-helpers.mjs` holds the temp-root and spawn helper (not a test file; nothing from `tools/sm`
    is imported). `flight-check/engine-traced.ts` is the pair `flight-check/engine-traced/before.ts`/`after.ts`;
    `send-shape/canonical-ts` and `flight-check/capture-in-parent` are `after.*` alone (must pass);
    `send-shape/missing` was added for `sm/send-missing`. Exit 3 is proven with an unreadable (mode 000) file.
    `sm/parse` findings carry scope `module` and an empty detail.
14. **Bench**: `hyperfine` is not installed; `node tools/sm/bench/cli.mjs --runs 20` spawns each command 20 times
    after 2 warm-ups and prints min/median/max. Layer 1 and 2 medians: Node start-up 31 ms; `sm on` 53 ms;
    `sm check` on one file 50–70 ms; whole repo (253 files) 417 ms with no cache.

## Build notes (layer 3, 2026-11-07)

The three hand-converted owners now declare their tables (`fix-panel`, 6 states; `text-edit`, 5; `cleanup`, 9), with
`#send` as the only writer and the flight token as 2.3 says. A refactor: nothing the person sees changes. Where the
code and the spec disagreed, the code's behaviour won and the table says what the code does.

15. **`flight-check`'s "after" test was wider than 3.3's definition.** It took `a.end <= w.end`, which also matches a
    write *inside* the await (`await this.#read()`: the call is the await's operand and runs before the function
    suspends). Now: A ends before W starts, or A sits inside W. Fixture `flight-check/await-call` (must pass). The
    rule stays positional: an `if` with an await in each branch reports the second branch's writes as after the first
    branch's await (`#undo` in `cleanup.js` now puts both reads under one `await (i ? … : …)`). Not changed; noted.
16. **The fix panel's token guard is vacuous, by the spec's own table.** 1.1 declares `closed.on.openWriting`, so the
    token must survive `close` (show(true) reads its kind); the table forbids a second flight, so nothing ever replaces
    it; and the canonical left branch (2.3) writes nothing, so it could not clear a token nobody else clears. Hence the
    guard is there (the rule's shape, and what a future second flight would hit) and "closed while it ran" is decided
    by the phase after it (`mine`), where the `handOff` lives. 11's risk note ("`mine` must become a token guard; the
    behaviour is the same") does not hold for an owner whose flight state can be re-entered; the spec should say that
    an owner with an `open<Flight>` event decides `ifLeft` by phase after the token guard.
17. **Fix panel table against 1.1's example**: `keeping` also takes `take` (Enter with the why field unfocused wrote
    the fix before the table; kept, and now visible: a bug to fix on its own) and `hold` (the ‹ › buttons); `escape`
    in `keeping` goes to `resting` (the panel's own Esc path is `release`; the field's Esc is `closeKeep` → holding);
    `resting`, `writing` and `undoing` *ignore* `escape`, because there Esc is Blueprint's, which closes the panel
    (`close`); `undoing` lands by `landedResting`/`landedHolding`/`landedKeeping` (back where it was, as
    `docs/state-machines/fixpanel-spec.md` says); `cancel` is `['escape', 'close']`: the panel has no destroy, so no
    `unmount` exists to declare.
18. **Fix panel, two non-phase writes after an await**: the text card's `write` callback kept the step's group in
    `#textGroup` for `said`; it is the card's bookkeeping, now a constructor closure. `#readFromCode`'s `.finally`
    redraw is skipped when a write or undo started meanwhile (its landing redraws).
19. **Words editor**: events `cancel` (Esc, and Enter with the words unchanged) and `unmount`; `destroy()` sends
    `unmount` and clears the token, so a lookup or a write still out lands on no one. A write that lands after destroy
    still reaches `host.wrote` (`ifLeft: 'handOff'`); before, it also re-ran `#end()` on a destroyed editor. `#end()`
    no longer writes the phase; each caller sends its event.
20. **Clean-up**: `no-census` is `noCensus` (name rule); `resume()` is sync and hands the writing case to
    `#resumeWriting`, with `#resumeDone`/`#resumeRead` shared, so the guard and the writes share one block; `#play`
    captures the run (a later move settles the show itself); `done.on.failed → error` (an undo refused, or a lost
    answer after the page heard the apply) and `ready|nothing.on.finished → done` (the last pass skipped).
21. **Not proven here**: the three browser proofs (`blueprint` "Esc while a fix", `text-edit` "being saved", `cleanup`
    "Esc during the show") were not run; the laptop had under 1 GB free with swap in use. `sm check` on the three
    files is clean, `sm paths fix-panel keeping` answers, and `e2e/sm-*.test.mjs` (51) pass.

## Build notes (layer 4, 2026-11-07)

The remaining rules, `diff`, the log, the cache and the index. The tool now lives in its own repo (`src/`, `test/`,
`test/fixtures/`, `docs/spec.md`); the paths above (`tools/sm`, `e2e/`) map onto those.

22. **The cache entry carries a `lint` flag**: `{ findings, hash, lint, machines }`. A `check` entry serves every command
    (callers filter by rule: `list` keeps format and parse findings, `gaps` keeps `sm/graph-*`, so `gaps` no longer
    re-parses); a query entry is a miss for `check`. An entry that will not parse is a miss and is overwritten, not
    exit 3 ("nothing in the cache is needed for correctness" wins over 5's "unreadable cache"). The index entry is
    `{ entry, file, hash }`: `entry` names the cache file, so `machine-changed` can read the old table for its detail.
    A whole-repo `check`/`list` replaces the index; a one-file run touches only the ids in that file. The fast path
    (`show`/`on`/`paths`) trusts the index for the file and the contents hash for the entry; a moved file is a miss
    that falls back to the scan and the index learns the new place.
23. **`timer-handle` and the arrow wrapper.** 3.6 excludes "arrow expression body" yet names `const fold = () =>
    setTimeout(…)` (overlay #1 risk 2) as the Fail. Resolved by where the handle goes: an arrow whose expression body is
    a timer call, bound to a local, is reported when some call of that local is itself an expression statement
    (`fold();`: the handle dies there); `return fold()` alone is a return value and is not. The sleep idiom passes
    because `new Promise((r) => setTimeout(r, ms))` is an argument, never a statement. `globalThis.requestAnimationFrame`
    counts like `window.`. The fix fills `<name>` with the method (`this.#celebrateTimer`; `#` when the phase field is
    private; `<name>Timer` for modules) and `cancelAnimationFrame` for a frame. Nested callbacks inside the owner are
    walked too (overlay #12's inner timer sits in the outer timer's callback). The rule walks every function in the
    owner regardless of `this`.
24. **`listener-pair` details.** The key's scope is the method (`History.constructor`), since the detail already names
    the handler; an inline handler's detail is `<ev>:(anonymous)` and its fix says `handler`; a bare call's target is
    reported as `window`; a member-chain handler (`this.#unhint`) pairs by text with any removal of the same chain;
    any other handler expression (`fn.bind(this)`, a call) is not matched. `{ signal }` is exempt whether shorthand or
    `signal: x`. On the corpus the rule also reports `craft-record.js` (anonymous window handlers) and `gravity.js`
    (`visibilitychange`), both real.
25. **Owners without a machine** (3.4, 3.5, 3.7) are every top-level class and the module, which is the file minus
    those classes. `pointer-pair` matches the three literals on any target and is keyed `Owner`/`module`; a finding's
    `machine` is the owner's machine id when it has one, else null.
26. **`mode-flags`**: `<names>` in declaration order; `<m>` is the number of distinct members writing any qualifying
    flag (the constructor counts); a read is one inside an `if`/`?:`/`&&`/`||`/loop test. Cut from overlay #1 before
    `190efd1`, only three of the six flags are written from three or more methods, so the fixture's message says 3.
27. **The log.** A drift's `detail` is the finding's message. An aligned line carries `rule` and `file` from the key,
    `line` and `machine` null, `detail` empty, and `resolves`. A key a `--baseline` now suppresses is "not reported",
    so it aligns (debt accepted is debt closed on the drift side). `cache clear` logs nothing. `machine-changed`'s
    detail reads `+state parked; +transition resting.park → parked; -transition resting.undo → undoing` (then
    `±ignores`, `±cancel`, `±flight`, `flight f drop → handOff`), or `table changed (<hash> → <hash>)` when the old
    entry is gone. Rotation renames the file that passed 5 MB whole; the next write starts the new one. Every line has
    the same keys (`seq at kind rule file line machine key detail`), null where a kind has nothing to say.
28. **`diff`**: `flights.changed` is `[{ from, name, to }]`; a machine whose other fields moved (`initial`, `field`,
    `send`…) still reads `changed` with empty lists; a ref-side machine with format errors has no table and counts as
    absent; the ref side's analysis goes through the contents-keyed cache; `diff` with no ref is `bad-ref`. The log's
    `asked` line names no machine for `diff`.
29. **Bench, layer 4** (`npm run bench -- --root <corpus>`; the corpus's config and included files are mirrored into a
    temp root, so the worktree is never written to; 20 runs after 2 warm-ups, medians): Node start-up 30.9 ms;
    `sm on` 44.1; `sm check` on the fixture 45.1; on the 257-file, 49k-line corpus: `list` 62.1, `check` on
    `src/session/engine.ts` 47.4 warm / 90.2 `--no-cache`, whole repo 683.6 cold (cache removed before each run),
    77.2 warm, 641.1 `--no-cache`. The `--no-cache` whole-repo figure rose from layer 2's 417 ms: the owner rules now
    walk every class in every file. Under the 2 s budget with room; not tuned.

## Build notes (layer 5, 2026-11-07)

The loop: `check --hook`, the baseline, and plumb's wiring (`.claude/settings.json`, CI, `CLAUDE.md`, the first
baseline). Tests: `test/loop.test.mjs`, which pipes PostToolUse JSON into the real CLI.

30. **The hook contract**, from code.claude.com/docs/en/hooks ("Exit codes"; "PostToolUse"): exit 0 is success and
    stdout is never shown; exit 2 for PostToolUse "shows stderr to Claude; the tool already ran" (it cannot block, the edit
    stands); any other exit is a non-blocking error whose notice "carries the first line of your stderr". So findings go
    to stderr as the full `check` JSON with exit 2 (8.1), and a failure to run (no config, a broken baseline, an internal
    error) is **one line** of error JSON on stderr with exit 1, never 2 (an oracle that could not run must not read as a
    finding) and never 3. Input per the docs: `tool_input.file_path`, absolute for the file tools (`Edit`, `Write`,
    `MultiEdit` all carry it). Input that is not JSON, names no file, or names a file outside `include` or outside the
    repo is silence with exit 0; `--staged`/`--changed-since` do not apply in hook mode. A hook run is a real `check`:
    the log opens and aligns its drifts.
31. **The baseline applies by default.** 5.1 made `--baseline <path>` opt-in; 8.3 says `check`'s JSON "is the fix list",
    which holds only with the accepted debt removed, and 8.1 already applied it silently for the hook. Now every `check`
    applies `.state/baseline.json` when it exists, `--baseline <path>` names another, `--no-baseline` shows everything,
    and the answer carries `baseline` (the path, or null). 8.2's explicit flag in CI is the same answer. A baseline that
    is not valid JSON or has no `keys` is `bad-flag`, exit 2, never silently ignored.
32. **`baseline write`** keeps error-level keys only (advice never blocks, so it is never debt). The first write needs no
    `--allow-growth` (there is no file to grow; the commit shows the list). Growth is refused with exit 1 and `new`
    (5.1); success prints `added`, `removed`, `count` and `path`. Its analysis runs with the log off: it is bookkeeping,
    not a check, so accepting 20 keys does not open 20 drifts that the next check would close (note 27). `baseline show`
    prints the file's keys with `command` and `path`; no file is the usage code `no-baseline`.
33. **Real paths.** macOS's `tmpdir` is a symlink (`/var` → `/private/var`), and Node's `cwd` is the real path, so a
    hook's absolute `file_path` under the symlinked root fell outside `include` and the hook was silent. `relPath` now
    compares directories by real path (the file's own name is kept, so a symlinked file still reports its own path).
34. **plumb's wiring.** The hook is `.claude/hooks/sm-check.sh`, run from `.claude/settings.json` in the docs' shell form
    with the quoted `"$CLAUDE_PROJECT_DIR"` (the exec form with `args` is newer; shell form runs on every version). The
    script finds the oracle at `<git common dir>/../../sm` (so every worktree of plumb, linked or under
    `.claude/worktrees/`, reaches the sibling checkout), then `$CLAUDE_PROJECT_DIR/../sm`, and passes
    `--root "$CLAUDE_PROJECT_DIR"`: 11's "the hook passes nothing and relies on the cwd" is overturned, because a
    worktree without its own `.state/config.json` would walk up to the main checkout's and check the wrong files, and
    the docs say handlers run in the session's current directory, not the project root. No oracle beside plumb is a
    one-line `no-oracle` notice, exit 1.
35. **CI and pre-commit.** `.github/workflows/ci.yml` gets one step after `typecheck`: the oracle repo is private, so it
    clones with an `ORACLE_TOKEN` secret the owner must add; without it the step prints a notice and passes. Not run in
    CI yet (nothing was pushed). plumb has no git-hook manager (no `.husky`, lefthook, simple-git-hooks, or
    `core.hooksPath`), so no pre-commit step was added and 8.2's `scripts/pre-commit.mjs` stays unbuilt.
36. **plumb's first baseline**: 20 keys over 257 files: `timer-handle` 12 (cleanup 2, fixpanel 8, text-edit 2),
    `listener-pair` 7 (craft-record 2, elementcard 2, gravity 1, history 2), `pointer-pair` 1 (scrub). plumb had no
    `CLAUDE.md`; one was created holding 8.3's State section alone.
37. **Not proven here**: one real edit in a live Claude Code session (the owner's to try); the CI step on GitHub.

## Build notes (the config-bound layer, section 13; 2026-11-07. Commit `73cfd2f` called it "layer 6"; §10's layer 6 is the engine owners, built after it as a sidecar in plumb)

Section 13 built: `src/sidecar.mjs` (the sidecar reader), `src/writes.mjs` (13.4 and 13.5), `src/collect.mjs` (one pass over
code files with their sidecars, shared by `check` and the queries); `machine.mjs` reads both forms through one `readTable`.
Tests: `test/config.test.mjs` (36), fixtures under `test/fixtures/config/`.

38. **A sidecar is read twice, on purpose.** `JSON.parse` first, so anything JSON refuses (a comment, a trailing comma, a
    single quote) is `sm/parse` even though oxc would accept it; then oxc on `(` + text + `)` for positions, every node's
    offsets shifted back by one. The same `readTable` then reads the literal; the only differences are the key lists
    (`binding` and `schema` in, `owner`/`field`/`token`/`send` out, `is` per state) and the fix texts, which name the
    sidecar.
39. **The token advice sits at the `binding` key**, not at `owner`, and `tokenOk` (bound and declared) gates `flight-check`
    alone; a missing token never switches the write rules off.
40. **Knowledge** is a map from variable to a set of values; an absent variable is unknown. Meet (both hold) intersects,
    and an empty intersection is dead code, which knows nothing, so the variable is dropped rather than kept empty; join
    (either holds) unions and drops a variable unknown on either side. In the flag form `== null` / `!= null` count like
    the strict forms and the identifier `undefined` reads as `null`, because that is how such code is written; the field
    form takes `===`/`!==` with a string literal only.
41. **Where knowledge is given up**: after a `switch`, a loop or a `try` that contains an effect (a write to the variable,
    an await, a call of a method that writes it) K is unknown; `break` and `continue` end a clause or body like `return`
    does; the `else` of `=== 's'` and the body of `!== 's'` know nothing (no complements in the field form, by the spec's
    "never guess"; the two-value flag domains are the exception, where the complement is the other value).
42. **Flag groups** are judged once, at their end, and only when K knows at least one flag; a group whose values are all
    non-literal is never judged. The key's detail is the written flags, sorted and comma-joined, so a group that grows by
    one flag opens a new key (accepted: the group changed).
43. **`list.invalid` holds error-level format findings only.** Build note 2 said "any format finding"; the config-bound
    token note is advice (13.3) and must not make a sidecar read as invalid. `list`/`show` carry `form` and `code`; a
    sidecar's `line` is its `id` key's line; `show.flags` is `[]` and `states[].is` is `null` outside the flag form.
44. **Targets and the index.** The index maps an id to its *code* file (analysing it with its sidecars yields the
    machine), so the fast path loads the sidecars (a few small files) and one code file. `check <sidecar>` resolves to
    the code file it binds and the answer's `files` echoes the targets as named; a whole-repo `files` lists the sidecar
    paths too (the bench's mirror copies them). A sidecar given as a target that does not exist is `skipped`.
45. **Cache and hashes.** The cache key adds the mode and the texts of the bound sidecars; the package version is 0.2.0 so
    every old entry misses. The canonical JSON of in-file machines gained `form`, `flags` and `is` (13.2), so every hash
    moved: the first `check`/`list` after the upgrade logs one `machine-changed` line per machine, with the diff summary
    empty of states and transitions (`table changed (<hash> → <hash>)` where the old entry is gone).
46. **Corpus proof.** The real worktree (read only): `check --no-baseline --no-cache` → error 20, the same key set as
    `.state/baseline.json`; with the baseline → 0, suppressed 20. A temporary copy with two sidecars (`blueprint`,
    field form on `Blueprint.#state`; `api-batcher`, flag form on the module's `let batched`) binds both; it adds two real
    `timer-handle` errors in `blueprint.js` (an owner with a machine now, so 3.6 applies to it), the token advice for
    both, and `target-unknown` for `#set(state)` (a non-literal write). Timings (`npm run bench -- --root <copy>`, medians
    of 20 after 2 warm-ups; the machine was under load average 16, and the Node start-up floor read 51.1 ms against 30.9
    in build note 29): `sm on` 70.6; `sm check` fixture 67.3; corpus (259 files incl. 2 sidecars, 49,116 lines): `list`
    126.9; `check src/session/engine.ts` 104.6 warm / 161.7 `--no-cache`; whole repo 1137.9 cold, 97.5 warm, 736.9
    `--no-cache`. Under the 2 s budget; the `--no-cache` figure rose with the floor, not with the sidecars (two small
    files).
47. **Not proven here**: a live hook edit of a sidecar in a Claude Code session; sidecars for plumb's unconverted owners
    (the two above were a bench artifact, not committed); a real-bug fixture for the flag form on a module owner.

## Build notes (section 14, 2026-11-07)

Several machines per owner and function-scoped owners, built from the two limits layer 6 found. `src/scope.mjs` (the
shadow resolver) is new; `machine.mjs` binds an owner's machines as a group (`bindGroup`); `lint.mjs` runs on an owner's
group with per-machine sub-contexts. Tests: `test/owners.test.mjs` (5), fixtures under `test/fixtures/owners/`; the
format fixture `owner-duplicate` became `field-shared`, with `send-shared` and `token-differs` beside it (their `after.js`
is one class with two clean machines).

48. **Owner groups.** Machines are bound one by one (`bind`: owner found, fields exist), then per owner (`bindGroup`): a
    field already claimed, a send already taken, a token that differs, each refuse the later machine (`m.bound = false`),
    and the token check moves out of `bind`. The group key is the owner name, or `module:<function>` for a function
    owner; a function-scoped machine is not the module's. `tokenOk` is set on every machine of the group alike.
49. **Lint runs per owner.** `analyze.mjs` groups bound machines by their owner's AST node and `lintFindings` takes the
    group: `writingMethods` knows every send (a call of `#sendB` writes `#glow`), `flightCheck` and `timerHandle` run
    once, and each machine's own rules run under `forMachine(ctx, m)`. Owner-level findings carry `machineFor(field)`:
    the binder of the written field, else the owner's one machine, else null; `ownerFindings` (pointer-pair,
    listener-pair, mode-flags) use the same one-or-null rule and skip `mode-flags` for any owner with a machine.
50. **Shadowing is a pre-pass, not a name set.** `shadowedIdentifiers(owner, names)` walks the owner once and marks each
    identifier that some scope strictly inside the owner (a nested function's params, name, `var`s and direct
    declarations; a block's direct `let`/`const`/`class`/`function`; a `for` head; a `catch` param; a class expression's
    name) declares; the owner's own body is skipped (`p === owner.body`), since that is where the fields live. Both
    `lint.mjs` and `writes.mjs` consult the set through `fieldOf`/`varOf`; the old `declared()`/`ctx.shadow` (function-
    granular, over-approximate) are gone. Classes get an empty set (`this.#x` is never shadowed).
51. **Function owners** are found at the top level only (`function f`, `export function f`, `export default function f`,
    `const f = …`); their fields are the `let`/`var` declarators that are direct statements of the body; their methods are
    `namedFunctions(fn)`: every nested function with a name, object-literal methods included, first of a name wins. The
    same `namedFunctions` now serves module owners, so a module's nested `const x = () => { mode = … }` is a writing
    method called by `x()`. `scopeOf` prefixes with the function's name and skips the owner node itself; the owner's own
    body is analysed once by `writes.mjs` like any function body, and by `flightCheck` when the function is `async`.
52. **Labels.** `ownerLabel(t)` is `plumb()` for a function owner, else the owner name; every message that names the
    owner uses it (`` `plumb()` has no field `held` ``). `sm/machine-owner-missing` for a function sits at the `function`
    key with the label as detail.
53. **Version 0.3.0.** The canonical JSON gained `function`, so every hash moved and every cache entry must miss; the
    version is in the cache key, so a bump is the one honest way (a stale `list` on plumb printed `function: undefined`
    from 0.2.0 entries before the bump). One `machine-changed` line per machine on the first run, as note 45.
54. **plumb** (`plumb-wt-sm`, branch `state-oracle`): `engine-session` split into `engine-worker` (`lost`, `starting`,
    `closed`; 4 states) and `engine-transaction` (`transaction`; `idle`, `applying`, with `applying.on.apply →
    applying`, the overlap the engine allows, as a row); `vite-hold` on `plumb()`'s `held` (`idle`, `holding`; `cancel:
    [relinquish]`). `check`: 0 errors, 2 advice (one token note per owner), 20 suppressed, exit 0; `gaps`: none;
    `--no-baseline --no-cache`: the 20 baseline keys exactly. Timing (`/usr/bin/time`, one run each, load average ~6):
    `check src/session/engine.ts` 0.06 s warm / 0.17 s `--no-cache`; `src/hosts/vite.ts` 0.05 / 0.07; whole repo 0.08
    warm. Cached, `--no-cache` and cached-again outputs byte-identical. Controls on temp copies of the real files:
    `let held` hoisted out of `plumb()` → `` `plumb()` has no field `held` `` (the function scope is real); `close()`
    also setting `lost` → `flags-combination` on `engine-worker` at `engine.ts:1848` (the walk happens); `close()` also
    setting `transaction = true` → **nothing**, where chapter 6's product table reported it: a one-flag table fits any
    value of its flag, so the split trades the cross-concern combination check for two honest tables. Recorded in
    plumb's `docs/state-machines/engine-findings.md`.
55. **Not proven here**: the e2e sanity runs (`worker-crash`, `apply-all-*`) and a live hook edit; a function owner whose
    body is an arrow expression (`const f = () => ({ … })`) has no `let`, so it cannot be an owner, which is right but
    untested; `var` hoisting from a nested block of the owner function is not a field (spec 14.2 says direct statements).

## 15. `sm prove`: the tables, model-checked by everystate (2026-11-29)

A table says which event moves which state. It cannot say what happens to an answer still in the air when its state
is left: the guard of 2.3 passes whenever the token was not changed, and the table then decides. `sm prove` checks
that question over every order of events, with everystate (`npm` package `everystate`, a TLA+ checker with TLC's
output, no Java), a dependency of sm.

### 15.1 What is modelled

For each canonical machine with at least one `flight` (others are `skipped`), `.state/models/Sm<Id>.tla` and `.cfg`
are written (generated; never edited; `.state/models/` is not committed):

- `state`, `run` (the token as a counter), `air` (answers in the air: `<<flight, run>>`), `last` (the step taken).
- **Push(e)**: any event out of a state with no flight, and every cancel event, in any state that handles it.
- Entering a flight state starts its flight: a new `run` (when the machine has a token) and its answer in the air. An
  event in **Bumps** also changes `run`.
- **Land(p, e)**: an answer lands at any later moment with an event its flight may send. When `p.run = run` and the
  current state handles `e`, the table moves; otherwise it is dropped. A move from any state but the flight's own is
  a **stale** step.
- Invariants `TypeOK` and `NoStaleMove == last.kind # "stale"`; `CONSTRAINT run <= MaxRun` (3); no deadlock check.

### 15.2 What is read from the code

From the owner (class methods, or the module's top-level functions), one call level deep:

- **answers**: events sent by `send` after an await point in the same function, or inside a `.then`/`.catch`/
  `.finally` callback, or sent by a method called after one. A conditional argument (`a ? 'x' : 'y'`) gives both.
  An answer of flight `f` is such an event out of `f`'s state, cancel events excepted. When the code cannot be read,
  every non-cancel event out of the flight state is taken as its answer.
- **bumps**: events sent by a function that also writes the token (`++this.#run`, `this.#flight = {}`), or calls one
  that does. This over-approximates: a send before the token write counts too.

### 15.3 Output and the check

`sm prove [ids…]`: the output is section 16.5's (it replaced this section's first shape, and the hand-written modules
in `.state/promises/`, on 2026-11-29: a `tla` promise, 16.1, says the same in one line of the table).

`sm check` runs the same for the machines of the files it checks: **`sm/stale-answer`** (error), at the machine's line.
Message: `` A late answer can move `<id>` from a state it does not belong to: <story>. `` Fix (token):
`` Change `<token>` where the code sends what leaves `<state>` (<events>), so its answer no longer passes the guard; or stop the state it landed in from handling that event. ``
(no token): `` Give `<id>` a token (`token` in its table) captured before the await and checked after it, and change it when `<state>` is left. ``
`--no-prove` skips it.

**Fail** `test/fixtures/implicit/upload/racy.js`: cancel keeps the token; `send`, `cancel`, `resume`, and the old
`sent` lands in `done`. **Pass** `after.js`. On plumb: clean-up (165 states), the fix panel (140), the words editor
(47) pass. With `Bumps == {}` clean-up fails (`read`, `stop`, `resumeDone`, the read's `failed` moves `done` to
`error`); the other two still pass, since their answers are handled only in their own states.

**Limits**: one machine at a time (no two machines composed); the model trusts that the guard of 2.3 is in place,
which `sm/flight-check` checks; bumps over-approximate, so a pass can miss a send made before its token write.

### 15.4 Queues, brackets and dead ends (2026-11-29)

`sm/flight-check` (3.3) asks for a token check after every await. An owner that runs its work one operation at a time
(plumb's engine: a promise queue inside, and a host that sends one call at a time) needs none inside that queue, and
asking for one there is ceremony at best: in a `finally` that ends a transaction it would be harm. A table beside the
code (13.2) says so:

| key | value | meaning |
|---|---|---|
| `binding.queue` | array of names | owner methods whose function arguments run one at a time (`this.serialize(async () => …)`), or promise-chain fields whose `.then` callbacks do (`queue = queue.then(…)`); a module owner names its functions |
| `binding.serialCalls` | boolean | the owner's host calls its public methods one at a time (plumb's coordinator) |

Queued code: a queue callback and any function inside it; the own body of a method every call of which is queued code
(followed through the owner's calls to a fixpoint; with `serialCalls`, a public method the owner never calls from code
that is not queued). A callback written inside a queued method (a timer's, a `.then`'s) is not queued: it runs later,
on its own. Calls of a queue method are not writes. Two more refinements apply to every owner:

- **A counter bracket.** A field raised (`++`, `+=`) before a `try` and lowered (`--`, `-=`) in its `finally` ends right
  in any order, so the lowering is not a finding. A value saved and put back (`this.tag = previous`) is not a bracket:
  overlapping calls put it back in the wrong order (fixture `flight-check/engine-traced`).
- **A dead end.** An await inside a block that always returns or throws (its last statement, nothing breaking or
  continuing out of it) precedes no write after that block, except a write in the `finally` of a `try` around it.

Fixture `test/fixtures/queue/store`: a queued save, a counter bracket and a timer's write; only the timer's write is a
finding. On plumb: the engine's session went from 79 findings (a token bound, nothing queued) to 3 timer paths, then 11
once a callback inside a queued method stopped counting as queued, all guarded or declared; the worker from 41 to 0
once its message queue had one entry point.

## 16. Promises and systems (2026-11-29)

Section 15 checks one thing every table gets for free: a late answer never moves a state it does not belong to. The
bugs found in plumb were mostly other promises: an Undo never lost, one write at a time, nothing waiting forever, two
parts never writing the same files at once. A table says them (16.1); a system puts tables together and says what holds
across them (16.3); everystate checks each over every order of events (16.4), and a broken one is a finding at the line
that promised it, with the steps that break it (16.5).

### 16.1 Promises

A `promises` key in a table (in the file or a sidecar): name → one promise. Names are lower camel, said the way a
person would (`writeTaken`, `oneWriterAtATime`). Each promise says one kind, and may say `why` (shown with every
verdict, and in the finding when it breaks):

| kind | value | holds when |
|---|---|---|
| `answered` | a flight | an answer of the flight that is still current is always taken by the state it lands in, or declined there on purpose (the state lists it in `ignores`), or handed over (`checksPhase`, 16.2). Breaks on an answer that is lost |
| `oneAtATime` | a flight | at most one answer of the flight that can still land is in the air |
| `settles` | a state, or a list | every visit to these states ends once their answers come back; with the flight's `timeout`, also when an answer never comes. Only states with a flight |
| `never` | two or more `machine.state` | these states are never held at once. A system's promise only (a table has one machine) |
| `tla` | a TLA+ expression | it holds in every reachable state. Names: `st.<machine>` (its state), `run.<machine>`, `air`, `last` (16.4); a machine id's dashes are underscores |

```js
promises: {
  writeTaken: { answered: 'write', why: 'a fix that was written always reaches the panel or History, with its Undo' },
  writingEnds: { settles: ['writing', 'undoing'] },
},
```

Mistakes, each at its key with the one edit that fixes it: `sm/promise-kind` (none or two kinds; the fix lists them
with an example each), `sm/promise-ref` (a flight or state that is not there: the closest name), `sm/promise-shape`
(`never` in a table, `settles` on a state that waits on nothing, two states of one machine in `never`),
`sm/promise-name-shape`.

### 16.2 Flights: `timeout` and `checksPhase`

`flights.<name>.timeout: '<event>'`: the code sends this event when the answer takes too long. Every state that runs
the flight must take it (`sm/machine-timeout-unhandled` names the state and the edit). The model then lets an answer
never come, and the timeout fire (fairly) instead.

`flights.<name>.checksPhase: true`: after its guard the code compares the phase with the flight's state, so an answer
that comes back after its state was left goes where `ifLeft` says even when the token did not change (plumb's fix
panel: closing it keeps the token; the write that lands then goes to History). The model hands such an answer over.
The claim is checked, so it cannot hide a lost answer: **`sm/flight-phase`** (3.11, error) is every send of one of the
flight's answers, after an await, in a function that does not compare the phase field with one of the flight's states
before it. Fix: `` Before the send: `if (this.#phase !== '<state>') { … return; }`. Or remove `checksPhase` from the flight. ``

What changes the token is read from the code (15.2), now path by path: an event changes it only when every place that
sends it changes it on the same path (a statement beside the send that always runs, in its block or a block around it,
not in a branch or callback the send is not in; or a call of a method that always changes it).

### 16.3 Systems

`.state/systems/<id>.json`, read like a sidecar (positions for every finding):

```json
{
  "schema": 1,
  "id": "fix-flow",
  "about": "Blueprint, the fix panel in it, the clean-up the panel hosts, and the Changes list",
  "machines": ["blueprint", "fix-panel", "cleanup", "changes"],
  "links": [
    { "when": "blueprint.leave", "then": ["fix-panel.close"] },
    { "when": "fix-panel.take", "only": ["cleanup.idle"] },
    { "when": "changes.apply", "unless": ["cleanup.writing"] }
  ],
  "promises": { "oneWriterAtATime": { "never": ["fix-panel.writing", "cleanup.writing"] } },
  "bound": 2
}
```

| key | meaning |
|---|---|
| `machines` | two or more machine ids |
| `links[].when` | `machine.event`: the event a link is about |
| `links[].then` | `machine.event`s other machines take in the same step, when their state takes them (followed through: a linked event's own links apply, each machine once) |
| `links[].only` | `machine.state`s: the event happens only while, for each machine named, its state is one of those listed for it |
| `links[].unless` | `machine.state`s: the event never happens while one of them holds |
| `promises` | as 16.1, with `machine.state` / `machine.flight` names |
| `bound` | how many flights each machine may start in one run of the check, 1 to 4 (default 2) |

Links are what the code does, written down: `then` where one part's method calls another's (`show(false)` sends
`close` and calls `cleanup.stop()`), `only` and `unless` where the code makes an event impossible (the panel routes
every key to the clean-up while it runs). A link the code does not keep makes the check say less than it seems to: say
in the system's `about` or the commit where each link comes from.

Mistakes: `sm/system-key-missing`, `sm/system-shape`, `sm/system-id-file`, `sm/system-machine-unknown` (the closest
id), `sm/system-ref` (an event or a state that is not there: the closest names, written `machine.name`),
`sm/system-link` (a link says one of `then`, `only`, `unless`). A system with any finding is not checked
(`sm prove` reports it `invalid`, and which command shows why).

### 16.4 The model

One TLA+ module per machine with a flight or a promise, and one per valid system (`.state/models/Sm<Id>.tla`,
`SmSys<Id>.tla`; generated, never edited). Variables: `st` (each machine's state, a record by machine), `run` (each
token, a counter), `air` (answers in the air: `<<machine, flight, run, state that started it>>`), `last` (the step:
`[m, kind, from, event, to, flight]`). Steps: a pushed event (out of a state with no flight, or a cancel; with its
`then` links, under its `only` / `unless` links); an answer landing (taken, stale, declined, handed over, or lost); with
a `timeout`, an answer that never comes and the timeout. Answers land and timeouts fire under weak fairness; the person
is under none. Each flight a machine starts adds one to its run, up to `bound` (3 for one machine): beyond it the step
that would start one more is not taken.

Every check is its own run of everystate: the built-in `noLateMove` (15.1), then each promise. A `tla` promise gets a
module of its own that EXTENDS the generated one, so a typo fails that promise alone, said as "the expression does not
read as TLA+" without a line of a generated file. A verdict is kept in `.state/cache/models/` under the hash of the
module, the configuration and the checker's version: an unchanged model answers at once.

### 16.5 Output and findings

`sm prove [ids…]` (machine or system ids; none: all) →
`{ command, results: [{ kind: "machine" | "system", id, status: "kept" | "broken" | "error" | "invalid" | "skipped",
model, distinct, file, checks: [{ name, kind, status, why, story?, fix?, message?, line, file }], answers?, bumps?,
machines?, about?, reason? }], summary: { checked, kept, broken, errors, invalid }, schema: 1 }`; exit 1 when anything
broke, failed to run, or did not read. `story` tells the steps in the machines' words (a one-machine story names no
machine; a system's says whose move each is, and what moved with it).

`sm check` runs the checks of the machines in the files it reads and of the systems they are in (a system file can be
named too), and reports: **`sm/stale-answer`** (the built-in, 15.3), **`sm/promise-broken`** (at the promise's line:
`` `<id>` breaks its promise `<name>` (<why>): <story>. ``, with a fix by kind) and **`sm/promise-error`** (it could not
be checked: everystate's reason). `sm list` names each machine's promises and every system; `sm show <system>` prints
one. The edit hook blocks on an edited system file as on a table.

**Fail / pass**: `test/promises.test.mjs` (each kind kept and broken, a timeout, `tla` kept, broken and malformed,
`checksPhase` kept and unkept, a system with `then`, `only` and `unless` links, its mistakes, the hook, the verdict
cache). On plumb: eleven machines promise their answers are taken and their waits end; `fix-flow` found Apply in Changes
and a clean-up step writing the same files at once (fixed in the code, then said with `unless` links).

**Limits**: the links are claims about the code (sm checks their names here; section 17 checks them against recorded runs); `bound` keeps
the search finite, so a promise holds for every run that starts up to `bound` flights per machine; answers the code
sends after an await are read one call deep (15.2).

## 17. Checking recorded runs against the tables (2026-11-29)

Sections 15 and 16 prove the tables: every order of events the model allows keeps its promises. They do not show that
the code moves the way the model says. A link (`blueprint.leave` → `fix-panel.close`) is a claim, and so is a flight's
list of answers. A run of the real code settles it: record each step the machines take, then ask everystate whether that
run is a behaviour of the model (`everystate conform`).

### 17.1 Recording a run

`instrument(file, text, { endpoint })` (`src/trace.mjs`) returns the file with one call beside the single assignment in
each machine's send (3.8): `this.#f = next` becomes `(__smStep(id, this, this.#f, event, next), this.#f = next)`. The
recorder goes at the start of line 1 (after a `'use client'` or `'use strict'` directive), so no line moves. A machine
whose send has anything but one assignment to its field is left as it is. A config-bound machine (13) has no send: each
write of its field is wrapped instead, and logged as a **write** (`w: 1`, the value written; a class's writes say which
copy wrote). Reading a run against the tables turns writes into moves (27.2).

A step is `{ run, seq, tick, t, m, inst, from, ev, to }`. `run` is one page load. `tick` is the task the step happened
in: a step and the steps its own code takes before the task ends share one. `inst` is which copy of the owner took it;
a function's `let`s have none and are 0. The page keeps every step in `globalThis.__smRuns` and, given an endpoint,
posts them there in batches as JSON arrays.

### 17.2 `sm conform <runs.jsonl…>`

The files are JSON Lines, one step or one array of steps per line. For each run, every valid system that one of its
machines took a step in is checked, and so is every machine that took a step and is in no system checked for that run.
The model is the one in 16.4, with three changes for a run:

- **No bound.** A run is as long as it is.
- **A `Renew` step per machine.** An owner made again starts its machines over. The step is recorded when a new copy
  takes its first step. Two copies of one owner taking steps in turns cannot be followed: the model holds one copy. That
  model is reported as `unchecked` with the reason, and the run's other models are still checked.
- **One observation per step, with nothing unrecorded between them.** An observation gives every machine's state after
  the step and the step itself (`last`: machine, state left, event, state entered). A step that a `then` link sets off
  is part of the same observation when the code took it in the same task, before or after. An answer the code drops at
  its guard is not recorded and need not be: in the model it has not landed yet. Allowing unrecorded steps would let
  the checker go out of a state and back, and hide a broken link.

Output: `{ command, results: [{ run, steps, unknown, checks: [{ kind: "machine" | "system", id, file, status:
"conforms" | "differs" | "unchecked" | "error", steps, observations?, at?, step?, before?, why?, fix?, reason?,
message? }] }], summary: { runs, steps, conforms, differs, unchecked, errors, unreadable }, schema: 1 }`; exit 1 when a
run differs or a check could not run. For a run that differs, `step` is the recorded step the model cannot take,
`before` the steps that led to it, and `why` the reason in the tables' words:

- a step the model takes moves another machine too, by a `then` link, and the code did not take that step in the same
  task;
- an `only` or `unless` link forbids the step, given the states the run held;
- the state has no such edge (the code bypassed the table);
- an answer to a flight came with no flight in the air (sent without the await the model reads, or sent twice).

Each reason comes with a `fix`, the one change that would make the run and the tables agree.

### 17.3 Recording plumb

Recording is for development and tests only. With `PLUMBER_SM_TRACE=<folder>`, plumber serves the overlay's files
through `instrument` (sm is read from `PLUMBER_SM`, by default `../sm` beside the plumb checkout). It also appends the
steps the page posts to `<folder>/runs.jsonl`, and takes them from the same machine only. `PLUMB_SM_TRACE=1
scripts/test-remote.sh …` sends sm with the run, records every browser test and brings the runs back to
`.test-logs-remote/sm-runs/`.

**Limits**: only in-file machines with a send are recorded, so the engine's sidecars (13) and the session's own
machines are not yet. A run checks the steps it took: a link or answer the run never reached is not tested by it.

## 18. React state (2026-11-30)

Owner's words: "lets test sm on crafting ui", then "React first". On crafting-ui (a React app, 628 files) sm read every
file and reported nothing: its state is `useState` (439 calls) and refs, and sm read only class fields and `let`s
(journey 14). This section makes React state a field like any other, so everything that reads fields works on it: the
implicit-machine check (3.10), sidecars and their write-site checking (13), `list`/`show`/`paths`/`gaps`, the graph
checks and `prove`. React code is not asked to change: React state is bound with a sidecar, never with `#send`.

### 18.1 React owners and their fields

A **React owner** is a function owner (14.2) whose body holds, as direct statements, a hook declaration:

- **state**: `const [x, setX] = useState(init)` (or `React.useState`, `let`, a TypeScript type argument). The field is
  `x`; its **setter** is `setX`; its initializer is `init`, or the returned expression of a lazy initializer
  (`useState(() => 'idle')`). A declaration with no setter (`const [x] = …`) is a field nothing writes.
- **ref**: `const r = useRef(init)` (or `React.useRef`). The field is `r`, read and written as `r.current`; its
  initializer is `init`. A ref whose initializer is not a literal (`useRef<HTMLDivElement>(null)` is a literal `null`,
  so it counts; `useRef(new Map())` does not) is not a field.

The owner's other `let`s stay fields as 14.2 says. Top-level functions are owners whatever their name (a component, a
custom hook); a component wrapped in `memo(…)`/`forwardRef(…)` is found through the call. Shadowing is 14.2's, over the
field names, the setter names and the ref names.

**Reads and writes of a React field**:

| | state `x` | ref `r` |
|---|---|---|
| read | the identifier `x` | `r.current` |
| write | a call `setX(v)` with one argument: `v` is the written value. `setX(prev => v)` (an updater) writes the value the arrow returns when it is an expression, else unknown | `r.current = v` |
| test, comparison | as 13.4 on the read | as 13.4 on the read |

A setter passed along (`onChange={setX}`, `useCallback(setX)`) is a write of an unknown value where it is passed: the
oracle does not follow it.

### 18.2 What reads see: the render's value

A state variable holds the value of the render that made the function reading it. After an `await`, and inside a
callback that runs later (`setTimeout`, `setInterval`, `requestIdleCallback`, `.then`, `.catch`, `.finally`), a read of
`x` is that render's value, not the current one. A ref has no such limit: `r.current` is always current. A
`requestAnimationFrame` or `queueMicrotask` callback runs within the frame, so the value it reads is old only in theory
(crafting-ui's menu reads `speed` two frames after the click), and it is not counted. So for state fields:

- 13.4's walk resets K at an await as before, and a test on `x` after an await, after a setter call of `x`, or anywhere in
  a callback that runs later, **does not** narrow it again.
- **`sm/stale-read`** (error), on React owners whether or not a table binds the field: a **decision** on a state variable
  (it is read in the test of an `if`, `?:`, loop or `switch`, or in a comparison, `===` to `>=`) after an `await` that
  every path to it passed (a path that returns, throws or breaks after the await does not reach it), or inside a callback
  that runs later. Message:
  `` `<x>` here is the value from the render that started this <work, after its await / callback>, not the current one: it cannot see a change made since. ``
  Fix: `` Keep the value in a ref as well (`<x>Ref.current`) and read that, or decide in an updater: `set<X>(prev => …)`. ``
  Key detail `<x>`.
- Reported only when something else can change `x` while the work waits: a setter call of `x` in another function
  directly inside the component (a handler), not in an effect's body (an effect's write follows its dependencies, not
  the person). A callback made in an effect that lists `x` in its dependencies is remade on each change and sees it.
  (2026-12-03: on Twenty and cal.com, all seven earlier findings had no such writer, or sat in an effect that watched
  the value; one is left, on cal.com.)
- Not reported: a read that passes the value on (an argument, a returned value: often meant), and a read after the
  function's own setter call of `x` (`if (p > 0.6 && !ended) setEnded(true); if (p < 0.2 && ended) setEnded(false)` reads
  the old value on purpose, and the syntax cannot tell that from a mistake). A property named like the state
  (`w.renderer.backend`) is no read of it.

On crafting-ui: no stale reads. Every candidate on the way there (five) was a branch that returned, a frame callback, a
deliberate old value, or a property name, and each became one of the rules above. A constructed save handler that
re-reads `status` after its await, and a timer that tests `count`, are both found.

### 18.3 Implicit machines in React owners

3.10 runs on every React owner, with its state and refs as candidates (a plain `let` starts over on every render and
holds nothing between events). Writes, comparisons and tests are 18.1's. Shapes: **phase**, **numbered phase**,
**flags**.

**A value is a machine when what it becomes next depends on what it is now** (2026-12-03). A tab bar's value is set by
whichever tab is clicked, from any tab; a value copied from data (`setMode(e.target.value)`) follows the data. Neither
has a history a table could check, and on Twenty and cal.com such values were 15 of the 21 findings. A phase or
numbered phase is reported only when:
- every write is one of its states (a literal, `null` or `undefined`), never data;
- at least one write is **pinned** to where it comes from: under a test of the value itself (`if (phase !== 'pick')
  return`; `phase === 'hook' && <Button onClick={() => setPhase('gate')} />`; a named handler, also through
  `useCallback`, used only in such places), or a later step of a function that entered another state first (after an
  await in it, or in a callback it handed on: a timer, an answer, an app's own `after(300, …)`; not one run now, as
  `map` or `forEach` do);
- it has three or more states, or two where one is left by time or an answer (`'copied'`, then `'idle'` 1.5 s later).
  Two states with neither (`left | right`, `ready | going`) are described by their name.

Booleans are one machine only when one handler writes them, directly or one call deep. The handler is the function a
write runs in, climbed out of any callback it handed on (a frame or timer made in a click handler is that handler's
work), stopping below the component (a render callback such as `items.map(i => <input onChange={…} />)` is no handler).
A handler that puts each value back where it started, on every path (a reset), joins nothing. Reading two booleans in
one condition joins nothing either: `disabled={saving || deleting}` reads two unrelated waits, and hover and press are
two values side by side. A lone boolean is not reported here: a busy flag held across an await is read by 21's
`sm/stuck-wait`, which says what goes wrong with it.

`sm draft` drafts as before (2026-11-30): every shape, no history test, booleans joined by a shared condition too, a
lone latch drafted with its flight. A draft is asked for; `check` reports.

Measured on four apps (bench/precision, hand labels): precision on the labelled findings went from 0.20 to 1.00 on
Twenty, 0.36 to 1.00 on cal.com, 0.88 to 0.98 on algorecall, 0.73 to 0.95 on crafting-ui; 77 of 78 labelled machines are
still found. The one lost (a game session's `idle | playing | complete`) is written from three functions with no test of
its value, and the code alone cannot tell it from a tab bar.

The
message names the field as `` `<Component>().<x>` ``; the fix names the sidecar and `sm draft`:
`` Run `sm draft <file>` to write the table these writes make, then decide what it leaves open; or declare it in `.state/machines/<kebab id>.json` with `binding.function: "<Component>"` and `binding.field: "<x>"`. The code need not change. ``
A component's machine is often written once per copy of a pattern (the copy button's `idle | copied | failed` ten
times in crafting-ui); each copy is its own owner and its own finding.

### 18.4 Sidecars for React state

`binding.function` names the component; `binding.field` the state variable or the ref; `binding.flags` several
booleans. 13.4 and 13.5 run with 18.1's reads and writes and 18.2's rule for what a read after an await knows.
`binding.token` may name a ref (`r`, read as `r.current`). In-file tables are not offered for React owners: a
`/** @machine */` naming a React field is `sm/machine-binding-shape`: `` React state is bound from a sidecar; `<x>` is `useState` state. ``

### 18.5 `sm draft`: a table written from the code

`sm draft <file…> [--write]` writes, for each implicit machine found in the files (3.10, 18.3), the sidecar the code
already implies. Nothing is guessed that the syntax does not say, and nothing is left out that it does: what the code
cannot say is listed as `open`, for a person or agent to decide.

- **id**: the kebab-cased owner and field (`copy-chip-state`); a second use of an id in the repo gets `-2`, `-3`.
- **binding**: file, `owner: "module"`, `function`, and `field` (phase) or `flags` (booleans).
- **states**: every value written or compared (phase), or every combination the writes make (flags; the
  initializers' combination and each write group's, with flags it does not write kept as they were).
- **initial**: the initializer's value.
- **transitions**: each write whose source 13.4 knows is an edge from each source state to the target. An event is named
  after the function that writes (`copy`; an arrow passed to `setTimeout` is `<enclosing>Timeout`; an inline handler is
  the JSX attribute without `on`, `pointerDown`); when one source has two writes from one function to different targets,
  the event takes the target too (`copyFailed`). A handler held by `useCallback` is named after its variable. A write
  whose source is unknown but whose home is known (13.4: after an await, in a `catch`, in a timer or an answer) is an
  edge from each home state: the state the function was in when it began to wait. It is listed in `open` as
  `lands-late`, because the code sets the target even when another handler left that state first. Any other write
  whose source is unknown is an edge from **every** state but its target: what the code allows, so the graph checks
  can judge it. Each such edge is listed in `open` as `unknown-source`.
- **open** (stdout only, not in the sidecar): the unknown-source edges; the states with no way out; the cancel events
  the table does not name (always: which events end each state is intent, not syntax); flights (an await between writes
  is named, with no decision).

Without `--write` the sidecars are printed: `{ command: "draft", drafts: [{ id, file, sidecar, table, open, waits }],
schema: 1, skipped, written }`. `waits` lists each state a late write comes home from: `{ state, by, events }`, with
`by` the function that waits there and `events` the drafted events that land. It is not in the sidecar. With it they are written to `.state/machines/<id>.json` (an existing file is never overwritten:
it is listed in `skipped`). A phase whose values are numbers, or are not lower-camel names, is skipped with its reason.

A drafted table describes what the code does, so the writes it read are clean against it. What `check` still reports
after `--write` is what the draft could not see, and that is the point: a write of a value the oracle cannot read
(`setPhase(next)`) leaves a state with no way in or out, and the graph checks say so; a bound owner also gets the lint
rules that need a table, such as `sm/timer-handle` (a timer whose handle is dropped can end a later run of the same
state early). Every later change is checked against the table.

**Flags and what is known before a step (2026-12-04).** A run of literal writes in one block is a step. A step is
drafted from the combinations that fit what 13.4's walk knows just before its first write: the tests around it (`if
(this.working) return;`), a component's tests around its handler, the arm of a `?:`. After a wait (an await, a timer, an
answer) a step is held only to the home of the flags it writes itself: another handler moving the other flags
meanwhile is the usual run (a child is told to stop, then its exit lands). Such a step is listed as `lands-late`. A step
nothing is known about is drafted from every state reached so far, and `widened` names those steps. A combination no
step reaches is no state. Two steps of one function whose values make the same state alone take what they set as their
name (`tickSoundOff`, `tickPlayingOff`).

Before 2026-12-04: flags were drafted by applying each run of literal writes in one block from every state reached so far, starting from
the initializers' combination: a widening the `open` list names.

### 18.6 Tests (added to section 9)

`test/react.test.mjs`, fixtures under `test/fixtures/react/`: small components written after the shapes met in
crafting-ui (its code is private, so none of it is copied).

| what | fixture |
|---|---|
| implicit: the copy button (phase), a magnifier hook whose drag and linger are joined through a call and an `\|\|` read (flags; its glide, joined to nothing, stays out), a `memo` refresh latch; not reported: a latch released under a token check, two loose toggles, an effect's "still mounted" flag, a ref holding an object | `components.tsx` |
| stale reads: after an await, in a timer; not reported: a ref, a passed value, a frame, a returning branch, a read after its own setter, a property named like the state | `stale.tsx` |
| sidecar: setter calls checked, an updater as a guarded move (`write-transition` on one that skips), a ref token in flight-check's test and fix, prove's answers and bumps read from setter calls; an in-file table on React state refused | `fetcher.tsx`, `fetcher.json` |
| draft: the three tables of `components.tsx`, their `open` lists, `--write` and a second `--write` that drafts nothing, `check` with no errors after | `components.tsx` |

## Build notes (section 18, 2026-11-30)

- On crafting-ui (628 files, commit e3a0fc9): before, nothing found. After: 26 machines with no table (12 phases, 11
  boolean groups, 2 latches, 1 numbered phase); `draft --write` writes 25 tables (the numbered one is skipped); `check`
  then reports 13 timers whose handle is dropped, and 6 graph errors in the two tables whose writes are variables
  (`setPhase(next)`), with 56 pieces of advice, mostly writes with no guard. plumb's `check` and `prove` are unchanged.
- Each rule was tuned on a false alarm read in the code, and the tuning is in the rule's text: booleans grouped by what
  joins them (a player's `playing` and `sound` were one machine); a latch's token guard (a card's `run.current === me`);
  a path that returns after its await; frames not counted as later; a read after one's own setter left alone (hysteresis
  code); a property is not a variable (`w.renderer.backend`).
- prove read a machine's answers only from send calls, so every sidecar-bound machine, React or a class, gave the model
  none and passed with nothing checked. It reads writes now. The model still takes it as given that entering a flight
  state starts a new run of the token, which flight-check enforces for in-file machines only.
- The cache key holds the package version, and these rules change results, so the version moved to 0.8.0.

## 19. The tables at work on the test suite and the agent's edit (2026-11-30)

Owner's words: "lets triage and implement this", on a plan that joined the table (what should happen), everystate (every
ordering) and recorded runs (what the tests exercise) to choose which tests are worth running. The triage, against what
existed: React `useState` and drafting from code were already built (18); coverage, test selection, the contract and
reproductions are built here; drafting from recordings, `useReducer`/XState readers, always-on conformance in
development and model walks driving the app are each a task of their own (journey, open gaps).

### 19.1 `sm coverage <runs.jsonl…>`

Reads the runs a suite already records (17.1); runs nothing. Per machine: `edges` and `taken` (counts), `untaken` (the
table's edges no run took), `took` (each taken edge with its count and the tests that took it), `offTable` (steps the table
does not have: run `conform`), and `recorded` (false for a table in the code with no send, with `why`). Per link: its trigger step's count and tests. Per test: its runs, steps,
machines, edges, and `onlyHere`, the edges no other test takes. A test whose `onlyHere` is empty takes no edge another test
does not; it may still check what no table holds (a layout, a message), so it is a question for a reader, never a
deletion. `summary`: machines, recorded, edges, taken, untaken, offTable, links, linksTaken, tests, testsAddingNoEdge,
runs, steps, unreadable. Exit 0.

A step names its test when the recorder's host adds `test` (plumb: `PLUMBER_SM_TEST`, set by its runner per file).

### 19.2 `sm affected <ref> <runs.jsonl…>`

The test files to run for the change since `ref` (tracked files only, `git diff --name-only <ref>`: a run is of a commit,
and an untracked file is in none). Out of the runs and **load records** (`{ file, test }` lines beside the steps: a file
of the repository that a process of the test imported, read, or sent to a page, written once per test by the recorder's
host):

- a changed file some recorded test loaded adds those tests;
- a machine is changed when its code file, its sidecar or a system naming it changed; the tests whose runs took a step of
  it are added (`machines`); a changed machine no recorded test drove is `untested`;
- a changed test file runs itself;
- a changed code file no recorded test loaded (`unknown`: code, styles, pages, and what installs or builds them) means
  the runs cannot say which tests reach it: `all: true`. It is never taken to be reached by none: the first version
  said so for modules under a recorded folder, and plumb's shape modules, which reach the page by a route the recorder
  did not yet see, would have run no test. Docs, images and data no code loads cannot change what a test sees
  (`ignored`).

`covered` lists the tests the runs recorded. A test outside it is one the map knows nothing of, and a runner runs it as
well. Output: `{ command, ref, changed, machines, tests, untested, all, unknown, ignored, covered, unreadable, schema }`.
Exit 0. The answer is as good as the runs: a recorded run of every test is the map, and it goes stale as tests change,
so it is recorded again with each full run (nightly, or before a release). plumb records loads two ways: its server
writes each overlay module it sends a page, and a preload in every Node process of a test (`scripts/sm-loads.mjs`,
through `NODE_OPTIONS`) writes each repository file imported or read.

### 19.3 The contract before an edit, the behaviour after it

`sm contract <file>`: the machines a file holds (its code, or the sidecar or system file for them), each table as lines
(`state: event → state, …; ignores …; runs <flight>`), its cancel events, flights and promises, and every link of every
system it is in, in words, ending with how to change it. `{ command, file, machines, systems, text, schema }`; for a file
with no machine `text` is null. `sm contract --hook` reads Claude Code's PostToolUse JSON for a Read and prints
`{ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: <text> } }`, or nothing.

`check --hook` (8.1) adds what the edit changed in behaviour, against HEAD (`diff`, 5.1), in states and events: `This edit
now lets \`retry\` take \`sending\` to \`idle\` in \`upload\`.` With findings, it heads stderr (exit 2); without, it is
the hook's context (exit 0). No git, or no HEAD: the findings stand alone.

### 19.4 A broken promise as a reproduction

A `broken` check of `prove` carries `reproduce: { calls, script }`. `calls` is the counterexample step by step: `{ machine,
kind, event, from, to, flight, method }`, where `method` is the owner's method whose own code sends the event (public
before `#`; null for an answer landing, and when no method sends it). `script` is that order as code: the owner made
`/* as the app makes it */`, each step a call (a component's: `/* trigger <handler>() */`), each landing answer a note to
release the await it belongs to, the line where the promise breaks last. Making the owner and holding its awaits are left
to the reader; the calls and their order are the counterexample.

### 19.5 Policy: a proof instead of a race test

A browser test that exists to force one ordering ("Esc while a fix is written", "an answer lands after close") checks one
of the orderings a promise covers all of. Such a test may be retired when (1) the promise that states it (`answered`,
`settles`, a system's `never`) is kept by `prove`, (2) the steps it would take conform in recorded runs (`conform`), and
(3) `coverage` shows the edges it drove are taken by other tests or by the race's own proof. The proof runs in seconds on
every check; the browser test ran in tens and failed by timing. A test that checks what no table holds stays.

### 19.6 Tests (added to section 9)

`test/coverage.test.mjs`, on the upload fixture of 3.10: coverage with two tests' runs (edges taken, untaken, by whom,
`onlyHere`); affected in a temp git repo (a changed machine, a changed module read from load records, a doc ignored, an
unknown code file making it `all`); the contract as a command and as the Read hook, silence for a file with no machine;
the edit hook's behaviour line; prove's reproduction of the racy upload.

## Build notes (section 19, 2026-11-30)

- plumb's 46 browser test files recorded on vm-agent (161 passed): 2,074 steps, 203 page loads, 789 conform checks, none
  differ. Coverage: 47 of 251 edges taken over 31 recorded machines; 11 machines are sidecar-bound and not recorded.
- `affected` on plumb's last 60 commits with that map: 19 of 46 browser files on average, 44% of their time; 15 commits
  need none, 11 need all. An overlay change picks about 40 files because almost every page loads the whole overlay.
- Two answers were wrong on the first real run and are the reason for 19.2's wording: a module "reached by none" that a
  test reaches by another route, and a source file judged by its own reads when tests run its build. plumb now records
  every file each Node process of a test imports or reads, and counts a `dist/` file as the `src/` file it is built from.
- Version 0.9.0.

## 20. The way into every state (2026-11-30)

Owner's words: "Yes, every state", on the direction triaged first (journey, Directions 1): drive the real app into each
state the model knows, and let plumber judge what the person sees there.

### 20.1 `sm reach <machine…>`

For each state of a machine, its shortest path from `initial` (`paths`, 5.1), and for each step `how` it happens in the
code. A phase step is made by a write of its target; a flag step (13.5) by writes that set the flags the step changes
(those that differ between the two states' `is`) to their new values:

- `handler`: the named function (or the inline JSX handler) whose write makes the step: a write of the step's target,
  named after the handler when the table's event is (as `draft` names events), a write in a timer for a `…Timeout`
  event;
- `triggers`: the JSX attributes that set that handler off, each with its element's place, `{ file, line, column }` of
  the opening `<` (where a plumber stamp points), and its tag: `onClick={copy}`; an inline arrow; a handler that reaches
  the write through calls of the owner's named functions, three calls deep (`onPointerDown` → `beginDrag`); and each
  `onX` of an object spread on an element (`{...dragProps(MAG)}`, `{...handlers}`). A step with several elements lists
  them all: a driver uses the one on the page;
- `wait`: the last `await` before the write in its function, as text, and `outcome`: `failure` when the write is in a
  `catch`, else `answer`;
- `timer`: the delay of a `setTimeout` the write sits in; `effect`: the write runs in an effect.

A handler passed to a component tag (`<MorphButton onPress={press}>`) has no stamp of its own: it is followed into the
component, in the same file or the relative file it is imported from, to the DOM elements that call the prop
(`onClick={() => onPress()}`), two components deep; those are its triggers, each with `via` (`onPress of
<MorphButton>`).

Each trigger carries `needs`: the conditions its element is drawn under, innermost first, `{ test, when, reads }` (the
`&&` or `?:` around it, an item of a `.map`, with the identifiers they read). And per machine, `actions`: the
component's whole vocabulary, every handler set off by an element with the state variables it writes (directly, or
through the owner's functions it calls). A driver that cannot find an element takes an action that writes what its
needs read; where nothing is read (a list always drawn, empty until filled), it tries the actions in turn.

A state is `drivable` when every step of its path has a trigger, a timer, or is the outcome of the step before. Else
`why` names the step. Also per machine: `root`, the first DOM element the component returns (where judging is scoped).
Output: `{ command, machines: [{ machine, file, function, owner, initial, root, states: [{ state, reachable, drivable,
path: [{ event, from, to, how }], why? }] }], schema }`.

**Recording writes** (17.1): `instrument(file, text, { sidecars })` also records a config-bound machine's writes. Each
write of a bound field (a setter call, `r.current = …`, an assignment) records the value written, `{ w: 1, m, ev: field,
to: value }`: what the state became, with no step. `conform` leaves them out. A driver replays them to know the state
a component is in, and every state it passed through.

**Limits**: a child component wrapped by a library (`motion.button`) is not stamped by plumber, so a driver cannot find
it on the page; a write of a variable (`setPhase(next)`) gives the
draft no edge, so the state is not reachable in the table.

### 20.2 The driver (plumb, `bench/states/run.mjs`)

A drafted table says a write with no guard can happen from any state, so its shortest paths can be impossible (closing
a dialog never opened). The driver does not trust them: it takes the distinct actions the table knows (each element and
its event, each await's outcome, each timer) and explores from the start. From each state the app is found in (the
recorded writes say which), it tries every action on a fresh page reached the same way, reads the state it leads to,
and keeps the first way into each. A state no action reaches is listed so; a state the writes pass through but that does
not stay (one an animation or a frame ends) is listed so too. The app's machine files are served through `instrument`
with their tables.


Out of `sm reach`, in the running app with plumber in it: the app crawled once from its pages through its own links,
each page's stamped lines indexed, so each component's page is found by its element; for each state a fresh page, the
outcome of each step's await set (the clipboard answers or refuses; the network next), the trigger used (click, pointer
down and up, hover, focus, Enter), a timer step run out; then the app's long timers held, so the state stays while the
element is photographed and plumber judges the component (`window.__plumb.craft({ scope })`).

**The network pass** (`--network`, `--network-pages`): each request a page makes on load (fetch and XHR, not the dev
server's modules) is held (Loading), failed with a 500 (Couldn't load) and answered empty (Nothing), each against the
page as it loads normally. What changed is found by the stamped elements (their size and words), so the component a
request feeds is named, not guessed; the change is photographed (an element gone is photographed at the place it had)
and judged. A part of the page present when the request answers and gone when it fails, with nothing saying so, is a
finding. A machine step that waits on a request gets its answer or failure through the same control.

**States compared**: a failure state (its step is the await's `failure`) and an answer state reached from the same
element that look the same (the colours, borders, fills and icons of what is visible in the element) are a finding:
`When it fails, it looks like it worked`. Only the model knows which state is the failure; judged one at a time each
state looked fine.

On crafting-ui (copy at `e3a0fc9`): 12 machines with a phase; 10 driven through all three states (30 states), 1 with
its two other states not reachable in its table, 1 whose handler is in a child component. All 10 copy buttons draw
their failure ("Clipboard blocked") exactly like their success ("Copied").


## 21. Bugs in a component's state found without a table (2026-12-03)

A table lets `prove` try every order of events. Most React state has none, and four mistakes in it are plain in the code
alone: each is an order of events a person causes (a request that fails, a second click, a cancel while waiting, a prop
that changes while an answer is out) and what the state then does wrong. Each check runs on every React owner, with a
table or without one, except where noted. Findings are errors. Key detail: the field.

- **`sm/stuck-wait`**: a function sets a value to a waiting value (`true`, or a non-empty string) before an await that
  leaves the page, and puts it back (a literal) only on the path where the await succeeds. If the call fails, the value
  stays set (the button stays disabled, the spinner keeps spinning) until the component remounts.
  - *Leaves the page*: `fetch`, a dynamic `import()`, a mutation or query, a call named for a request (`save…`,
    `delete…`, `create…`, `upload`, `send`, `checkout…`, `readText`, …; the list is `OUT` in `src/bugs.mjs`), or
    `Promise.all` over one. A wait for time (`sleep`, `wait`, `tween`) or a computation in the page fails only on a bug
    in the code. Each await between the set and the release is tried, not only the first.
  - *Put back on failure*: a `finally` around the await that puts it back; a `catch` that puts it back; or a `catch`
    that swallows the failure and lets the function reach a release after the `try`. A `catch` that rethrows hands the
    question to the next `try` out.
  - Not reported: an awaited call that catches its own failure (`await x().catch(…)`, `Promise.allSettled`); one whose
    answer is asked whether it worked (`result.status`, `const { error } = await …`; such an API reports failure as a
    value; not `fetch`, which still throws on a dropped connection); a call to the component's own function whose every
    await sits in a `try` that does not rethrow.
  - Message: `` `<C>().<x>` is set to `<v>` before the await on line <n> and put back only when it succeeds: if `<call>` fails, `<x>` stays `<v>` until the component remounts. ``
    Fix: `` Put it back in a `finally`: `try { await … } finally { set<X>(<release>) }`, or in the `catch` as well. ``
- **`sm/late-answer`**: a function sets a waiting value, awaits, then sets an answer value; another handler moves the
  value to a third value (a cancel, a close, a reset; not an effect that runs once on mount) while the await is out; and
  the answer's write asks nothing about whether this run is still current (a test of a ref's `current`, an `aborted`
  signal, or a name like `cancelled`, `ignore`, `active`, `run`, `latest`). The answer lands and undoes the move. Not
  reported for a field a table binds: its flight-check says the same with the flight's name.
  - Message: `` If <handler> moves `<x>` to `<v>` while the await on line <n> is out, the answer still lands and moves it to `<answer>`: the move is undone. ``
- **`sm/effect-race`**: an effect with dependencies sets state from an answer (past an await, or in a `.then`) to a value
  taken from the answer (not a literal: `setReady(true)` is the same from every run), the request is made from one of
  the dependencies (named in the awaited call's arguments, the call a `.then` hangs on, or the arguments of a call that
  starts the effect's own async function), and the effect returns no cleanup. When the dependency changes while the
  request is out, both answers land and the older can land last. The fix is React's own (react.dev, "Synchronizing with
  Effects", fetching data): an `ignore` flag the cleanup sets, or an abort.
  - Message: `` When `<dep>` changes while this effect's request is out, the effect runs again and both answers land; the older one can land last, and `<x>` then shows the answer for the old `<dep>`. ``
- **`sm/timer-overlap`**: a handler (not an effect) sets a value and starts a `setTimeout` whose callback only puts
  values back (how long a label shows), without clearing a timer or keeping the one it starts, and nothing stops the
  handler running again while the value is set (no test of the value or a busy ref before the write, no `disabled` or
  `loading` on the element that reads it). A second run within the delay is cut short by the first timer. A timer that
  finishes work (removes the dialog it was closing) ends the same way from either run and is not reported. One finding
  per timer.
  - Message: `` Running this again within <ms> ms starts a second timer while the first is still set: the first puts `<x>` back to `<v>` early, cutting the second `<set>` short. ``

Measured on the same four apps (hand labels in bench/precision; the private apps' labels stay local): Twenty 5 real and
1 unsure (whether a lazy query's promise rejects), cal.com 3 real and 1 not (a local validation that cannot race; plus
the one 18.2 finding left), crafting-ui 7 real, algorecall none. Of Twenty's 20 busy flags held across an await, the 15
not reported are each put back in a `finally` or `catch`, or wait on a call that reports failure as a value.

What these checks do not see: a double submit (a handler with no state to read), a wait whose callee's name says nothing
(an app's own `runCheck()`), state kept outside React (`useAtom`, a store), and any failure path through a function in
another file. (21.1 added the double submit; 21.2 reads the called function, in this file or another.)

### 21.1 The second pass: server code and stores (2026-12-03)

Run on Node's `lib/`, Bun's `src/js`, Next.js, NestJS, socket.io, Fastify, Excalidraw and VS Code's `base` and
`platform` (labels in `bench/precision`), the checks were widened where the labels showed a gap:

- **Classes** (3.10): a class's or module's phase passes 18.3's history test too (a Fastify adapter's `multipartMode`
  set from its options, a log level read from the environment, the name of the signal that arrived are values). A step
  reached through a class's own method (`this.onClose()` called only under a test of the value) is pinned like a named
  handler, and the answer's step of a wait started in another method (`open()` sets `'loading'` and calls `#load()`,
  which awaits and sets `'ready'`) is pinned by time. A class's booleans join as React's do: one method moves them, or
  one is written only while another holds (`if (this.#pulling || this.#exhausted) return; this.#pulling = true`). A
  method that sets a batch of marks to one value (`update()` clearing each `…Updated`) joins nothing. A lone latch is
  still reported for a class.
- **Stores** (18.1): `const [x, setX] = useAnything(…)` with a setter named for the value, and `const x =
  use…Value(a)` beside `const setX = useSet…(a)` on the same store, are state.
- **`sm/stuck-wait` on classes**: `this.f = true; await …; this.f = false` with no `finally`, where the await leaves the
  process (a request, a file, a socket, a child process: `leavesProcess`) or the page. Both forms also report an early
  `return` between the await and the release that no `finally` covers, unless the page is left just before it or the
  return hands on to the function that releases (`return cleanUp(result)`).
- **`sm/double-submit`**: a click or submit handler whose first await creates something (`create…`, `add…`, `send…`,
  `invite`, `checkout…`, a `fetch` with a method other than GET, also through a helper of the file), with no state or
  ref written and no early return before it, on an element with no `disabled` or loading prop (a form: anywhere in it).
  An update, a delete or a skip ends the same when sent twice and is left out.
  The handler is read from `onClick`, `onSubmit`, `onConfirm`, `onAction`, `onPress` and a `<Form handleSubmit>`, and
  through `form.handleSubmit(onSave)`. What holds a second press: a busy value set before the request, a ref written,
  or an early return whose test reads one. A validation return (`if (!name) return;`), what its branch sets, and
  `setError(null)` hold nothing. A `disabled` or loading prop stops a press when its value can say a send is out
  (`saving`, `isPending`, a state the handler sets); `disabled={!name}` does not. In a form, a disabled field does not
  count, and a submit button outside the form does. A component handed a handler that awaits the send
  (`<ConfirmationDialog onSubmit={async …}>`) can hold its own busy state while the promise is out and is left alone.
- **`sm/double-submit` on mutation hooks**: `useMutation` (TanStack Query, tRPC, Apollo's tuple), `useSWRMutation`
  and generated `use…Mutation` hooks. `m.mutate(…)`, `m.mutateAsync(…)`, `trigger(…)` or the tuple's function, fired
  from one of the props above (two calls deep through the component's functions), is reported when the first verb in
  the mutation's names creates or deletes (a second delete answers 404 or 500: cal.com 7151c65), nothing holds a
  second press, and the hook's pending flag is read nowhere except as a picture inside the control (a label, a
  spinner). A component imported from another file that is handed `m.mutate(…)` through `onSubmit`, `onConfirm` or `onAction`
  and sets a state to `true` or a name in the function that calls it (Supabase's ConfirmationModal) holds its own busy
  state and is left alone; one that cannot be read is reported. Measured on bench/recall: 0 of 13 mined fixes before,
  5 of 13 after, all 5 clean after the fix; on seven apps, 16 of 19 new findings read were real.
- **A request through a helper**: a call to a function of the same file counts as a request when its body awaits or
  returns one, two calls deep.
- **Parsing**: a `.js` or `.cjs` file that fails as a module is read again as CommonJS (Node's `lib/` returns at its top
  level).

Over the twelve codebases: 139 of 144 labelled machines found, 0.91 of reported machines real; 25 of 32 judged bug
findings real, 5 more unsure. VS Code's large classes are the weakest (0.78): flags one method happens to set together.

### 21.2 What a call does: other files, the project's list, known clients (2026-12-04)

`sm/stuck-wait` and `sm/double-submit` ask of an awaited call: does it leave the page, can it fail there, does it make
a change. Until now the call's name answered, and the file it was written in. That was wrong both ways: an imported
`saveSafely` that catches its own failure was reported, and an imported `runCheck` that awaits `fetch` was not. The
question is now asked of four sources in order. Each may answer "unknown" for any of the three parts, and the next one
is asked for what is left.

1. **The project's list**, `calls` in `.state/config.json`:

   ```json
   "calls": {
     "request": ["client.**", "api.*"],
     "byValue": ["safeFetch"],
     "safe":    ["track*", "logEvent"],
     "change":  ["client.**.create*"]
   }
   ```

   `request`: leaves the page and throws when it fails. `byValue`: leaves the page and hands its failure back in the
   answer. `safe`: cannot fail. `change`: makes a change that differs when made twice (`sm/double-submit`). A pattern is
   a picomatch glob over the callee's dotted name with `.` as the separator: `api.*` is one name deep, `client.**` any
   depth, `track*` one name. A callee taken from a hook's answer is also matched by the hook
   (`const { run } = useServerAction()`; `run()` matches `useServerAction` and `useServerAction.run`). Where two lists
   name a call, `safe` wins, then `byValue`, then `request`. A key that is none of the four, or a value that is not a
   list of patterns, is the usage error `bad-config`.
2. **What the called function does.** Each file has a summary, built from that file alone (`src/summary.mjs`): for each
   function, the calls it awaits or returns, whether each sits in a `try` whose `catch` does not throw again (or carries
   `.catch`), a `throw` of its own that nothing in it catches, whether a `catch` returns an object with a verdict key
   (`error`, `ok`, `status`, …), and what it hands back (`return { save }`, `return [run, state]`), so a function taken
   from a hook is followed too. Summarised: top-level functions, functions declared inside them up to three deep, a
   top-level object's functions, a class's methods. A question follows a name through `import` and `export … from`,
   `export *`, `require` and `module.exports = { … }`, relative paths, `tsconfig.json` and `jsconfig.json` `baseUrl`
   and `paths` (with a relative `extends`), and workspace packages (`workspaces` in the root `package.json`,
   `pnpm-workspace.yaml`), through at most three files. Then:
   - the function leaves the page when a call it awaits or returns does, and does not when none of them does;
   - it throws when a call that leaves and throws is not caught, or when it makes a request and has a `throw` of its own;
   - it cannot fail when every await in it is caught and it throws nothing itself (it hands failure back as a value
     when a `catch` returns a verdict);
   - anything else is unknown: a callback from props, a method on a field (`this.client.send`), a value from a hook
     that cannot be read, a file that does not parse, is larger than 1 MB or sits under `node_modules`, two files that
     only call each other.
3. **Known clients** (`src/clients.mjs`), by package and call, each from the library's own documentation and with a
   fixture: `fetch` (throws), `axios` and an `axios.create()` instance (throw), `ky` (throws), `got(…)` and `got.post`
   (throw), `graphql-request`'s `GraphQLClient().request` (throws), `@apollo/client`'s `useLazyQuery()[0]` (throws) and,
   for version 4, `client.query` and `client.mutate` (throw), `@tanstack/react-query`'s `mutateAsync` (throws),
   `@supabase/supabase-js`'s `from(…).select|insert|update|upsert|delete` (by value), `node:fs/promises` (throws). A
   version is read from the nearest `package.json` that names the package. POST and PATCH count as a change; GET, HEAD,
   PUT and DELETE do not; `fetch` keeps its older rule (any method but GET).
4. **The name**, as in 21 and 21.1, for what is still unknown. How the answer is used (`result.status`,
   `const { error } = await …`) and a `.catch` on the call itself are read as before; a function known to throw is
   reported whatever is read from its answer afterwards.

A finding whose reason lies in another file says so. The message gains a clause, ``if `runCheck(…)` fails (it awaits
`fetch(…)` in src/api.ts:3 and does not catch), …``, or, through more than one function, ``(it reaches `fetch(…)` in
src/lib/http.ts:2, and nothing on the way catches)``. The finding carries `evidence` (5.2), one line per function on
the way: `` `runCheck` awaits `fetch(…)` and does not catch ``. Keys do not change.

The edit hook checks the edited file only. An edit that removes a `catch` from a helper changes the findings of the
files that import it; the hook does not name them, and the commit hook and CI do (the cache entry of each importer
misses, 7.3).

`SM_FACTS=<file>` appends one JSON line per question asked (the call, where it led, the answer), for measuring.

Measured on the ten public codebases of `bench/precision` (vm-agent, 2026-12-04, `score-bugs.mjs` before and after):
no new finding on any of them, and one finding gone. Twenty's `SettingsWorkspaceMembersTeamTab` awaits
`fetchMoreRecords()`, which comes from a hook two files away and wraps its request in a `try` whose `catch` returns
`{ error }`; the label said `bug`, and by the code the wait cannot fail. Twenty's one `unsure` (a lazy query held under
`isDownloading`) now carries its reason: `findManyRecordsLazy` awaits the function `useLazyQuery` returns and does not
catch, and Apollo's pages say that promise rejects. Of 195 questions asked, 28 were answered "throws", 34 "cannot fail
or by value", 133 stayed unknown; 43 of those are the function Apollo's `useMutation` returns, which has no row because
no page of its documentation says what its promise does on an error. VS Code's classes call services held in fields,
so nearly all of its 37 questions stay unknown. Time on VS Code `src/vs` (three rounds, both versions on the same
loaded machine): first check 34.8 s before and 35.0 s after, cached 2.2 s and 2.1 s, edit hook 1.7 s and 1.7 s.

Tests (`test/crossfile.test.mjs`, fixtures in `test/fixtures/crossfile/`): an imported helper that fetches, one that
catches, one that hands the failure back, one with no request, one that throws after its request; a barrel and a
second file; a `tsconfig` path; a hook's function; two files that call each other; a class calling into a CommonJS
file and a workspace package; each `calls` list and a bad one;
`sm/double-submit` through an import; the cache after the helper changes; every client row; the hook's text.

### 21.3 Three more kinds of state bug, from mined fixes (2026-12-04)

Each rule lives in its own file under `src/rules/` and runs after the pass of 21. They were built from the fixes in
`bench/recall`, and each one is reported as an error only where it was right at least 3 times in 4 on seven public apps.

#### 21.3.1 `sm/copied-once`: a request's data copied into state before it has loaded (2026-12-04)

A component asks for data with a hook and, in the same render, copies that data into state of its own:
`useState(data?.unit ?? 'MB')`, `useForm({ defaultValues: { name: user?.name || '' } })`. The copy is taken once, when
the component mounts. If the request has not answered yet, the copy is the fallback, and it stays the fallback when
the answer arrives. The person sees an empty or default form over data that did load (cal.com `52959fe`: the profile
form took its defaults before the user had loaded).

**Reported** (advice) when all of these hold, in a top-level component of a `.tsx` or `.jsx` file:

1. The first value of a `useState`, or the `defaultValues` of a `useForm` with no `values`, reads a request's data:
   a name bound to `data` in a hook's answer (`const { data: user } = useMeQuery()`), `.data` of the whole answer of a
   hook named like a request (`…Query`, `…SWR`, `…Fetch`, `…Request`, `useGet…`, `useLoad…`), or a plain `const` or
   `useMemo` worked out from one. A hook with `Suspense` in its name has its data at mount and does not count.
2. The read allows for the data being missing: `?.`, `||` or `??`. Code that reads it bare relies on the data being
   there at mount (a parent that waits, a cache), and is left alone.
3. The copy can be edited: the setter is used (a form always can).
4. Nothing puts the source into the copy again: no write whose value reads the source, no write under a test that
   reads it (`if (prev !== value) …`), no write in an effect that lists or reads the source or has no dependency list.
   For a form a write is `reset`, `setValue`, `resetField` and their like on the form, also under another name
   (`const { reset: resetProfile } = form`).

The message names what was copied and from which hook, says the page shows the old value when it changes or finishes
loading, and ends "unless its parent remounts it with a `key`": a `key` at the call site cannot be seen from one file.
The fix offers three ways: reset it in an effect on the source (or pass `values` to the form), give the component a
`key`, or work the value out while rendering instead of copying it.

**Why advice.** On twenty, cal.diy, excalidraw, outline, supabase, plane and mattermost (11,026 files) this shape was
found twice, both in cal.diy: one real (the onboarding availability form shows the default schedule when the saved one
has not answered at mount), one patched by a child that sets the value while rendering when it is empty. Two findings
cannot hold the 0.75 bar of this section, so the rule does not fail a check.

**Followed but not reported.** A store's value (`useSelector`, an atom, a context) and a URL's value are traced the
same way, and a first run that reported them and props together gave 296 findings on the seven apps, 2 real of 20
read. The rest were dialogs and menus mounted when opened, parents that pass a `key`, a parent that waits for the
data, and values meant as a start (`autoOpen`, a snapshot). A prop is now judged by the files that render the
component (21.4). Props named `initial…`, `default…`, `start…`, `seed…` or `…Snapshot` are never a source.

#### 21.3.2 `sm/stale-closure`: a wait, then the state of an old render (2026-12-04)

A function made during a render keeps that render's state. When it waits and then uses the state, the state on screen
may have moved on. `react-hooks/exhaustive-deps` does not see this: the dependency list can be complete and the function
that is already waiting still holds the old value. The rule lives in `src/rules/stale-after-await.mjs` and reads React
state only (`useState`, and the store hooks of 18.1), in a function inside the component or hook that owns it.

A **wait** is an `await` earlier in the same function that control can pass on its way to the read (an await in the
other arm of an `if` or `?:`, in a `return`, or in a block that ends by leaving, is not one), or being the callback of
`setTimeout`, `setInterval`, `requestIdleCallback`, `.then`, `.catch` or `.finally`. A callback that runs where it is
written (`items.map(…)`) belongs to the function around it.

Three shapes, each with its `detail` in the key (`set:<state>`, `updater:<state>`, `read:<state>`):

1. **set** (error). After a wait, the state's own setter is given a value worked out from the captured state, and the
   old value is merged into the new one: it is spread (`setFiles([...files, url])`, `setUser({ ...user, name })`) or a
   method is called on it (`items.concat(x)`, `items.filter(…)`). Whatever another run or handler added while this one
   waited is overwritten. Under `setTimeout` or `setInterval` any use counts (`setCount(count + 1)` on an interval never
   gets past one). Not reported: the functional form (`setFiles(prev => …)`); `setX(x)`; a setter inside a `catch` or a `.catch(…)` callback (it
   puts back the value the function started from, on purpose); a number after an await (`setPage(page + 1)`: the request
   was made with the same `page`, so the two agree).
2. **updater** (error). A function calls one of its own parameters on the captured state and sets the state in the same
   function: `const next = value instanceof Function ? value(stored) : value; setStored(next)`. This is a hook's own
   setter that takes an updater like `useState` does; two calls before the next render both start from the same value
   and the first change is lost (Outline `usePersistedState`, f27e668).
3. **read** (advice). A state is first looked at after the wait, the function does not set it, and a setter for it is
   named somewhere else in the component, so it can change while the wait is out. A function that already used the
   value before the wait carries one snapshot through and is not reported. This shape is advice because on real apps
   most hits use the value from the press on purpose (a form that submits what was typed); see the numbers below.

All three are silent under an effect that names the state in its dependencies (it runs again with the new value), and
under a test that asks whether this run is still current (`guardedByRun`, 21). A ref's `.current` is never state.
One finding per state per handler.

Messages: set, ``\`setFiles(…)\` on line 12 runs after the await on line 11 and works out the next value from the
\`files\` of the render that made this function: a change to \`files\` made while it waited (a second click, another
handler) is overwritten.`` Fix: the functional form. Read: ``\`snippetId\` is read on line 14, after the await on line
13, but it is the value from the render that made this function: if \`setSnippetId\` (line 16) changes it while the
wait is out, the code after the wait still acts on the old \`snippetId\`, not the one on screen.`` Fix: a ref kept
current, or the value taken before the wait and passed on as an argument.

**Wider set shape (2026-12-06).** The set shape is also reported in these forms, each read the same way (a wait, then
the old value carried into the new one):

- **One step away.** The value handed to the setter is a `const` made after the wait in the same function, and the
  old state is merged in where the `const` is made: `const next = [...files, url]; setFiles(next)`. A `const` made
  before the wait is not followed: it was sent with the request, and the answer is filed as the same value.
- **A toggle.** `setOpen(!open)`, where `!open` is the whole value.
- **A copy.** `new Set(picked)` and `new Map(byId)` count as merging, like a spread.
- **A listener.** A function handed to `addEventListener`, `.subscribe(…)` or `.on(…)`, written in the call or given
  by name, inside an effect that has a dependency list. It waits for as long as the listener stays. Silent when the
  list names the state or the function (the listener is made again), and when the effect has no list (it runs after
  every render). A listener added outside an effect is not read.
- **A class.** `const { items } = this.state` (or `const items = this.state.items`) before the wait, then
  `this.setState({ items: [...items, x] })` after it: an error, `set:items`, scope `Class.method`. With
  `this.state.items` written in the call the state is read at that moment, so only a change not applied yet is lost
  (two answers in one tick). That form is advice, with `detail` `class:<state>`. The updater form
  (`this.setState(state => …)`) is never reported.
- **A Zustand action.** Inside the function given to `create` (parameters named `set` and `get`), a local taken from
  `get()` before the wait (`const { items } = get()`, `const items = get().items`) and merged into `set({ items: … })`
  after it, under the same key: `set:items`, scope `<store>.<action>`. `set(state => …)` and a `get()` after the wait
  are not reported.

Numbers for the wider forms, on the seven public apps of 21.4 (57,000 files): 7 new findings, all read. The four in
function components and hooks are real (cal.com `FileUploader`, Supabase `useSupabaseUpload` and the realtime demo's
`Chat`, Twenty `useUpdateWorkspaceMemberRole`). The three in classes all read `this.state` in the call and none is
real, which is why that form is advice. With the earlier 10 of 12, the error-level set shape stands at 14 real of 16.
None of the mined fixes moved: the five the rule misses are a state set and read in one tick, a value read at render,
a handler called by a child, a hook value that is not state, and a plain read.

A prop read after a wait is reported when a parent passes its own state for it (21.4). Not read yet: values from
hooks that are not state (`useParams`, a selector); a listener added outside an effect; a state
set and then read in the same tick (`setTool(next); cursorFor(tool)`, Excalidraw f2d2f97); a handler called by a child
right after the child set the state (Outline dd2e8f2). Of the six mined `stale-closure` fixes, the rule reports one
before its fix and none after; the other five are these shapes.


#### 21.3.3 `sm/not-ready`: a step started and not waited for, then its result read (2026-12-04)

The order-race fixes mined from open-source apps (`bench/recall/*.fixes.json`, class `order-race`) share one story:
code starts an async step and goes on as if it had finished. `sm/not-ready` reports the part of that story that can be
read from one file with few false alarms.

**What is reported.** A call that stands alone as a statement (`x()`, `void x()`), where

- the callee is an async step of the same file: a method of the same class or of the same object (`this.load()`), a
  function or a `const` arrow the call's scope can see, or an `async` callback handed to `.forEach` or `.map`;
- the step sets a value only after its own first `await` (or in its `.then`): `this.x`, `name.x`, a variable both can
  see, or a field of a late `this.setState({ … })`;
- and a later statement of the calling function reads that value. "Later" is the rest of each block on the way out of
  the call, up to a block that always leaves; callbacks are not followed (they run later), loops are not followed
  round.

The finding sits on the call. Its message names the step, the value, and the line that reads it too early; its fix is
`await` before that line, or the reading step moved into the `.then`. For a callback per item the fix is a `for … of`
with `await`, or `await Promise.all(….map(…))`.

**What is not reported.**

- A call nobody waits for with nothing after it that reads what it sets. That is lint's `no-floating-promises`.
- A value the step also sets before its first `await` (`this.loading = true`): it is ready when the call returns.
- A value the caller sets itself before reading it.
- `void x(); // reason`, with the comment on that line or the line above: the caller chose not to wait and said so.
- A function that only sets a timer. Nobody could wait for it.
- `this.props`, React's `this.state` object as a whole, `window`, `document`, and a router's `push`.

**Level: advice.** Measured on 2026-12-04 on shallow clones of twenty, cal.diy, excalidraw, outline, supabase, plane and
mattermost (57,000 files): no findings. The same run counted about 200 calls that start a same-file async step and
do not wait for it; none is followed, in the same function, by a read of what the step sets. On the 15 mined
`order-race` fixes the rule reports nothing before the fix and nothing after. So the rule is precise on its fixtures
and unproven on real code, and it stays advice until it has findings to read and three in four are real.

**What is left.** In the mined bugs the code that depends on the step is somewhere else: a component that renders from
the store (Outline `AuthStore.fetch`, `DocumentsStore.update`), a step of another store (Plane `CycleIssues`), a thunk in
another file (Mattermost `WorkTemplateModal`). Reaching them needs two things this version does not have: what a
function writes kept in the file summaries (21.2 keeps only what it awaits), and a reader found across files (a
component that reads a store field with no "is it loaded" guard).

#### 21.3.4 `sm/timer-leak`: a timer a component starts and nothing stops (2026-12-06)

A component or hook (a top-level function named like one, that calls a hook) starts a timer, and no path ends it.
The rule lives in `src/rules/timer-leak.mjs` and needs no table. It reads `setTimeout` and `setInterval`, bare or on
`window`, `globalThis` or `self`. The handle is the name the call is assigned to (`const id = …`, `id = …`,
`timer.current = …`); a call written as a statement drops it. A handle that is returned, or handed to another call
(`timers.set(index, id)`, `ids.push(id)`), is cleared from somewhere the rule does not follow, and is left alone.

An effect's **cleanup** is the function it returns, or the expression of `useEffect(() => stop, [])`. A handle counts
as cleared when the cleanup names it, or calls a function of the component that names it. A handle kept in a ref
counts as cleared when any effect's cleanup of the component does so.

Four shapes, each with its `detail` in the key:

1. **`interval:<handle>`** (`interval:dropped` when the handle is dropped). A `setInterval` inside an effect whose
   cleanup does not clear it, or that has no cleanup. Not reported: an interval whose own callback clears it (a
   count-up that stops at its last frame); an effect that returns something the rule cannot read (`return stop`
   where `stop` is not a function of the component, `return subscribe(…)`).
2. **`again:<function>`**. A `setTimeout` that starts the function it sits in (`setTimeout(tick, n)` or
   `setTimeout(() => tick(), n)` inside `tick`), where the function is in an effect or an effect uses it. Reported
   when the cleanup does not clear the handle. Also reported when it does, but the function waits before it starts
   the timer again (an `await`, or a `.then` callback): while the request is out there is no timer to clear, and the
   answer starts the next round (Supabase `LiveButton`, 8bebf82). Silent when the restart sits under a test, or
   after an early return, that asks whether the run is still wanted: a name the cleanup assigns (`isActive = false`),
   an aborted signal, or a name that reads like one (`mounted`, `cancelled`, `disposed`, `stopped`).
3. **`spinner:<setter>`**. In an async function, a `setTimeout` whose callback calls a setter, started before an
   `await` of the same function, where the same setter is called again after the await. Reported unless
   `clearTimeout(handle)` is on every way out: in a `finally`, after a `try` that catches, or both in the `catch` and
   on the way through. Otherwise the timer can fire after the work is over, and its value is the last one.
4. **`unmount:<ref>`**. A timer kept in a ref's `.current` that no effect's cleanup clears, when it is a
   `setInterval`, or a `setTimeout` whose callback turns a state on or moves it (`setIdle(true)`, Outline `useIdle`,
   3cc39e6). A callback that only puts a state back off, or back to the literal it started with (`setCopied(false)`,
   `setLabel(null)`, `setState('idle')`), is not reported: it ends a note it showed, and fired late it changes
   nothing. It is also the fix `sm/timer-overlap` gives.

All four are advice. Numbers, on the seven public apps (57,000 files), every finding read:

| Shape | First run | Real | What changed | Now |
| --- | --- | --- | --- | --- |
| interval | 6 | 1 | five were count-ups that clear themselves at the last frame: no longer reported | 0 |
| again | 2 | 0 | both put their handles in a map the cleanup clears: no longer reported | 0 |
| spinner | 1 | 0 | the awaited call catches its own failure, so it cannot throw | 1 |
| unmount | 21 | 2 | seven had a cleanup given by name (`useEffect(() => clearTimers, [])`): now read; ten only put a state back off: no longer reported | 4 |

The 4 `unmount` findings left are all what the rule says, a timer no cleanup clears. Two do harm: Mattermost's user
search sends its filter to the store after the page is left, and Plane's `useAutoScroller` leaves an interval
running. The other two (Outline `Sidebar` and `useHover`) set a hover state on a component that is gone, which React
ignores. That is 5 findings on seven apps, 2 of them real. No shape reaches 10 findings at three real in four, so
none is an error.

Of the three mined `timer-leak` fixes the rule reports two before the fix and none after: Outline `useIdle`
(`unmount`) and Supabase `LiveButton` (`again`). The third label, Excalidraw 26d2296, is not a fix: that commit adds
the delayed spinner and its `clearTimeout` together, and the file before it has no timer.

Messages: interval, ``The `setInterval` on line 20 is started in an effect, and the effect's cleanup does not clear
`id`: it keeps ticking after the component is gone, and each new run of the effect starts one more.`` Again, after a
wait: ``\`fetchData\` starts itself again with `setTimeout` on line 56, after the await on line 55. The effect's
cleanup clears `timeoutId`, but while that wait is out there is no timer to clear: when the answer comes, line 56
starts the next round, and it goes on after the effect has ended.`` Fix: a flag the cleanup sets, asked before
starting again.

Not read yet: `requestAnimationFrame` loops; a timer started in a class component; a handle kept in a map or list.

#### 21.3.5 `sm/impure-updater`: an updater that does something twice (2026-12-11)

React calls a state updater (`setX(prev => …)`) twice in StrictMode during development, and may call it again when a
render is redone, so an updater may only work out the next value. The rule (`src/rules/impure-updater.mjs`, no table)
reads each updater passed to a setter of the component's own `useState` or `useReducer`, and what the updater itself
calls (a function written inside it, a timer's callback, is not run by it):

- **error**: another setter given an updater that does not give the same state twice (an append `[...t, x]`, a count
  `s + n`, a toggle), a reducer's `dispatch`, or a timer (`setTimeout`, `requestAnimationFrame`, a helper named
  `after…` or `schedule…`). The state ends up different, or changes again later.
- **advice**: a call that acts outside the state by its name (`report…`, `track…`, `on…`, `notify…`, `navigate…`):
  a report or a callback happens twice. One advice per component lists every such updater, key detail `outside`. A
  sound (`play…`) is not reported: it is heard twice only while developing, and an app that plays sounds plays many.
- **not reported**: a setter given a plain value (the same value twice), or an updater that gives the same result
  twice: it returns its argument or a value that does not read it, `Math.max(prev, x)`, `new Set(prev).add(x)`,
  `{ ...prev, k: v }`, a `filter`, or keeps its argument when a test of it says it is done
  (`prev.includes(x) ? prev : [...prev, x]`).

Message: ``The updater passed to `setItems` also calls `setTray`. React runs an updater twice in StrictMode
during development, and may run it again when it redoes a render, so this runs twice, and it does not give the same
result twice.`` Fix: keep the updater to the next value, decide the rest in the handler from the state the render read
(or a ref), and call the others there. Measured on a private learning app of 3,700 files: 28 errors, every one read by hand doubling something, and 88 advice,
one per component (121 one per updater, sounds included, before they were grouped). On seven public apps: none.

### 21.4 How a component is used by the files that render it (2026-12-04)

**Off by default (2026-12-04).** Prop findings from this index were right 0 times in 27 read on seven public apps, and
none of the mined fixes has this shape. They run only with `SM_EXPERIMENTAL=props`. The index stays, for the next rule
that needs to know how a component is mounted.

Whether a prop can change while a component stays mounted is decided where the component is rendered. `src/usages.mjs`
reads that. For a top-level component of the file being checked it finds every JSX element of the project that renders
it, and for each element it records:

- **what each prop is given**: a literal, the parent's own state (`useState`, `useReducer`, a pair from a store hook,
  `this.state`), data from a hook (`const { data } = useQuery()`, a selector, a context), a prop of the parent (with
  its name), or something else. A plain `const`, a `useMemo` and the names of a `.map` callback carry what they were
  worked out from. A function is never a value;
- **its `key`**, when it has one;
- **the tests it is rendered under**: `cond && <X />`, either arm of `?:` or `if`, a `switch` case, an earlier
  `if (…) return` of any function around it, and being handed to a call as a value
  (`dialogs.openModal({ content: <X /> })`). A test is `loading` when its text names a loading flag (`isLoading`,
  `ready`, `status`, …) or reads a name the element's props read (`user && <Form user={user} />`), `open` when it names
  showing (`open`, `visible`, `editing`, `tab`, `mode`, …), else `other`;
- **the parent**: the function or class the element is written in.

An element is matched to a component by following its tag through the file's imports with `resolve.mjs`, as 21.2
does: relative paths, `tsconfig` paths, workspace packages, `export … from`, `export *`, default exports, `lazy(() =>
import(…))`, and wrappers (`memo(X)`, `forwardRef`, `connect(…)(X)`, `const A = B`), through at most five files. A tag
whose import cannot be followed is not a site.

**Built on the first question.** One pass over the project's `.tsx`, `.jsx` and `.js` texts lists which files write
which tag names (tests, stories, `node_modules` and build folders are left out). A question parses only the files that
write the component's name, an export's name or its file's name. Each file's reading is kept in the cache folder by
the file's text (`use-<hash>.json`), like a summary of 21.2. Every file a question read goes into the `deps` of the
cache entry of the file that asked (7.3), so a parent that gains a `key` clears the child's finding on the next cached
run. A run where every file is a cache hit never opens the index.

**`sm/copied-once` for a prop** (advice). `useState(props.x)` with a used setter and no reset is reported when at
least one site shows the prop can change while the component stays mounted:

1. the prop is given the parent's state or a hook's data, or a prop of the parent that is in turn given one of those
   (followed two levels up);
2. the element has no `key`;
3. the element is not rendered under an `open` or `loading` test, and neither is every use of its parent (a dialog's
   body is as fresh as the dialog; looked up two levels).

Also silent: a prop that is called (`getAppData('currency')` is the parent's function, not a value), and a copy that
any effect writes (a dialog that stays mounted and puts the value in again when shown, often through a ref). No site
found (a page, a library's export, a tag that cannot be followed): nothing is said. The message names the parent and
its line, and `evidence` (5.2) has one line per site on the way: `` `Settings` renders `<NameField name={user.name} />` ``.

**`sm/stale-closure` for a prop** (advice, `detail` `prop:<name>`). A destructured prop first read after a wait is
reported when a site gives it the parent's state, directly or through a parent's prop. Props named like a callback
(`on…`, `handle…`, `set…`) and props that are called are not read. The effect and current-run exemptions of 21.3.2 hold.

**Measured** (vm-agent, 2026-12-04, the seven apps of 21.3.1 at their shallow clones):

- Copied props: 296 findings before any call site was read. 32 with the index as first built. 20 of those were read
  against the code and none was a bug: cell editors and dialog bodies mounted when shown by a parent further up or by a
  route, modal content handed to an open call, a wizard step that is the only writer of the parent's state, flags
  worked out from a function prop, a dialog that resets through a ref, and one unsure (Supabase's
  `UserImpersonationSelector` starts its level from the store and never follows it). The rules above for calls, early
  returns, called props and effects came from that reading and leave 10. They stay advice: 0 real of 20 is far from
  the 0.75 bar.
- Props read after a wait: 17 findings, 7 read, none a bug and one unsure. Six use the value from the press on
  purpose (a sheet that saves the job it was opened for). This matches the state `read` shape, which is advice for the
  same reason.
- The mined `missing-reset` fixes of `bench/recall` (three in Outline, five in Supabase, each checked at the commit
  before the fix and at the fix, on the files the fix changed): nothing reported before or after for any of them. None
  is a `useState(prop)` that a parent leaves mounted. `RenameQueryModal` already reset its form in an effect, guarded
  by `isDirty`; `StorageSettings` copies a request's data; the side-panel commit changes an `<input defaultValue>`;
  the rest are stores, a file input and a comment mark.
- Time on twenty (6,661 `.tsx`), two rounds, same machine: first check 23.5 s and 24.0 s before, 24.8 s and 24.7 s
  after; cached 1.64 to 1.76 s before, 1.69 to 1.81 s after.

**Not done.** A file that starts rendering a component it never rendered before does not make the component's cached
entry miss (only files read for the last answer are in `deps`); `--no-cache` and any edit of the component do. A
component wrapped by anything but `memo` or `forwardRef` (`observer(…)` in Plane) is not a top-level component to the
rules, so Plane has no finding of either kind. A parent that mounts a child through a route (`<Route render>`), a
registry or a portal manager is not seen as mounting it when shown. A `key` in a list counts as tied to every prop,
which hides a row that copies `item.name` under `key={item.id}`. The edit hook pays for the pass over the project's
texts when the edited file asks a question; that cost was not timed.

Tests (`test/usages.test.mjs`, fixtures in `test/fixtures/usages/`): a parent passing its state with no key (reported,
parent named, through a barrel), with a key, mounted while open (a default export under `memo`), handed to a call, a
parent that waits, a literal, a page nothing renders, a value handed down from a grandparent; a prop read after a wait
with a parent's state and with a literal; the cache after the parent gains and loses a key.

### 21.5 One handler run twice and three other gaps (2026-12-06)

From an outside review of 0.14.0 (`docs/research/neon-review-2026-12-06.md`, recommendation 2). Its claims were
checked against the mined fixes before anything was built.

- **`sm/late-answer`, one handler.** The three mined late-answer fixes (Outline `6a6987e` and `75a868e`, Plane
  `060fe8e`) have no second handler: the same search or load runs again while its request is out, and the older answer
  lands last. Reported when a handler awaits a call that leaves the page and then
  - writes state from the answer, and the request was asked with something that differs from run to run: a parameter
    of the handler, or what `useCallback` says the handler is made from; or
  - puts a busy value back that it set before the request, whichever answer that is.

  The handler must be one that runs again as its input changes: its name, its wrapper (`debounce`) or the prop it is
  given to says search, fetch, load, query, filter, change, input, select or tab, or the request is asked with a
  `search` or `query`. A handler named as a send (`save…`, `create…`) is `sm/double-submit`'s. It is left alone when
  anything in it tells runs apart: a name such as `requestId`, `latest…`, `signal`, `abort`, `cancel`; a comparison
  with a ref or a field (`run.current !== mine`); a return on a busy value before the request; a comparison of what
  was asked after the answer; an element disabled by a value the handler sets first. A write kept under the asked key
  (`{ ...details, [id]: answer }`) and a boolean switch with a default (`bustCache = false`) are not counted.
  On a class (a MobX store, a class component) the method must be named `search…`, `fetch…`, `load…`, `query…`,
  `filter…`, `suggest…` or `lookup…`. The busy form also needs the method to be called from two places, or from
  `componentDidUpdate`. The answer may be handed to the class's own method when that method is named as its landing
  (`this.onfetchIssues(response)`, `this.setRows(…)`).
  The key's detail ends in `:overlap`. Level: advice. On seven public apps it gave 22 findings; of 15 read, 5 are
  surely real, 6 are real only when the workspace or record is switched while the request is out, 2 are not, 2 could
  not be judged. The bar for an error is 10 findings with 0.75 real.
- **`sm/effect-race`, an unrelated cleanup.** A cleanup that can be read and only clears a timer or removes a listener
  does not stop the request, so the effect is still reported, as advice (3 findings, all one polling footer in
  Mattermost). A cleanup that writes anything, calls anything else, or cannot be read (`return stop`) silences it as
  before.
- **`sm/double-submit`, a request by its callee.** When 21.2 cannot say what the awaited call does, the name alone no
  longer makes it a send. The callee must look like a request: `fetch` or a client; a method of something named as a
  way out (`api`, `…Service`, `client`, `store`); `mutate`; a function handed in by props or taken from a hook's
  answer; or a function of the file that makes such a call. A bare imported name is not one. Six findings on the seven
  apps are gone: `getCroppedImg` twice, `generateAppleSecretKey`, two settings loads named `post…`, and one story's
  send with an idempotency key.
- **`sm/stuck-wait`, never put back.** A busy-named value (the `BUSY` names) set to `true` in a handler before a call
  that leaves the page, when no write anywhere in the component gives it another value, the component's drawing reads
  it, its setter is not handed to anything else, and the handler does not leave the page or close what shows it
  (Plane `2cd5dbcd0`). Advice: 1 finding on the seven apps.

Recall on the mined fixes (`bench/recall/score.mjs`, file alone): late-answer 0 of 3 before, 3 of 3 after (Plane
`060fe8e` is not pinned to a file; three of its store files were scored by hand); stuck-wait gains Plane `2cd5dbcd0`;
every fix found before is still found, and none is still reported after its fix that was not before.

Not built: an effect that calls a component function which makes the request (Supabase `1bd15e4`); a handler that
uses `.then` in place of `await`.

### 21.6 Checks for one store library each (2026-12-06)

From the same outside review (`docs/research/neon-review-2026-12-06.md`, recommendation 5): about a third of the mined
state bugs sit in a store (MobX, a query cache, Redux), not in `useState`. The review named three fixes as examples.
Each was read before anything was built, and none is the shape it was named for:

- Mattermost `20f0ed9` is not TanStack Query. It is a Redux thunk that clears a comment draft before a slash command
  runs and does not put it back when the command fails.
- Outline `70ef12b`: the component was already an `observer`. It read a field that was not observable (`editor`), and
  the fix made the field observable.
- Mattermost `da7127f`: no request action was dispatched before the await. The fix adds both the request action and
  the failure action.

So none of the three rules below can report a mined fix, and recall on the store fixes (`bench/recall/score.mjs`, the
32 fixes labelled `where: store` in five apps) is the same before and after: 7 found. What decides each rule is what
it reports on the seven public apps (Twenty, cal.diy, Excalidraw, Outline, Supabase, Plane, Mattermost; about 57,000
files), every finding read against the code.

#### 21.6.1 `sm/no-rollback`: written, not shipped

A TanStack Query mutation (`useMutation`, tRPC's `x.useMutation`, `mutationOptions`) whose `onMutate` writes the cache
(`setQueryData`, `setQueriesData`, tRPC's `setData` and `setInfiniteData`), with no `onError` that writes or
invalidates it and no `onSettled` that does. The pattern asked for is TanStack's own:
https://tanstack.com/query/latest/docs/framework/react/guides/optimistic-updates#updating-via-the-cache. An `onError`
or `onSettled` written elsewhere (`onError: rollback`), and options with a spread, are left alone.

0 findings on the seven apps. They hold 6 optimistic mutations that write the cache (cal.diy 4, Supabase 2), and all 6 roll
back in `onError`. With no finding and no mined fix, the rule is not shipped. `src/rules/no-rollback.mjs` and its test stay;
it runs only under `SM_EXPERIMENTAL=stores`.

#### 21.6.2 `sm/not-observed`: a component reads a MobX store while rendering and is not an observer

A component (a top-level function with a capital name that returns JSX) reads an observable field of a MobX store in
its render and is not wrapped in `observer(…)`: MobX renders only observers again, so the component keeps the value
it read first (https://mobx.js.org/react-integration.html). Advice.

- **What is a store's observable field** is read from the store's class, not guessed from a name. `facts.observed`
  (`src/facts.mjs`) resolves the import of a hook (`useStores`, `useUser`) or of a store object, follows imports two
  files on (type imports too, so a hook's `IUserStore` leads to its class), and collects from every class: members
  under `@observable` or `@computed`, the keys `makeObservable(this, { … })` marks `observable` or `computed`, and every
  non-function field and getter of a class that calls `makeAutoObservable(this)`. The files read are the finding's
  dependencies in the cache.
- **What is a read.** `const { count } = useTodos()` when the name is observable in the hook's own file or the one it
  imports; `store.field` and `store.part.field` for a store from a hook, a part taken by name (`const { ui } =
  useStores()`, `const ui = stores.ui`), or an imported store object's own field. A callback that runs while rendering
  (`map`, `useMemo`) counts. A handler, an effect and any other function do not: they read at that moment.
- **Not a read:** a method called (`todos.add(…)`), a member handed to an `on…` attribute, a write, and `id`, `key`
  and `uuid` (they do not change while the thing is the same thing). What a call hands back (`documents.get(id)`) is
  not followed.
- **Already an observer:** wrapped where it is written (`observer(function …)`, `inject(…)`), named inside an
  `observer(…)` call anywhere in the file (`export default observer(Row)`), or drawing through `<Observer>` or
  `useObserver`.

One finding per component, at the first read; `detail` is `<hook or import>:<field>`.

On the seven apps: 14 findings (Outline 10, Plane 4), 3 real. Real: Outline's `SearchHighlightChip` reads `editor`
from the document context before the editor has mounted and its click handler keeps that first value; `EmojiPanel`
reads the custom emojis through a computed while the list is still being fetched; the Zapier settings page keeps the
theme it opened with. Not real, by kind: a parent that is an observer renders the component again anyway (2); the
value is settled before the component can be on screen, such as a team's name or data a modal needs (7); the
component is gone in a moment (2). The first form of the rule reported 20: two came from hooks that are not store
hooks (the reader followed three imports) and five from ids. It stays advice: 3 of 14 is far from three in four.

Not built: a prop that holds a model (`function Row({ document })` reading `document.title`), which is where most
missing observers are and needs types to see.

#### 21.6.3 `sm/no-failure-action`: written, not shipped

A Redux thunk (any async function) that dispatches a request-started action as its own statement before an await
(`{ type: X_REQUEST }`, also `PENDING`, `LOADING`, `START`; a creator named so; `setLoading(true)`), where a failure
dispatches nothing: the await is in no `try` whose `catch` or `finally` dispatches, has no `.catch`, no later dispatch
under a test names a failure or an end, and no dispatch follows a `try` whose `catch` lets the function go on. A
loading flag set by a setter, a class field or Zustand's `set({ … })` is `sm/stuck-wait`'s (21.5) and is not read here.

On the seven apps this shape is nearly gone: 2 request dispatches in all (Mattermost's login and logout), both
handled. 0 findings after the first run's one false alarm (logout's empty `catch` is followed by the success
dispatch) was fixed. With no real finding and no mined fix, the rule is not shipped; it runs only under
`SM_EXPERIMENTAL=stores`.

## 22. Onboarding a codebase that may not be edited (2026-12-03)

In most teams an agent or a tool may not edit source files to add a table. Everything sm needs lives in `.state/`, and
sm keeps the tables in step with the code at three points: the agent's edit, the commit, and CI.

### 22.1 `sm init [--claude] [--git] [--ci]`

Runs where `.state/config.json` may not exist yet (the repository root, from git when inside one). It writes:
- `.state/config.json` when absent: `mode: "config"`; `include` the source folders found (`src`, `app`, `apps`, `lib`,
  `packages`, `pages`, `components`, `client`, `server`; the whole tree when none), every TS and JS extension; `exclude`
  tests, stories, mocks, fixtures, builds, declarations, generated and minified files.
- a generated table for every machine `check` reports (22.2, `drafted`), and `.state/generated.json`.
- `.state/baseline.json` when absent: today's error keys, so a team starts from where it is.
- `.state/hooks/pre-commit`, `.state/hooks/claude-settings.json`, `.state/hooks/github-workflow.yml`, and
  `.state/.gitignore` (the cache and the log are the machine's, not the repository's).
Each flag wires one of them where it runs, never over a file that is there: `--claude` merges the hooks into
`.claude/settings.json`, keeping every hook already there; `--git` writes `.git/hooks/pre-commit` unless a hook manager
owns the hooks (`core.hooksPath`, `.husky`, `lefthook.yml`) or a pre-commit hook exists, and then says the line to add;
`--ci` writes `.github/workflows/sm.yml` when absent. The hooks call `./node_modules/.bin/sm`: the package named `sm` on
npm is someone else's, and `npx sm` from outside a project with sm installed would fetch it. The answer lists each step
with what it wrote, how long the generated tables and the baseline took, and what is left to wire.

### 22.2 `sm sync [files…] [--staged] [--check] [--stage] [--hook]`

For the files given (all included files when none; the staged ones with `--staged`), and every sidecar bound to them or
to a file that is gone:
- **drafted**: a machine `check` reports (`sm/implicit-machine`) gets a sidecar drafted from the code (18.5, drafting
  only what is reported, so a tab bar gets none).
- **moved**: a sidecar whose binding no longer resolves (`machine-owner-missing`, `machine-field-missing`,
  `machine-file-missing`) is bound to the fresh draft most like it: the same field or flags (3), the same owner (2), the
  same file (1), and the share of states they have in common (up to 3). The best must score 3 or more, share a state, and
  beat the next. A generated, untouched sidecar takes the draft whole; an edited one keeps its table and gets only the
  new binding.
- **updated**: a generated sidecar whose text still has the hash in `generated.json` is redrafted from its code (as if
  it had no table) and rewritten when the draft differs; the action says what changed.
- **removed** and **orphaned**: a broken sidecar with no match is deleted when generated and untouched; an edited one is
  left and reported.
`generated.json` holds `{ tables: { id: hash } }`: the first 16 hex characters of the SHA-256 of the text sync wrote. A
sidecar whose text no longer has that hash is a person's. `--check` writes nothing and exits 1 when anything would
change (CI). `--stage` adds what it wrote to git's index (the pre-commit hook). `--hook` reads Claude Code's PostToolUse
JSON and syncs the edited file. The answer: `{ actions: [{ id, action, file?, from?, to?, why? }] }`.

A generated table describes what the code does; until a person adopts it (edits it), its shape is not a decision, so the
graph checks on it (`sm/graph-*`) are advice, not errors. A wizard's last step has no way back, and is meant to.

### 22.3 What the agent reads

`sm check --hook` (19.3, 8.1), after an edit:
1. where `.state/generated.json` exists, syncs the edited file first;
2. checks the file, with the baseline;
3. reads the file as committed (`git show HEAD:<file>`), analyses it alone, and takes its error keys (without the
   ordinal) as a multiset: a finding now that matches one of those is not the edit's. With no HEAD the file is new and
   every finding is the edit's; outside a repository the old behaviour holds (all are);
4. writes to stdout, as `additionalContext`, what the edit changed in behaviour (against HEAD, sidecars included), what
   sync did, and a count of the findings that were there before; exit 0 when the edit brought none;
5. otherwise writes the same context and the edit's findings to stderr as text, and exits 2:
   ```text
   Your edit to <file> brought <n> finding(s):

   <file>:<line>  <rule without sm/>
     <message>
     Fix: <fix>
   ```
A failure of sm inside the hook writes one line (`sm could not check this edit (…); the edit stands.`) and exits 0.
`sm check --text` prints the error findings in the same form, with the number the baseline kept. The JSON forms are
unchanged.

### 22.4 The baseline follows a moved file

A baseline key names its file. When that file no longer exists, a finding with the same rule, owner and detail in any
file is the same finding moved with its code, and is kept as known (once per key).


### 22.5 Flights in generated tables: `sm prove` after `sm init` (2026-12-04)

`sm prove` checks a machine that has a flight or a promise (15.1). A generated table had neither, so after `init`
every table was `skipped`. And a table alone could not say what a team's code does with a late answer: for a sidecar
with no token the model let the table decide whether an answer is taken, while the code (`setStatus('done')` after an
await) writes whatever the state is.

**The draft.** A state an awaited answer comes home to (18.5, `waits` of kind `answer`: the write stands after an await
in its function, or in a `.then`/`.catch`/`.finally` callback) gets `"flight": "<function>"`, and the table gets
`"flights": { "<function>": { "ifLeft": "drop" } }`. `drop` is the expectation that an answer whose state was left does
nothing; `prove` says whether the code keeps to it. A second state the same function waits in is `<function>2` in a
phase table (its second await); in a flag table it is the same flight, met in each combination the wait can begin in:
the combinations that fit every flag as the function knew it when it began to wait, not only the flags the step
writes (a step is drafted from more states than that, 18.5). Where two functions wait in one state, the first by name
stands for both: a state has one flight.
A timer's, a frame's or a listener's callback is a wait of kind `timer` and gets no flight: the code holds a handle it
can clear, and `sm/timer-overlap` (21) reads that.

**What the model reads from the code**, for a sidecar-bound machine with no `binding.token` (every generated table; a
hand-written sidecar without a token too). In-file machines and sidecars with a token get the model of 16.4 unchanged.

- `pushes`: every event the code is not known to send only as an answer can be sent at any moment, also out of a
  state with a flight (a Cancel button drawn while loading). An event sent only as an answer is sent out of a state
  with no flight (its wait is not in the table) and only lands out of a state with one: a `.catch` and the write after
  the await are two ends of one answer, never both.
- A write is the events to its target that carry its method's name, when any do (a generated table names each event
  after the function that writes it): `_download()` writing `'idle'` is `download`, not every event that ends in
  `idle`.
- `unguarded`: an answer event whose write runs with nothing that says its wait is still wanted. Field form: the
  write is `sm/source-unknown` with a home (13.4), it is an answer's step, and no test between the wait and the write
  asks whether this run is the current one (a run number, a ref's `.current`, an abort or cancel flag: the test
  `sm/late-answer` uses, spec 21). Flag form: the same for a flag step (18.5) whose own flags are known only by their
  home; a step is the events between the states it joins.
- `forced`: what such a write makes of each state it can land in: the state it names (field form), or the
  combination its flags make of the one that holds (flag form). A state the step's own test rules out (`if
  (!this.closed) this.disposing = false`) is left as it is.

**The model.** An unguarded answer that lands in a state other than its home, and that the state does not take by the
table, moves the machine to what its write makes of that state; `last.kind` is `"stale"`, so `noLateMove` breaks and
the story's last line is "the late `<flight>` answer `<event>` lands in `<state>`, which it does not belong to, and
moves it to `<state>`". A write that leaves the state as it is, is no move. Any other answer lands at home only: with
no token in the table the model cannot tell one run from the next, so an answer the code guards (a request id checked
after the await) is taken to be dropped once its state was left. In the flag form an answer is at home in every state
that takes its event, the states where the flags it writes are as they were when its wait began: another flag moving
meanwhile does not end the wait. A wait in the first state has its answer out from the start (the code can ask
before any move).

**The finding.** `sm check` reports a broken `noLateMove` as `sm/stale-answer` (15). For a machine with `unguardedAt`
the finding's file and line are the code's write, the line a person can fix; its key stays
`sm/stale-answer|<sidecar>|machine:<id>|<id>|1`, so a baseline matches whatever line the write moves to. The fix for a
sidecar with no token is in the code: `` Ignore an answer that is no longer current: keep a run number in a ref, take
one before the await (`const mine = ++run.current`), and set `<field>` only when it is still the latest (`if
(run.current !== mine) return`); or abort the request when the state is left. `` (a class or module: a run number on
the owner). It never says to add a token to the table. In the flag form the finding is advice, as every flag rule is
(13.5: the flags are a projection).

`sm/late-answer` (21) for the same owner and field steps aside when the model reported the stale answer, so one bug
is one finding, with its steps. It is not switched off: with `--no-prove`, or for a field with no flight, the pattern
still reports. A baseline that holds the late-answer's key, and a committed file the edit hook compares with, count
the stale-answer that stands for it as known.

**Stated limits.** The model has no "the request fails" step, so "every wait ends" stays `sm/stuck-wait`'s to report.
Leaving a wait and starting it again while the first answer is out is not reported (the answer lands in a state of the
same name); `oneAtATime` is not a default. `ifLeft: "drop"` is intent written by a tool: the `open` list says so.

### 22.6 A way out turned off while a request is out (2026-12-11)

The model lets the person send an event at any moment. Code often turns a way out off while its request is out:
the request's function sets a flag before its first wait and clears it after (`setLoading(true); try { await
save() } finally { setLoading(false) }`), and the way out cannot be reached while the flag is up. `factsOf` reads
this as `held`: per event, the flights that hold it.

- **The flag.** A boolean field (a class field, a `let`, a ref, a React state) set to `true` in a flight's function
  before its first wait, on every path (not inside an `if`, `?:`, `&&` or `case`), never set to `false` again before
  the last wait (a `finally` included), and set to `false` after the last wait. A wait is an `await` or a promise
  chain (`.then`, `.catch`, `.finally`); a write in an answer's callback comes after every wait
  (`await save().finally(() => setLoading(false))`). The flight's function is the one `draft` named it after
  (`handle_verify` for `handleVerify`, a `useCallback`'s constant, an inline handler's attribute; a numbered flight is
  its function's second wait). Any other flag holds nothing.
- **Held.** A write that sends the event cannot run while the flag is up: an `if (flag) return` (or `throw`) before
  it in its function or its `case`, the write inside `if (!flag)` or in the `else` of `if (flag)`, with no wait
  between that test and the write; or its function is the handler of an element drawn `disabled={flag}`: inline, or
  a named function (`onClick={goBack}`, `onClick={this.goBack}`) whose every use is a handler of an element the flag
  disables. A function used any other way (called from another function, passed to a listener) is not held by the
  button. A callback run at once inside a held function (`startTransition`, `flushSync`, `forEach`, `map` and the
  other array methods) is held with it; one run later (a timer, a listener, an answer's callback) is not. A test that joins flags with `||` (or `&&` under `!`) counts each.
- **Every send.** Every write in the owner that sends the event is read, at any depth: methods, inline handlers,
  `useCallback`, effects, listeners, timers. The event is held only when every one of them is.
- **In the model.** An event every send of which is held is not sent while the machine is in the waiting state of a
  flight that holds it. After a timeout the machine has left that state, so the way out is open again, though the
  answer may still come. Both models (TLA+ and Spock) carry the same rule.
- **Where.** A table bound to code in a sidecar, without a token. A table in the file, one with a token, and the
  flag form are not read for `held`: their ways out are all sendable, as before.

**Stated limits.** A flag cleared after the last wait in only some paths (a `.then` but not a `.catch`) is read as
cleared. A `disabled` written as a call (`disabled={isBusy()}`) or spread from props is not read.

## 23. Faults with no backend: `sm fault` (2026-12-06)

Some state bugs show only when a request fails, answers late, answers out of order, or is sent twice. A normal run
rarely does any of these, and a static check cannot see most of them. `sm fault` runs the page in Chromium, answers
every request itself, breaks requests one way at a time, and reports what the page then does that it does not do on a
normal run. It needs no backend, no database and no login. Design: `docs/lld/fault-injection.md`; this section is what
is built (phase 1).

Playwright is an optional peer dependency. Only `sm fault` loads it, by dynamic `import()`; without it the command is
a usage error (`no-playwright`, exit 2). `sm fault` needs no `.state/config.json`. `SM_CHROMIUM` names a Chromium to run
instead of the one Playwright downloaded.

### 23.1 The plan

`sm fault run [--plan <file>] [--dir <folder>] [--url <url>] [--only <kinds>] [--out <folder>] [--format …]` reads a
plan, `.state/fault/plan.json` unless `--plan` names another:

```json
{
  "dir": "dist",
  "file": "src/Invite.tsx", "line": 12,
  "ready": "text=Invite a teammate",
  "routes": [
    { "match": "POST /api/invites", "json": { "id": 41 } },
    { "match": "GET /api/search", "query": { "q": "pa" }, "json": { "items": [] }, "status": 200, "delayMs": 0 }
  ],
  "probes": [
    { "kind": "double-trigger", "name": "invite twice", "prep": [], "trigger": [{ "click": "#invite" }] }
  ]
}
```

- `dir` is a folder of built files (a Vite `dist`, a static Storybook). They are served from `http://sm-fault.localhost/`,
  a secure context, with no server process. `url` instead names a page on a local server that is already running; a
  full `url` with `dir` picks the page inside the folder.
- `routes` are tried in order. `match` is `METHOD /path` with a glob for the path; `query` narrows it. An answer is
  `json` or `body`, with `status` (200) and `headers`. A request on another origin is answered with the CORS headers a
  browser asks for. Routes with the same match answer in order, one per request (23.9), and a GraphQL route names its
  operation with `op` and may ask for variables with `vars` (23.9).
- A request with no route and no file is aborted and listed in the answer's `unmatched`. Nothing leaves the machine.
- A probe is `prep` steps (run normally), then `trigger` steps (run with the fault). A step is `{click}`, `{fill, value}`,
  `{type, value}`, `{press}` or `{wait}`; `click`, `fill` and `type` take a Playwright selector.
- `file` and `line` (on the plan or a probe) are where findings point. Phase 1 does not find the line itself.
- A plan covers more than one page. A probe may carry `url`, the page it starts on (a full URL, or a path read against
  the plan's `url`), and `ready`, a Playwright selector or `text=…` that means that page is drawn. A probe's values win
  over the plan's. See 23.10.
- A probe may carry `label`, the control's name as a person sees it ("Create new Task"). A finding's message starts
  with it, and a probe's `file` and `line` are the finding's place (a `file` with no `line` is line 1 of that file).
- A step waits up to 15 s for its control; `stepTimeoutMs` on the plan changes that, and `timeout` on a step changes
  it for that step. The page has 30 s to load; `loadTimeoutMs` on the plan changes that.
- `quietMs` (1500), `busyHoldMs` (6000) and `judgeMaxMs` (15000) on the plan set how long a failed request's page is
  watched before it is judged (23.4).

### 23.2 The four faults

| Kind | What is done to the trigger's requests | Reported |
| --- | --- | --- |
| `fail-once` | Each endpoint's first request is answered 500 (`transport: "abort"`: the connection fails), and the next one is answered normally, so an app's own retry gets through. `times: N` fails it N times in a row first, which shows what the app does when its retries run out. `endpoint` limits it to one. | 23.5: stuck-busy, unhandled-failure, blank-on-fail, crash |
| `slow` | The first is held `delayMs` (1200), and the steps do not wait for the page between them. | crash |
| `reverse-order` | The first is held; later ones to the same endpoint are answered; then the first is let go. | stale-view, crash |
| `double-trigger` | The first mutating request is held, and the last step's control is pressed again 50 ms later, as a person would: a disabled or covered control refuses the press. `after: "response"` presses again right after the first answer. | duplicate-mutation, crash |

An endpoint is the method and the path with numbers and ids replaced (`DELETE /issues/:id`). A GraphQL request adds
its operation (`POST /graphql CreateOneTask`, 23.9), and only a `mutation` counts as mutating.

### 23.3 A probe is three runs

Each run is a fresh browser context: first the steps with no fault, then the same steps with the fault and, if that
shows something, the fault once more; only what shows both times is a finding (`reproCount: "2/2"`); the rest is counted in
`flakySuppressed`. The third run is recorded as a Playwright trace.

A probe whose steps did not run (a selector that is not on the page, `ready` that never showed) was not checked. Its
entry in `probes` has `status: "not-run"` and a `reason` (`the steps did not run with no fault: locator.click: Timeout
15000ms exceeded.`), where a probe that ran has `status: "ran"`. Steps that ran with no fault and stopped under the
fault are `not-run` too. The run then exits 2, whatever the other probes found, and the text format names each one
first. A probe that ran lists the endpoints its fault met in `faulted`.

Two more cases are `not-run`, because the fault tested nothing (23.11):

- **The fault met no request.** The steps ran and sent nothing the fault is for. The reason names the endpoint, what
  the steps did send, and how many requests had no route: `no request met the fault: the steps sent no
  \`POST /graphql CreateOneTask\`. The page may not be drawn as it was when the probe was recorded: 14 requests had
  no route.` One exception: a `double-trigger` whose press sent only a query to its endpoint ran, and has nothing to
  repeat.
- **The second look did not happen.** The first faulted run showed something, and in the run that should confirm it
  the steps did not run or no request met the fault. That is not a flake to drop: the reason starts `the fault showed
  sm/runtime-stuck-busy once, and the second run could not confirm it`.
- **The page threw before the first step.** An uncaught error while the page drew means it is not the page the probe
  was written for. A `ResizeObserver loop` notice is not counted.

### 23.4 When the page has settled

The page is read only when no answer has been on its way for 250 ms and the document has not changed for 250 ms, read
after two frames, with a ceiling of 4.5 s. What sm puts in the page only watches: the last change, uncaught errors,
unhandled rejections. It answers nothing and replaces nothing. It also sets `globalThis.__plumbInterceptOff = true`
before the page's scripts run, so React Plumber's dev overlay leaves the requests to Playwright.

**Before the first step** the page must be drawn. It has `loadTimeoutMs` (30 s) to load; a dev server that hands
out thousands of modules to each fresh context on a busy machine needs more (23.11). With `ready`, sm waits as long again for it to show; if it never does
the probe is `not-run`. With no `ready`, sm waits until the page has no request in flight and has started none for
1000 ms, up to 30 s, then goes on. This count is every request sm answers, from a route, a file or the page's own
server; an event stream or a web socket is not counted. A page that polls never goes quiet: give it `ready`.

**Requests that are not waited for.** A real page is never silent, so three kinds of request do not hold a wait
open (23.11):

- one that no route answers. sm aborts it and the app sends it again for ever. It is still listed in `unmatched`;
- one that has been out for 5 s, or that was already out when the trigger began: a stream or a long poll;
- after the trigger, one to an endpoint the page had already asked for before it. That is the page's own loading and
  polling. The endpoint the fault is for always counts, so a retry is seen.

**After a failed request** an app may send it again. Under `fail-once` the page is read only when no request is in
flight and none has started for `quietMs` (1500). If a control is still busy then, it is watched for `busyHoldMs`
(6000) more; a request that starts in that time is a retry, and the wait begins again. `judgeMaxMs` (15 s) ends the
watch either way. A retry that is answered and frees the control is the app handling the failure: nothing is
reported. If the ceiling comes while a request is still out, stuck-busy is not reported. Here the document does not
have to be still: it is given 1.5 s to draw, so a toast that counts down for 6 s does not delay the check.

### 23.5 Rules

Every rule compares the faulted run with the run that had no fault. A button that was already disabled, or an error
the page always logs, is not reported.

| Rule | Level | Fires when |
| --- | --- | --- |
| `sm/runtime-stuck-busy` | error | After a failed request a control is disabled or busy (`aria-busy`, a progress bar, a spinner class) that was free before the press and is free after the same press with no failure. It is judged after the app's retries have ended (23.4). The message names the control by its words (`the button "Saving..."`), with its place only when that starts at an id. |
| `sm/runtime-unhandled-failure` | error, or advice | After a failed request a promise rejection was caught by nothing. Error when the page also looks exactly as before the press (the person is not told); advice otherwise. |
| `sm/runtime-blank-on-fail` | advice | After a failed request the page has no text, where the normal run had 20 characters or more. |
| `sm/runtime-duplicate-mutation` | error | The second press sent the same `POST`, `PUT`, `PATCH` or `DELETE` again with the same body (keys sorted, UUIDs and clock times replaced), where one press sends one. Not when each request carries its own idempotency key. Also when one press alone sends it twice. |
| `sm/runtime-stale-view` | error | Two requests to one endpoint were out. The newer answered first and its words were on the page; when the older answered, those words left and the older answer's words came. The normal run ends on the newer words. Only words that one answer has and the other has not are used. |
| `sm/runtime-crash` | error | An uncaught error under the fault that the normal run does not throw. |

### 23.6 The answer

JSON: `{ command, findings, probes, notRun, flakySuppressed, unmatched, ms, schema }`. A finding has sm's shape (5.1), so
`--format text|github|sarif` and a baseline read it as they read `check`'s, plus
`runtime: { confirmed, perturbation, endpoint, reproCount, trace, replay }`. The key is
`rule|file|probe name|endpoint|ordinal`. Exit 2 when any probe did not run (23.3) and for a usage error; otherwise 1
when any finding is an error, else 0.

`sm fault run` writes `finding-N.replay.json` (the plan cut down to the one probe) and `probe-N.trace.zip` into `--out`,
`.state/fault/runs/<time>/` by default; nothing is written when there are no findings.
`sm fault replay <finding.replay.json> [--headed] [--trace]` runs that one probe again.

### 23.7 Proof and limits

Four fixture pages, each before and after its fix (`test/fixtures/fault/`, `test/fault.test.mjs`): reported before,
silent after. The test skips where Playwright is not installed.

Three fixes mined from open-source apps that `sm check` 0.14.0 does not report (`bench/fault/`, results in
`bench/fault/results.json`): the real component, mounted with no backend, as it was before the fix and after it, three
runs each. All three were reported 3 of 3 before and 0 of 3 after: a stale invoices page (supabase `1bd15e4`,
reverse-order), a debug request sent twice (supabase `dfc8793`, double-trigger), a failed delete nobody is told about
(plane `ae2e1a4`, fail-once). One run of one probe took 2.7 to 4.2 s.

**Stated limits.** The plan is written by hand: sm does not yet pick the triggers, find the line, or build answers from
a HAR, a schema or types. `slow` reports only a crash. `reverse-order` cannot tell two answers apart when they carry
the same words. A page that never stops changing reaches the 4.5 s ceiling and stuck-busy is then not reported. One
browser, one probe at a time. Not built from the design: `sm fault record` (React Plumber's overlay records, 23.8), the early-idle and
unfilled-form rules, `--serve`, a `fault` block in `.state/config.json`.

### 23.8 The scrubber

A plan made from real answers must not carry what was secret in them, and must keep what the page reads. `src/fault/scrub.mjs`
is the one place that decides: React Plumber's recorder runs it on every answer before anything is written to disk, and
`sm fault scrub [<plan>] [--check]` runs it on a plan file in place (`.state/fault/plan.json` by default). It needs
nothing from Node, so it also runs in a page.

- **Headers** that say who is asking are dropped: `authorization`, `cookie`, `set-cookie`, and any whose name holds
  `token`, `key`, `secret`, `session`, `auth`, `csrf`, `signature`.
- **A field is a secret by name** only when the name says so outright: `authorization`, `cookie`, `set-cookie`,
  `password`, `passwd`, `passphrase`, `secret`, `token`, `jwt`, `apiKey`, `accessKey`, `privateKey`, `clientSecret`,
  `sessionId`, `sid`, `pin`, `otp`, `cvv`, `cvc`, `ssn`, in any case and with any separators (`api_key`), and a longer
  name that ends in `token`, `password`, `secret`, `apiKey`, `accessKey`, `privateKey` or `sessionId` (`refreshToken`,
  `login_token`, `newPassword`). Its text becomes `"<redacted>"` and its number `0`. An object under such a name is
  scrubbed field by field, so in `accessToken: { token, expiresAt }` the date is still a date.
- **A name that only might be a secret is left alone:** `key`, `cursor`, `id`, `__typename`, `session`, and a token
  that pages a list (`nextPageToken`, `continuationToken`). The page reads these values to draw itself. A real secret
  under such a name is still found by its shape.
- **A value is a secret by shape** wherever it stands, in JSON, a text body, a header, a query or a path: a JWT, a
  `Bearer`, `Basic` or `Token` value with a digit in it, the API keys of the common services, a private key block, the
  password in a URL, and an unbroken run of 32 or more characters that is random: not a UUID, not all hex (an id or a
  hash), not base64 of a JSON object or list (a cursor), and not made of words (`IS_JUNCTION_RELATIONS_ENABLED`,
  `workspaceMemberV2ForeignKey…`, a slug). A UUID inside a longer name is taken out before the rest is judged.
- **An email** becomes `someone+<6 hex>@example.com`. The hex comes from the address, so one address is the same
  stand-in in every answer, every variable and every run, and rows that join on it still join.
- A **query** value that is a secret no longer narrows the route; a **path** part that is one becomes `*`. A route's
  `vars` are scrubbed as its answer is. The words a probe types into a password field are replaced.

The answer is `{ command, changes, leaks, receipt, said, written, schema }`. `receipt` counts what was taken out and
`changes` is its total. A second pass over a scrubbed plan changes nothing: `changes` is 0 and the file is the same
byte for byte. `--check` writes nothing and exits 1 when the scrub would change anything.

Proof, through the real command (`test/fault-scrub.test.mjs`): a plan holding 17 made-up secrets of every kind above
comes out with none of them, and what was not secret is unchanged. A second plan holds what 50 real answers from a
GraphQL app (Twenty) were made of: base64 cursors, feature-flag keys, component keys, `__typename`, UUIDs, a 32-hex
checksum, a path made of two UUIDs, a 56-character file name, and two JWTs and three people's addresses beside them.
With the addresses and the tokens put back, the scrubbed plan equals the recording value for value. Version 0.14.0's
first scrubber blanked 579 of those values in the real recording and the replayed page crashed.

**Stated limits.** A hex string is never a secret by shape, so a hex session id is caught only under a name like
`sessionId`. Of 20,000 random strings of each kind, the shape test missed 0.04% to 0.2% of base64, base62 and base32
ones and 1.5% of lower-case base36 ones (they read as words). A cursor is kept whole, with whatever its JSON holds. A token the
page itself decodes (a JWT it reads the expiry from) is replaced by `<redacted>` and the page may not accept it. A
secret of a kind not listed here is not found: read a plan before committing it.

### 23.9 GraphQL: one endpoint per operation

A GraphQL app sends every request to one path. With one route for `POST /graphql` a plan held one answer for all of
them, and a replayed page read the wrong answer and crashed. So the operation is part of the endpoint.

- **A GraphQL request** is one whose body is a JSON object with a `query` document (or an `operationName` with
  `variables` or `extensions` and no document: a persisted query). Its operation name is `operationName`, else the
  first named operation in the document. Its **endpoint** is `METHOD /path OpName`: `POST /graphql CreateOneTask`. With
  no name it is the method and path alone.
- **It is mutating only when its operation is a `mutation`.** A `query` sent by POST is not, so `double-trigger` does
  not hold it and `sm/runtime-duplicate-mutation` does not count it. The kind is read from the document, outside every
  brace, so a field called `mutation` or a word in a string is not one. A persisted query has no document to read, and
  the method decides as before.
- **A route may carry `"op": "CreateOneTask"`** and then answers only that operation. `"match": "POST /graphql
  CreateOneTask"` says the same. A route with no `op` answers any request to its path, GraphQL or not.
- **A route may carry `"vars": { … }`** and then answers only a request in which each of those variables is there and
  deep-equal. Variables the route does not name are not looked at.
- **Several routes may share a match and op.** Among the routes a request fits, the first whose `vars` match wins. With
  none, the routes with that match and op and no `vars` answer in order, one per request, and the last one answers
  every request after that. This holds for any routes with the same match, not only GraphQL ones: two `GET /api/items`
  routes are the list before and the list after. A preflight takes no turn.
- **A probe's `endpoint`** may be the full key (`POST /graphql CreateOneTask`): the fault then meets that operation
  alone. `POST /graphql` still means every operation on the path. `reverse-order` pairs two requests of one operation.
- **A batch** (a body that is an array of operations) is answered only by a route with no `op` and no `vars`, which
  answers the whole batch. Otherwise it is in `unmatched` as `POST /graphql (a GraphQL batch)`. An operation with no
  route is in `unmatched` by name: `POST /graphql Viewer`.

```json
{ "match": "POST /graphql", "op": "Tasks", "vars": { "q": "pa" }, "json": { "data": { "tasks": [] } } },
{ "match": "POST /graphql", "op": "Tasks", "json": { "data": { "tasks": [{ "id": 1 }] } } },
{ "match": "POST /graphql", "op": "Tasks", "json": { "data": { "tasks": [{ "id": 1 }, { "id": 2 }] } } },
{ "match": "POST /graphql", "op": "CreateOneTask", "json": { "data": { "createOneTask": { "id": 2 } } } }
```

Proof (`test/fixtures/fault/gql.html`, `test/fault.test.mjs`): a page with one `/graphql` endpoint and three
operations, the queries `Viewer` and `Tasks` and the mutation `CreateOneTask`. It is drawn from the routes above. A
`fail-once` aimed at `POST /graphql CreateOneTask` fails the mutation and not the `Viewer` query sent with it. Pressing
a button that sends a query twice reports nothing; pressing the mutation's button twice reports the duplicate. Two
`Tasks` searches are paired by `reverse-order` though a `Viewer` request went out after each. With one route for the
whole path the page is not drawn and the probe is `not-run`.

**Stated limits.** A batch is not split into its operations. `fail-once` answers 500; a GraphQL server that answers 200
with `errors` is not imitated. A GraphQL request sent by GET, and a subscription over a socket, are not read. Batches
and persisted queries have no test.

### 23.10 What a real app needed (2026-12-07)

A run on Twenty's dev server showed four gaps, all closed here. The plan fields are the contract with React Plumber's
recorder, which writes them.

- **The page was not drawn yet.** Twenty's dev page takes about 7 s to draw; a step gave up after 3 s and the plan had
  no `ready`, so both probes were `not-run`. Now a step waits 15 s (`stepTimeoutMs`), and with no `ready` the first
  step waits for the network to go quiet (23.4).
- **A plan had one page.** A probe recorded on People opened Tasks, the plan's `url`. A probe now carries its own
  `url` and `ready`.
- **A finding pointed at the plan.** It read `div>div>div>div>div>button ("New Task...")` at
  `.state/fault/plan.json:1`. A probe now carries `label`, `file` and `line`, and stuck-busy names the control by its
  words.
- **The judge was early.** Twenty sends a failed request again after about 5 s; sm looked once more after 2.5 s and
  `fail-once` failed the retry as well, so a control the app would have freed was reported. Now the first failure is
  followed by a normal answer, and the page is watched as 23.4 says. `times` asks for the other case on purpose.

Proof (`test/fault.test.mjs`, pages in `test/fixtures/fault/`): `late.html` is not ready until 5 s after it loads and is
probed with `ready` and without it; one plan runs probes on two pages and each finding is at its probe's file and
line under its label; `retry.html` retries 1 s and 3 s after a failure and is not reported, and with `times: 3` its
three tries all fail, it gives up with its button disabled, and that is reported.

**Limits.** A retry that comes later than `quietMs` plus `busyHoldMs` after the failure (7.5 s by default) is not
waited for: raise `busyHoldMs`. A true stuck-busy finding costs the `busyHoldMs` watch in each of its two faulted
runs. `fail-once` no longer fails a second request to the same endpoint in one probe: use `times`.

### 23.11 What a rerun with no backend needed (2026-12-07)

A third run on Twenty, from a saved plan with no backend, missed the bug plumber reports live: when `CreateOneTask`
fails twice Twenty gives up, shows a toast, and leaves "Create new Task" disabled. sm reported only the uncaught
rejection, as advice.

- **Why.** Twenty keeps an event stream open (`POST /metadata OnEventSubscription`). The plan has no route for it, so
  sm aborted it, and Twenty asked again every second. Each try counted as a request that had just started, so the
  network was never quiet for `quietMs`, the judge ran to `judgeMaxMs`, and stuck-busy is not reported at the ceiling.
  The button itself was read correctly the whole time (`button:disabled`, "New Task...").
- **What changed.** The three kinds of request in 23.4 are not waited for. The wait is about the failed request and
  what the press started, not about what the page does at rest.
- **A second cause, found on the rerun.** With the stream out of the count the probe was still not settled. Twenty's
  toast counts down for 6 s and changes the document the whole time. After each retry sm waited up to 4.5 s for a
  still document, never got one, and the 15 s ceiling came before the busy watch ended. After a failed request the
  check no longer needs a still document (23.4).
- **A slow load.** Twenty's dev server took over 30 s to load a fresh context on a busy machine, and both probes were
  `not-run`. `loadTimeoutMs` on the plan raises the 30 s.
- **A false pass.** An earlier plan lacked one answer, the page drew "Failed to fetch", the press sent nothing, and
  the run said `no findings from 2 probes` with exit 0. A fault that met no request is now `not-run` and the run
  exits 2 (23.3). So is a page that threw before the first step.

Proof (`test/fault.test.mjs`, `test/fixtures/fault/stream.html`): a tasks page with a stream no route answers that it
opens again every 300 ms, a poll every 500 ms and a long poll that stays out for a minute. It retries a failed create
once, shows a toast that counts down for 8 s and gives up with its button disabled. With `times: 2` sm reports `sm/runtime-stuck-busy` at error
level with `settled: true`; the fixed page and the page whose retry is answered report nothing. The same page with
the list's answer taken out of the plan, and with an error thrown while it draws, is `not-run` and exits 2.

**Limits.** A poll the page first sends after the trigger is new to sm and is waited for; if it never stops, the
judge reaches its ceiling and stuck-busy is not reported. With no `ready`, a poll still holds the wait before the
first step for its 30 s. A `fail-once` probe with no `endpoint` fails the poll too, and then waits for it.

## 24. The first run (2026-12-11)

An outside review (neon, 2026-12-11) and the learning app agreed: the first run showed a count, and the bugs came
after a commit of hundreds of tables, inside 600 notes. Four changes make the first run a list of bugs.

### 24.1 Before `init`

`sm check` with no `.state/config.json` in the folder or any parent (and no `--root` that has one) runs on the
defaults `init` would write: the repository's source folders, or every code file when files are named, with `init`'s
`exclude` and `mode: both`. The root is the folder `--root` names, as given (`bad-root` when there is none), or else
the repository's top, or else this folder. It reads no baseline and no ignore list, and writes nothing: no cache, no
log, no index; models and their verdicts go to a temporary folder of the run's own, removed after it. The answer carries `setup: false`, and `--text` says so on its first line. The edit hook (`--hook`) still needs
a config.

`sm init` puts what it found in `found` (errors, a value with no table last, at most 50) and a count per rule in the
baseline step, and its first `next` line says how to read and dismiss them.

### 24.2 A rule's level

`rules` in `.state/config.json` maps a rule to `error`, `advice` or `off`. It is applied to every finding of a check,
before the baseline and the ignore list: an `off` rule is not reported, the others take the level given. A name that
is not a rule sm reports (with the nearest ones in the message) or a level not in the three is `bad-config`. The edit
hook reads the committed file at the same levels, so a rule raised to `error` does not make old findings look new.
A `sm/stale-answer` turned `off` gives back the `sm/late-answer` it stood for (22.5), at that rule's own level.
`sync` and `ignore` read every finding, whatever the levels and the ignore list say.

### 24.3 `sm ignore`

`sm ignore <key…> --why "<reason>"` adds each key to `.state/ignored.json` (`{ ignored: [{ key, why, at }] }`, sorted
by key). The reason is required (`bad-flag`), and a key must be one a whole `sm check --no-baseline --advice` reports
today, or one already there (`unknown-finding`). Each entry keeps the line of code it was about (`code`). `sm ignore` lists them; `--remove <key…>` takes them out;
either with no key is `bad-args`. `--prover`, `--no-prove` and `--no-cache` pass to the run that checks the key.
Dismissing a stale-answer dismisses the late-answer it stands for too. A check drops a finding that matches an entry,
one finding per entry, and counts it in `ignored`: same rule, owner and detail, on the same line of code (in any
file, so a rename keeps it; whatever the key's count, so a new finding of the same kind above it still shows). An
edited line matches no more and the finding comes back. An entry with no `code` matches its exact key. A malformed
entry is `bad-config`. Before `init` the list is not read.

### 24.4 What the JSON lists

`sm check`'s JSON lists errors. Advice is counted in `summary.advice` and in `adviceHidden`, and listed with
`--advice`. The text form already worked so; GitHub and SARIF output are unchanged (advice is a notice there).



## 25. Tables drafted in memory (2026-12-11)

Until now the model (15) checked only machines with a saved table, so a codebase had to commit hundreds of tables
before `sm/stale-answer` could find anything, and every value without one was an error. On the learning app `init`
spent 30 s writing 564 tables, and the first check listed 596 notes about them.

### 25.1 What a check does

A value sm would report as a machine with no table (`sm/implicit-machine`, 3.10) gets the table its code implies,
drafted on each run as `sm draft` drafts it (18.5) and never written. The model checks it with the saved tables, so
`sm/stale-answer` and the promises a table carries without being asked (the flight's answer is taken, its wait ends)
run on it. Only the model's findings come from a drafted table; the notes about its graph and binding (`graph-*`,
`source-unknown`, `target-unknown`) are a draft's and are not reported. Only drafts with a flight or a promise are
model-checked; the rest have nothing that can land late.

A drafted table's id is the one `sync` would give it, numbered when it would clash with any id in use (saved or
in-file). That id is the run's choice, so a drafted machine's findings are keyed and named by the value in the code:
`sm/stale-answer|<code file>|<function or owner>|<field>|1`, and the message names `ResetFlow().step`, not the id. The
baseline and `sm ignore` follow the value, and two files never share a key. A finding, and `sm prove`'s result, points
at the value's line in the code.

Where the model proves that no answer can land late (every way out of the waiting state is turned off while the
request is out), its verdict stands over the pattern's `sm/late-answer` at those answers' lines (25.7).

`sm prove` with nothing named checks the drafted machines too; `sm prove <saved id>` drafts nothing. `sm list`,
`show`, `on`, `paths`, `reach`, `diff` and `contract` see drafted machines (marked `drafted: true`); `sm gaps` on one
says to run `sm draft`, since a draft's open questions are `draft`'s to report.

Drafts are cached under `.state/cache/drafts/`, keyed by the file's text and the saved tables bound to it, with the
file's own ids (numbering across files is the run's): a check drafts again only for a file that changed. Before
`init` (24.1) nothing is cached and each run drafts afresh. Models go to `.state/models/`; a check adds `models/` to an
existing `.state/.gitignore`. Systems (16.3) name saved tables only: a machine in a system needs its table written.

### 25.2 Saved tables

A saved table (`.state/machines/<id>.json`) is for what a person adds: promises, links, a token, an edit. `sm init`
writes none unless `--tables` is given. `sync` keeps the saved tables in step with the code as before (22), and adds a
table for a new machine only in a project that keeps generated tables (`.state/generated.json` is there) or with
`--tables`. `sync` writes `.state/generated.json` only in such a project. `sm draft --write` saves one.

`sm/implicit-machine` is `off` by default: a value with no saved table is checked all the same. A project that wants
every machine written down sets it to `error` in `rules` (24.2).

### 25.3 Stores

A class that makes itself observable (`makeAutoObservable(this)`, `makeObservable(this, …)`, an `@observable` field)
is watched from other files. A string field it writes before an await and as another string after it, in the same
method, is a machine even when the class never tests it, so its drafted table reaches the model and a late answer
in it is `sm/stale-answer`.

A Zustand action (21.6) that sets a field to a string, awaits, and sets it to another string after the await is
`sm/late-answer` when another action sets the same field to a third string: run that action while the first one
waits, and the answer undoes it. The first write must reach the await (a write in a branch that returns first is not
a wait). The answer is not reported when a test of the store's field stands between the await and the write, when a run number
guards it, or when the write is in a `catch`. A test of the field is a read from `get()` (by whatever name the
creator gives it) made after the await: `get().status`, a name destructured from it (with or without a default), or
`s.status` where `s = get()`. It counts in an `if` that holds the write, or in an `if` that returns earlier in a
block the write is in. A value read before the await, or another object's `status` (`res.status`), is not one. One finding per action; when the request changes the server (13), the fix
keeps the person waiting instead of dropping the answer.

In a MobX class, `runInAction`, `transaction`, `untracked` and `batch` run their callback once, at once, so an arrow
callback that is not `async` is read as part of its method, in order: a write inside one before the await starts the
wait, one after it is the answer, and a flag cleared inside one counts as cleared. A `return` inside it leaves the
callback, not the method: what follows the call starts from the end of the callback and from each `return`. A
`function` callback (its own `this`), an `async` one, and one that returns from inside a `try` with a `finally` are
read as functions of their own. Writing the same string after the await is no move.

A write in a `.then`, `.catch` or `.finally` callback of a request, directly or through `action(…)`, is after the
request, as a write after an `await` is.

A `return` after the wait is not a stuck wait when the test it stands behind says the field has moved on from the value
set: `if (this.status !== 'loading') return`, its `else`, a test of it joined by `&&`, or `if (!this.loading) return`
for a flag set to `true`. A test before the wait says nothing of where the value went.

A MobX `flow` is an async action written as a generator, in a file that imports MobX: `load = flow(function* () { … })`,
`const load = flow(…)` in a module, a generator method of a class whose constructor calls `makeAutoObservable(this)`
(and does not turn it off there), one named `flow` in `makeObservable(this, { … })`, or one decorated `@flow`,
`@flow.bound` or `@mobx.flow`. An iterator (`*[Symbol.iterator]()`) is none. Its generator keeps the instance as
`this`, is the method of its property's name, and each plain `yield` in it waits as `await` does.

### 25.5 What an edit changed

The edit hook (19) drafts the edited file as committed and as it is now, each beside the tables saved with it: a table
saved since (`sm draft --write`) does not hide a race the committed code had, and that race is not blamed on the edit
when the saved table reports it. The committed tables' own findings are read with the committed file, so they are not
the edit's either. A drafted race that was there at HEAD is not
blamed on the edit; one the edit makes is. A late-answer the model cleared at HEAD is not counted as there before.
The hook proves with the checker and flags the check of the edit used (`--prover`, `--no-prove`).
`sm diff` and the hook's behaviour line compare the drafted machines of the two versions too, matched by the value in
the code, each version drafted beside its own saved tables; a value that was saved on one side and drafted on the
other is reported once, as the saved table added or removed. `sm contract` lists them, saying they are drafted from
the code as it is.

`sm coverage`, `affected` and `conform` read saved tables only. They work from recorded steps, and a run records the
steps of an in-file table with a send (17.1, 17.3); a drafted table has no send, so it would only be listed as never
taken.

### 25.6 null and undefined

When the code sets a value to `null` or `undefined` (`setStatus(null)`), these are states of its drafted table, and an
initial `null` is the starting state. A reset to nothing while a request is out is then a move a late answer can undo.

### 25.7 A test of the phase holds a way out

`disabled={status === 'loading'}` on the element whose handler leaves `loading`, or `if (status === 'loading') return`
before the write, turns that way out off while a request waiting in `loading` is out, as a busy flag does (22.6).
The value is read as a write's value is: a string, a Zod enum member (`Status.enum.loading`), a whole number for a
numbered step (`step === 1`), or `null`. For a tagged value the test reads its tag (`state.status === 'loading'`,
`state._tag === 'Loading'`). The test turns the way out off in the state it names only: where two states of a saved
table wait on one flight, a test of one leaves the other's way out open.
In a component, a test inside a callback that runs later (a timer, an answer, a listener) reads the render that made
it, so it turns nothing off.

Where the model proves that no answer lands late, it clears the pattern's `sm/late-answer` only at the lines where it
saw an answer land: a second request on the same value that the drafted table does not model keeps its finding.

### 25.8 Measured

On the learning app before its fixes, with nothing saved: the same bugs as with 564 saved tables (28 impure updaters,
2 pointer pairs, the stale answer in the password reset), 31 errors and 88 notes where there were 34 and 596, and
`init` writes three files. On the store folders of two open-source apps at a labelled commit (148 files), the store
changes report nothing new: no false alarms there, and no new bugs found.

## 26. Onboarding run by the agent: `sm onboard` (2026-12-11)

Setting sm up is mostly judgement: which findings are real, which flows to save as tables and whether each table says
what the app means, what a fake server answers. A person rarely does it, so the checks that need it stay off. `sm
onboard` gives those steps to the coding agent. sm calls no model: it prints what to do, what to judge and what to ask,
and checks the result from the files. The design and neon's review are in `docs/lld/agent-onboarding.md`.

### 26.1 `sm onboard [--text]`

Works before `init`. The answer lists the steps with a status each (`done`, `todo`, `skipped`, `unavailable`), with
`blockers` on a step that is not done, and either `next` (the first step to do: `why`, `do`, `judge`, `ask`, `finish`)
or, when all are done, `summary`, the lines to give the person. `asked` lists the questions put to the person and their
answers.

1. **setup:** done when `.state/config.json` exists. The guide names the project's package manager, the hook manager
   that keeps `--git` from writing (husky, lefthook), and the agent-instructions line for agents other than Claude Code.
2. **sources:** done when every top-level folder holding code is in `include`, or the agent marks the rest as not app
   code.
3. **triage:** done when no error is left that is not fixed, dismissed (`sm ignore`) or kept (`--known <key> --note`),
   and the baseline holds exactly the findings still there (no key for one that is gone, none missing). Before changing
   app code the agent asks once; the answer, recorded with `--asked`, decides whether the guide says to fix or to keep.
4. **tables:** done when the agent marks it and no table finding is left and every saved table is marked reviewed. It
   is done on its own when nothing waits on a request and nothing is saved. `candidates` lists up to 15 drafted
   machines, those that wait on a request first.
5. **tests:** `unavailable` when no table is saved. Otherwise done when the agent marks it, `.state/runs/last.json` is
   a recording of the tables and their code as they are now (27.3), every move the code took that a table lacks is
   fixed or kept (`--known <key>`), the tests ran through (not stopped at the limit, and not a failure with no step
   recorded), and, when some moves are untaken, the person was asked whether to write tests for them; on a yes, a
   recording made after the answer. The guide asks first for leave to run the tests. Questions are matched loosely (to
   run or record the tests; to write, add or cover tests), the latest on each topic.
6. **faults:** `unavailable` when `package.json` names no browser front end (React, Vue, Svelte, Solid, Preact,
   Angular, Lit, Mithril, Qwik). Otherwise done when the agent marks it, the plan has probes, the last run was of the
   plan as it is now with no probe left unrun, every runtime finding is kept or gone, and `sm fault scrub --check`
   passes. An app that needs its own server (Next, Nuxt, Remix, SvelteKit, Astro, TanStack Start, Gatsby) is pointed at
   `url`. The guide asks for Playwright and its Chromium download when they are missing (`SM_CHROMIUM` counts).

### 26.2 The record

`.state/onboard.json` is committed: `steps` (each `done` with its date and note, or `skipped` with `why`), `known` (key
to note), `asked` (question, answer, date) and `reviewed` (table ids). It is written with `--done <step> [--note]`,
`--skip <step> --why`, `--known <key> --note`, `--asked "<q>" --answer "<a>"` and `--reviewed <id>[,<id>…]`. `--done`
on a step whose blockers are not cleared exits 2 with `not-done` and the blockers, and writes nothing for that step.

### 26.3 What `sm fault run` leaves for it

A run of `.state/fault/plan.json` writes `.state/fault/last.json` (ignored by git with `fault/runs/`): the time, the
plan's id, the probe count, how many did not run, and the findings' keys. The plan's id is a hash of the plan once
scrubbed, so scrubbing or reformatting it does not make it another plan.

## 27. Recording the project's own tests: `sm record` (2026-12-12)

Owner's words: "build the test recorder and add it to onboarding". `coverage` (19.1) and `conform` (17.2) read recorded
runs, and until now only plumb could record one, and only for tables in the code with a send (17.3). A project set up
by `sm onboard` has saved tables, and nothing recorded them.

### 27.1 `sm record [-- <command…>] [--keep]`

Runs the project's tests once, with every table recorded, and leaves the project's files as they were:

1. **A copy** of the whole repository, so a package of a monorepo imports its neighbours' copies: the files git would
   commit, untracked ones too (`git ls-files -co --exclude-standard`), tracked links kept as links. Each ignored
   `node_modules` becomes a folder of links, one per package; a link the project made to one of its own folders (a
   workspace package) points at that folder's copy, and tool caches (`.vite`, `.cache`, `.vitest`, `.turbo`) are not
   linked, so a cache of recorded code is never written into the project. Every other ignored file (`.env`) is linked;
   other ignored folders (build output, generated code outside node_modules, `.git`) are left out, so a test that needs a
   build builds in the copy. `--keep` leaves the copy for a look; otherwise it is removed, on Ctrl+C too.
2. **The recorder.** Each code file a table is read from (in the code or saved) gets the recorder (17.1). Its line
   starts where the file's first statement does, after any shebang, comment, pragma or directive, so no line moves and
   a `'use client'` stays first. In a TypeScript file every name it adds is typed `any`, so a strict type check passes.
3. **The tests,** from the same folder of the copy: the command after `--`, or the `test` script of `package.json`
   with the package manager whose lock file is nearest. They run in a process group of their own, so a dev server or
   browser they start is stopped with them, and are stopped after `--timeout <minutes>` (30). `CI` is left as it is.
   Their output goes to `.state/runs/last.log`.
4. **Where steps go.** A test in Node appends each step to `.state/runs/last.jsonl` itself (`SM_RECORD_FILE`); a test
   under Jest (or Vitest) names each step's test (`file > name`), any other by its file. A page posts each step, as it is
   taken, to a server sm runs on `127.0.0.1` for the length of the tests: one short blocking post per step, so no step is
   lost when a test closes the page. Steps from a page name no test.

`.state/runs/` is ignored by git. Errors: `not-git`, `no-tests` (no command and no `test` script), `no-tables`.

### 27.2 Writes become moves

A saved table's run holds writes, not moves. Each write names its copy: a class's `this`, a component's setter (React
makes one per mounted copy), a ref's object. Reading the run against the tables (`readRuns(texts, machines)`), each copy
starts in the table's `initial`, and each write of a state moves it:

- the state it is already in: no move, unless the table has that self-loop;
- one event of the table goes between the two states: that move (`inferred: true`);
- several do: the first, with `events` listing them all;
- none does: the move `(no move)`, which `conform` reports in the table's words ("the code changed `x` from `a` to `b`,
  and the table has no move between them").

A write of a function (a React updater) is recorded with the value it returns. A write with no copy to name (a module's
`let`) starts over in each test, and goes to the copy that can make the move. Values are compared to state names as text,
so `1` and `null` match states named so; any other value, and every write of a table of flags, is counted (`unmapped`) and
left out. `coverage` and `conform` read the writes this way, and with no files named they read `.state/runs/last.jsonl`.
`conform` checks each copy of a machine that is in no system as a run of its own.

**Limits:** when several events fit, which one was taken is a guess, so `coverage` credits that one and a system link
that hangs on one of them is checked against the guess. A copy that starts somewhere other than `initial` (a state
passed in as a prop) reads its first move from `initial`. A table of flags is not read yet. A page served over https,
with a `connect-src` policy, or under a test that intercepts every request may keep its steps from arriving.

### 27.3 The answer and `last.json`

`{ command: "record", tests, exit, seconds, tables, steps, runs, writes, recorded, notRecorded, machines: [{ id, file,
recorded, edges, taken, untaken, offTable, unmapped? }], differs: [{ key, id, file, step, before, why, fix, runs }],
files, out, log, testOutput?, summary: { tables, recorded, edges, taken, differs, testsPassed }, schema: 1 }`. Exit 1
when a run differs from a table or the tests failed (`exit` is theirs), else 0. `tables` is a hash of every
table file and the code each is read from: onboarding counts a recording only while it matches. `differs` has one entry
per way a run left a table, however many runs did; its `key` is what `onboard --known` takes. The same, without the
copy's paths and the test output, is kept in `.state/runs/last.json` (with `timedOut` when the limit stopped the tests).
A key reads `conform:<machine>:<state>.<event>.<state>` (`none` for a move the table lacks), so a shell takes it
unquoted. Runs that took the same steps are checked once (`runs` counts them).
