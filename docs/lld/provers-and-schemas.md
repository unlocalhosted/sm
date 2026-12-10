# Low-Level Design: Pluggable Provers (`tla-ts`, `spock`) and Zod/Effect Machine Extraction

## Ethos & Invariants

All three additions preserve `sm`'s core boundaries:
- **Read-only on user code:** `sm` parses source files and never modifies them. All generated files (tables, TLA+/`.spock` models, caches) live under `.state/`.
- **Single source of truth:** `.state/machines/*.json` and `.state/systems/*.json` stay the canonical definition of machines, links, and promises. Provers compile from that canonical IR.
- **Optional and explicit:** `everystate` remains the default prover and the only required model-checker dependency. `tla` (`tla-ts`) and `spock-cli` are optional peer dependencies (following `playwright` in `package.json`). Missing a selected prover is a `UsageError` (exit 2), never a silent fallback to another prover.
- **Deterministic & cache-isolated:** Every model-check cache key under `.state/cache/models/` includes `<prover>@<version>` alongside the generated model text and check identity. `--no-cache` bypasses the model cache as well as the file cache.

---

## Shared Prover Seam (Foundation for A and B)

Today `src/tla.mjs` and `src/model.mjs` are circularly coupled (`tla.mjs` calls `checkModel`; `model.mjs` calls `runModel`), `checkModel` is synchronous, `readState` parses `everystate`'s printed TLA+ string format directly inside `storyOf`/`reproduction`, and `cached()` hashes only `everystate`'s version.

### Normalized Backend Contract

Introduce `src/prover/index.mjs` and decouple rendering/proving from reporting:

```js
/**
 * Normalized trace step consumed by storyOf() and reproduction() in src/model.mjs.
 * Machine keys in `st` and `last.m` use field(id) (dashes -> underscores).
 * @typedef {{
 *   st: Record<string, string>,
 *   last: { m: string, kind: string, from: string, event: string, to: string, flight: string }
 * }} TraceStep
 *
 * @typedef {{
 *   status: 'ok' | 'invariant' | 'liveness' | 'error',
 *   distinct: number | null,
 *   trace?: TraceStep[],
 *   message?: string
 * }} RunOutcome
 *
 * @typedef {{
 *   name: 'everystate' | 'tla-ts' | 'spock',
 *   version: string,
 *   ext: '.tla' | '.spock',
 *   checkModel: (args: {
 *     dir: string, cacheDir: string, useCache: boolean, name: string,
 *     members: Member[], links: Link[], promises: Promise_[], bound: number
 *   }) => Promise<{ results: CheckVerdict[], distinct: number | null }>
 * }} Prover
 */
```

- `src/model.mjs` keeps `buildModel`, `storyOf`, `reproduction`, `formatCheckResult`, and a prover-agnostic `cached(cacheDir, useCache, checkerKey, parts, asyncRun)`.
- `storyOf(trace, fields, looped)` and `reproduction(trace, fields, members, promise)` accept `TraceStep[]` directly. Each prover is responsible for decoding its native trace into `TraceStep[]`.
- `src/prover/everystate.mjs` extracts `runModel`, `readState`, and version lookup from `src/tla.mjs` and `src/model.mjs`, removing the circular import.

### Shared CLI & Config Surface

- **`.state/config.json`:** Optional `"prover": "everystate" | "tla-ts" | "spock"` (default `"everystate"`). Validated in `loadConfig()` (`src/config.mjs`); any unknown string throws `UsageError('bad-config')`.
- **CLI flag:** `--prover <name>` in `VALUE_FLAGS` (`src/bin.mjs`), accepted by `sm prove` and `sm check`. Overrides `config.prover`. Rejected with `UsageError('bad-flag')` on unknown prover names.
- **Output:** `sm prove` adds `"prover": "<name>"` at top level and sets each result's `model` path to `.state/models/<name>.tla` (for `everystate`/`tla-ts`) or `.state/models/<name>.spock` (for `spock`). `sm check` findings keep their exact existing schema (so baselines, hooks, GitHub annotations, and SARIF stay unchanged).
- **`package.json`:** Add `"tla": ">=0.0.20"` and `"spock-cli": ">=0.14.0"` to `peerDependencies` with `"optional": true` in `peerDependenciesMeta`.

**Decisions:**
1. Flag/config name is `prover` (not `checker`) to avoid ambiguity with `sm check` lint rules.
2. No silent fallback: selecting an uninstalled prover exits 2 with an install command.
3. No multi-prover differential mode in CLI output (keeps JSON schema clean); cross-prover parity runs in tests/bench scripts.

---

## Piece A: `tla-ts` (`npm tla`, 0.0.20)

### Goal
Allow `sm prove` and `sm check` to run the existing generated TLA+ models in-process via `tla` (`tla-ts`), with zero native binary dependency and identical verdicts/stories/reproductions to `everystate`.

### User-Facing Surface
- Install optionally: `npm install --save-dev tla`
- Select per run: `sm prove --prover tla-ts` or `sm check --prover tla-ts`
- Select per repo: `"prover": "tla-ts"` in `.state/config.json`
- Output: identical `kept` / `broken` / `error` check objects, `story`, `reproduce`, `distinct`, and `sm check` findings (`sm/stale-answer`, `sm/promise-broken`, `sm/promise-error`).

### Data Flow
```text
.state/machines/*.json (+ .state/systems/*.json)
  └─▶ buildModel() [src/model.mjs] ──▶ .state/models/<Name>.tla + <Name>_<check>.cfg (+ <Name>_<p>.tla)
        └─▶ cached(cacheDir, useCache, "tla-ts@<ver>", [module, cfgText, own ?? ""])
              └─▶ tla.parseConfig(cfgText) + tla.check({ source, config, loadModule, workers: 1 })
                    └─▶ mapTlaTsOutcome(result, tla.formatValue) ──▶ RunOutcome (TraceStep[])
                          └─▶ storyOf() + reproduction() ──▶ CheckVerdict
```

### Files & Functions to Add or Change
- **[NEW] `src/prover/index.mjs`**:
  - `PROVERS = ['everystate', 'tla-ts', 'spock']`
  - `loadProver(name, root)`: dynamically imports the selected prover module and resolves its runtime/version once per command.
- **[NEW] `src/prover/everystate.mjs`**:
  - `createEverystateProver()`: moves `everystate()`, `runModel()`, and `readState()` out of `src/tla.mjs` and `src/model.mjs`; calls `checkTlaModel()` with the everystate runner.
- **[NEW] `src/prover/tla-ts.mjs`**:
  - `loadTlaTs(root)`: resolves `tla` via `createRequire` from `import.meta.url` then `pathToFileURL(join(root, 'package.json')).href` (same pattern as `loadPlaywright` in `src/fault/driver.mjs`). Reads `version` from `tla/package.json`. Throws `UsageError('no-tla-ts', ...)` if missing or `UsageError('bad-tla-ts', ...)` if `check`, `parseConfig`, or `formatValue` are missing.
  - `createTlaTsProver(root)`: returns a `Prover` using `checkTlaModel()` with `runTlaTs(...)`.
  - `runTlaTs(tla, dir, modName, cfgText)`:
    - Reads `source = readFileSync(join(dir, `${modName}.tla`), 'utf8')`.
    - Supplies `loadModule(name)`: returns `readFileSync(join(dir, `${name}.tla`), 'utf8')` only when that file exists in `dir` (so child `tla`-promise modules `EXTENDS SmFoo` resolve while `EXTENDS Naturals, FiniteSets` use `tla-ts`'s built-ins).
    - Calls `await tla.check({ source, config: tla.parseConfig(cfgText), loadModule, workers: 1 })` inside `try/catch`.
  - `decodeTlaTsTrace(rawTrace, formatValue)`: converts each step via `formatValue(step.state.st)` and `formatValue(step.state.last)` and parses the printed TLA+ records (`rec()`), avoiding any coupling to `tla-ts`'s internal runtime value representation.
- **[MODIFY] `src/model.mjs`**:
  - Replace synchronous `checkModel()` with async `checkTlaModel({ dir, cacheDir, useCache, checkerKey, runOne, name, members, links, promises, bound })`.
  - Make `storyOf` and `reproduction` consume normalized `TraceStep[]` (remove `readState` dependency from `model.mjs`).
  - Update `cached()` to accept `useCache`, `checkerKey`, and an async runner.
- **[MODIFY] `src/tla.mjs`**:
  - Remove `runModel()` and `everystate()`.
  - `prove(root, machines, ids, systems = [], opts = {})`: accepts `{ prover = 'everystate', useCache = true }`, loads `Prover` via `loadProver(opts.prover, root)`, awaits `prover.checkModel(...)`, sets `model: `.state/models/${name}${prover.ext}``.
- **[MODIFY] `src/config.mjs`**, **`src/check.mjs`**, **`src/bin.mjs`**:
  - `loadConfig`: read and validate optional `prover`.
  - `bin.mjs`: add `'--prover'` to `VALUE_FLAGS`; resolve `prover = flags.prover ?? config.prover ?? 'everystate'`; pass `{ prover, useCache: env.cache.on }` to `prove()` and `check()`.
  - `check.mjs`: pass `{ prover, useCache: env.cache.on }` through to `prove()`.

### Result Mapping (`tla-ts` → `sm`)
| `tla-ts` outcome | `RunOutcome.status` | `sm` check verdict | Notes |
| --- | --- | --- | --- |
| `status === "success"` | `'ok'` | `kept` | `distinct = result.distinctStates` |
| `status === "invariant-violation"` (or action/assertion violation) | `'invariant'` | `broken` | `storyOf(trace, fields, false)`, `reproduction(...)` |
| `status === "liveness-violation"` / `"temporal-violation"` (or `violation?.loopStart != null`) | `'liveness'` | `broken` | `storyOf(trace, fields, true)`, `reproduction(...)` |
| `status === "deadlock"` | `'error'` | `error` | Unexpected because `CHECK_DEADLOCK FALSE` is always emitted |
| Thrown `TlaError` (`TlaSyntaxError`, `TlaConfigError`, `TlaEvaluationError`, `TlaUnsupportedError`) | `'error'` | `error` | `message = err.message`; for `ch.own` (`tla` promise), formatted with the same user-facing expression error wrapper as `everystate` |

**Decisions:**
1. Use `tla.formatValue()` for trace decoding instead of poking internal `tla-ts` value classes (`0.0.20` internals can churn; `formatValue` is documented public API).
2. Run with `workers: 1`: 57 of 61 live checks in React Plumber have <= 637 states and finish in 6–117 ms in-process; worker-thread startup would add overhead and risk non-deterministic trace selection.

### Failure Modes
- `tla` not installed → `UsageError('no-tla-ts')`, exit 2 before writing any files.
- Bad hand-written `tla` promise → `TlaSyntaxError` / `TlaEvaluationError` caught per check; sibling checks still complete.
- Large state spaces (`SmSysFixFlow`: 70,301 distinct states took 8–9 s/check in `tla-ts` vs ~2.4 s in `everystate`) → mitigated by model caching under `.state/cache/models/`, and `everystate` stays default.
- `sm conform` called with `--prover tla-ts` → `UsageError('unsupported-prover')` (`tla-ts` has no trace-conformance mode).

### Verification & Testing
- Unit/integration tests (`test/prover-tla-ts.test.mjs`, skipped when `tla` is absent, exact pattern of `test/fault.test.mjs`):
  - Parity against `everystate` on all existing `test/tla.test.mjs` and `test/promises.test.mjs` fixtures (kept, broken safety `noLateMove`/`answered`/`oneAtATime`/`never`/`tla`, broken liveness `settles`, syntax error in `tla` promise). Assert identical `status`, `distinct`, `story`, and `reproduce`.
  - Cache isolation test: `sm prove --prover everystate` then `sm prove --prover tla-ts` writes distinct cache keys; `--no-cache` forces re-run.
- Real-world benchmark script: replay all 72 `.cfg` files from React Plumber's `.state/models` (61 live checks must match verdict, `distinct`, and trace length; 11 stale `TypeOK` configs must map to `error`).

### Deliberately Left Out
- `tla-ts`'s TypeScript-to-TLA+ transpiler (`compile()`): requires top-level `let` + exported actions and would bypass `.state/machines/*.json`.
- `tla-ts`'s `prove()` (TLAPM theorem prover): `sm` models are finite-state bounded checks without proof scripts.
- `sm conform` on `tla-ts`: no trace-conformance API exists in `tla-ts`.

---

## Piece B: Spock (`npm spock-cli`, 0.14.0)

### Goal
Emit a native, statically typed `.spock` model directly from `sm`'s canonical machine/system IR and run `spock check` as a third prover backend, mapping Spock's JSON counterexamples back to `sm`'s `verdict`/`story`/`reproduce` shape with 1:1 semantic parity to the TLA+ model.

### User-Facing Surface
- Install optionally: `npm install --save-dev spock-cli` (or `cargo install --locked spock-cli` / `install.sh` on `PATH`; override path with `SM_SPOCK`)
- Select per run: `sm prove --prover spock` or `sm check --prover spock`
- Select per repo: `"prover": "spock"` in `.state/config.json`
- Generated artifact: `.state/models/<Name>.spock` (one file containing `struct State`, `impl State`, a `model base`, and one inheriting `model <checkName>` per promise).

### Data Flow
```text
.state/machines/*.json (+ .state/systems/*.json)
  └─▶ buildSpockModel() [src/prover/spock-model.mjs] ──▶ .state/models/<Name>.spock + Codec
        └─▶ per check: lookup cached(cacheDir, useCache, "spock@<ver>", [spockText, modelName])
              └─▶ for cache misses: spawn `spock check <Name>.spock [--model M] --json --ignore-expect --no-cache`
                    └─▶ parse JSONL reports by `report.model`, decode trace via Codec ──▶ RunOutcome (TraceStep[])
                          └─▶ storyOf() + reproduction() ──▶ CheckVerdict
```

### Translation Design (`src/prover/spock-model.mjs`)

Spock has no `String` type; every finite domain becomes a closed sum type with a deterministic, collision-free bijection (`Codec`) back to original `sm` names (avoiding Spock keywords and supporting non-camel sidecar state names from Piece C):

1. **Types & State (`struct State`):**
   - Per machine `m` (index `i`, identifier `f = field(m.id)`):
     - `type State_<i> = | S_<i>_<j> | ...;` (every state of `m`, sorted).
     - `type Event_<i> = | E_<i>_<k> | ...;` (only if needed by helpers).
     - If `m` has flights: `type Flight_<i> = | F_<i>_<k> | ...;` and `struct Air_<i> { flight: Flight_<i>, run: Int, home: State_<i> }` (with `air_<i>: Set<Air_<i>>`).
   - Shared `Last` struct (exact mirror of TLA+'s `last` variable so state-space equivalence and `distinct` counts match 1:1):
     - `type StepKind = | Init | Push | Landed | Stale | Ignored | Dropped | Orphaned | Declined | Lost | Timeout;`
     - `type MachineId = | NoMachine | M_0 | M_1 | ...;`
     - `type AnyState = | NoState | AS_<idx> | ...;` (union of all state labels across members)
     - `type AnyEvent = | NoEvent | AE_<idx> | ...;` (union of all event labels across members)
     - `type AnyFlight = | NoFlight | AF_<idx> | ...;` (union of all flight labels across members)
     - `struct Last { m: MachineId, kind: StepKind, from: AnyState, event: AnyEvent, to: AnyState, flight: AnyFlight }`
   - `struct State` fields: `st_<i>: State_<i>`, `run_<i>: Int`, `air_<i>: Set<Air_<i>>` (for machines with flights), `last: Last`.
   - `const BOUND: Int = <bound>;`

2. **Actions (1:1 with `src/model.mjs`):**
   - `action init() -> State`: initializes `st_<i>`, `run_<i>: 0`, `air_<i>` (with initial flight entry when `m.facts.pushes` and initial state has a flight, matching `model.mjs:86`), and `last: Last { m: NoMachine, kind: Init, ... }`.
   - Pure helper `fn`s per machine: `target_<i>(s, e) -> Option<State_<i>>`, `handles_<i>`, `is_flight_<i>`, `next_run_<i>`, `starts_<i>`, `is_declined_<i>`, `is_phase_checked_<i>`, `forced_<i>_<e>(home, s) -> State_<i>`.
   - `action push_<i>_<e>(self) -> State`:
     - `require` handles + `may` (`Pushed`/`Loose`) + link `only`/`unless` guards + `self.run_<i> < BOUND`.
     - Compute `t0`, `r0`, and chained `thenOf` linked moves `t1..tk`, `r1..rk` via `let`.
     - `require r0 <= BOUND + 1;` and for every linked `k`, `require r<k> <= BOUND + 2;` (matches TLC's `CONSTRAINT Bounded` discard-before-check semantics; Spock's `constraints` checks invariants on out-of-bounds states before pruning, so enforcing the bound via `require` prevents spurious violations).
     - Return `Self { ..self, st_<i>: t0, run_<i>: r0, air_<i>: ..., last: Last { ... kind: Push ... } }`.
   - `action land_<i>_<e>(self) -> State`:
     - `let p = one_of(self.air_<i>);`
     - `require <p.home has answer e>;`
     - `let rest = self.air_<i> - {p};`
     - Branching (`if / else if / else`) identical to `model.mjs:160`: phase-checked orphaned branch, guarded/home taken branch (`Landed` vs `Stale`), forced unguarded stale branch (`Stale` with `forced_<i>_<e>`), or left branch (`Dropped` / `Declined` / `Ignored`).
   - `action lose_<i>_<fl>(self)` and `action timeout_<i>_<fl>(self)` for flights with `timeout`.
   - `action next(self) -> State`: `any { self.push_...(), self.land_...(), ... }` (or `require false; self` when empty).

3. **Properties & Models (one file, multi-model inheritance):**
   - `model base { init = State::init; next = State::next; deadlock = false; }`
   - `noLateMove`: `fn no_late_move(self) -> Bool { self.last.kind != Stale }` → `model m_noLateMove { ..base; invariants = [State::no_late_move]; }`
   - `answered(g, fl)`: `fn p_<name>(self) -> Bool { !(self.last.kind == Ignored && self.last.m == M_<g> && self.last.flight == AF_<fl>) }` → `invariants = [State::p_<name>];`
   - `oneAtATime(g, fl)`: `fn p_<name>(self) -> Bool { { p for p in self.air_<g> if p.flight == F_<g>_<fl> && p.run == self.run_<g> }.len() <= 1 }` → `invariants = [State::p_<name>];`
   - `never([...])`: `fn p_<name>(self) -> Bool { !(self.st_<a> == S_... && self.st_<b> == S_...) }` → `invariants = [State::p_<name>];`
   - `settles([...])`: `fn p_<name>() -> Temporal { leads_to(|s: State| s.st_<a> == S_..., |s: State| s.st_<a> != S_...) && ... }` → `model m_<name> { ..base; properties = [State::p_<name>]; fairness = [weakly_fair(|s: State| s.land_...()), weakly_fair(|s: State| s.timeout_...())]; }`
   - `tla`: NOT emitted as a Spock model; returned directly as `{ name, kind: 'tla', status: 'error', message: 'Promise `<name>` is a raw TLA+ expression, which `spock` cannot evaluate; run with `--prover everystate` or `--prover tla-ts`.' }`.

### Files & Functions to Add or Change
- **[NEW] `src/prover/spock-model.mjs`**:
  - `buildSpockModel(name, members, links, promises, bound)` → `{ source, checks: { name, modelName, kind, why, unsupported? }[], codec, fields }`.
  - `decodeSpockTrace(rawTrace, codec, members)` → `TraceStep[]`: maps `step.state.st_<i>` and `step.state.last.{m,kind,from,event,to,flight}` JSON strings through `codec` back to `field(id)` and original `sm` names.
- **[NEW] `src/prover/spock.mjs`**:
  - `resolveSpock(root)`: checks `process.env.SM_SPOCK`, then `spock-cli` in `sm`/`root` `node_modules` (bin path from package.json), then `spock` on `PATH`. Runs `spock --version` once (memoized); throws `UsageError('no-spock')` if missing or `UsageError('spock-version')` if `< 0.14.0`.
  - `runSpockChecks(bin, dir, file, modelNames)`: if `modelNames.length === 1`, passes `--model <name>`; if `> 1`, omits `--model` so Spock JIT-compiles the file once and checks all missed models in one invocation, parsing JSONL lines keyed by `report.model`. Always passes `--json --ignore-expect --no-cache`.
  - `createSpockProver(root)`: implements `Prover`, checks `.state/cache/models` with key `spock@${version}` per `(source, modelName)`, runs only cache misses, caches `ok`/`invariant`/`liveness` outcomes, maps to `CheckVerdict` via `storyOf`/`reproduction`.
- **[MODIFY] `src/prover/index.mjs`**: register `'spock'`.

### Result Mapping (`spock check --json --ignore-expect` → `sm`)
| Spock `outcome.kind` | `RunOutcome.status` | `sm` check verdict | Notes |
| --- | --- | --- | --- |
| `'ok'` | `'ok'` | `kept` | `distinct = report.distinct` |
| `'invariant'` or `'step_property'` | `'invariant'` | `broken` | `storyOf(decodedTrace, fields, false)`, `reproduction(...)` |
| `'property'` | `'liveness'` | `broken` | `storyOf(decodedTrace, fields, true)`, `reproduction(...)` |
| `'error'`, `'assumption'`, `'deadlock'`, or exit `150` / invalid JSON | `'error'` | `error` | `message = outcome.message ?? stderr` |

**Decisions:**
1. Emit per-machine `air_<i>` sets (not one untyped global `air` set) for static type safety and smaller bit-packed state layouts.
2. Enforce `Bound` via `require` in actions rather than Spock `constraints` to preserve exact TLC `CONSTRAINT` semantics.
3. Do not translate raw `tla` promises to Spock; report them as explicit `error` verdicts instead of brittle regex translation.
4. Do not add a `spock` promise kind to `.state/machines/*.json` in v1; keep the table schema prover-neutral.

### Failure Modes
- `spock-cli` missing or `< 0.14.0` → `UsageError('no-spock' | 'spock-version')`, exit 2.
- Raw `tla` promise present → `status: 'error'` on that promise only; other promises in the same machine/system still run.
- Generated `.spock` fails Spock type-check (generator bug) → Spock exits 150 with `outcome.kind: 'error'` and location; mapped cleanly to `status: 'error'` with diagnostic text.
- Unbounded `Int` overflow if `Bound` is ever invalid → prevented by `require` bounds (and `systems.mjs` caps `bound` at 1..4; single machines use 3).

### Verification & Testing
- Unit/integration tests (`test/prover-spock.test.mjs`, skipped when `spock` is unavailable):
  - 3-way parity (`everystate` vs `tla-ts` vs `spock`) across all `test/tla.test.mjs` and `test/promises.test.mjs` fixtures: same `status`, same `distinct` count, identical `story` lines and `reproduce.calls`.
  - Verify `tla` promise returns explicit `error` under `--prover spock` while sibling structured promises pass.
  - Verify multi-model single-invocation batching and per-model caching.
- Real-world parity: run `sm prove --prover spock` on all React Plumber machines and systems (the 61 live checks, including the 70,301-state `fix-flow` system) and assert exact verdict + distinct-state parity against `everystate` and `tla-ts`.

### Deliberately Left Out
- `spock prove` (unbounded inductive proofs / Z3/cvc5): `sm` models are finite-state bounded checks; unbounded proofs require inductive invariant strengthening and can yield unreachable CTIs.
- `spock trace` for `sm conform`: `sm conform` relies on `everystate conform`'s `before`/`enabled`/`produces` JSON structure for `explain()`; porting `conform` to Spock is separate work.
- `--gpu` / `--symbolic` flags: CPU Cranelift JIT is already fast on `sm`'s state spaces and deterministic across environments.
- Hand-written `.spock` promise expressions in sidecars.

---

## Piece C: Zod and Effect State Machine Extraction

### Goal
Detect, draft, bind, and check implicit state machines in TypeScript/JavaScript code that defines state domains with Zod (`z.enum`, `z.literal` unions, `z.discriminatedUnion`) or Effect (`Schema.Literal`, `Data.TaggedEnum`/`taggedEnum`, `Schema.Union` of `Schema.TaggedStruct`/`TaggedClass`), steers on them with `Match.tag`/`Match.tags`/`Match.type`/`$is`/`$match`, or stores them in Effect `Ref`/`SubscriptionRef`/`SynchronizedRef` (including Effect state consumed in React via hooks) — without modifying user code and without dropping `sm`'s machine-precision bar.

### Core Invariant (What Counts as a Machine)
A schema or enum declaration by itself is **never** a machine. A machine requires:
1. A mutable state holder (class field, module `let`, React `useState`/`useRef`/store hook, or Effect `Ref`/`SubscriptionRef`/`SynchronizedRef`).
2. Values drawn from a finite set of states — either plain strings or tagged objects (`{ _tag: 'Loading', ... }`, `{ status: 'uploading', ... }`, `State.Loading(...)`).
3. Writes from 2+ places, steering via comparison/switch/`Match`/`$is`/`$match`, and passing `sm`'s existing history test (`historyOf`: all writes are known states, ≥1 write is pinned by a state guard or separated by an async/timed/`yield*` step, and ≥3 states or ≥2 with async/time).

This rejects Zod role/theme enums, form dropdowns, API DTO unions, and pure `Match.tag` data mappers.

### User-Facing Surface
- **No new CLI commands or flags.** `sm check`, `sm draft`, `sm sync`, `sm init`, and `sm prove` automatically recognize Zod and Effect machines.
- **One backwards-compatible addition to sidecar `binding` (`schema: 1`):**
  - Optional `"tag": "<prop>"` (e.g. `"_tag"` for Effect tagged unions, `"status"` or `"type"` for Zod discriminated unions). Valid only with `binding.field` (never with `binding.flags`; invalid combinations emit `sm/machine-binding-shape`).
  - Example drafted sidecar for an Effect `SubscriptionRef`:
    ```json
    {
      "schema": 1,
      "id": "upload-service-state",
      "binding": {
        "file": "src/upload.ts",
        "owner": "module",
        "function": "makeUploadService",
        "field": "state",
        "tag": "_tag"
      },
      "initial": "Idle",
      "states": {
        "Idle": { "on": { "start": "Uploading" } },
        "Uploading": { "flight": "start", "on": { "startDone": "Done", "startFailed": "Failed" } },
        "Done": {},
        "Failed": { "on": { "retry": "Uploading" } }
      },
      "flights": { "start": { "ifLeft": "drop" } }
    }
    ```
- **Relaxed state-name shape in sidecars (`form === 'config'`):** Sidecars describe existing code that `sm` must not force authors to mutate. State names in config-bound sidecars accept `/^[A-Za-z][A-Za-z0-9_-]*$/` (supporting Effect's PascalCase `Idle`/`Loading` and Zod's `in_progress`/`NOT_STARTED`), while in-file `@machine` declarations and all event/flight names keep `NAME_RE` (`^[a-z][a-zA-Z0-9]*$`).

### Data Flow
```text
source file (oxc AST)
  ├─▶ indexSchemas(program) [src/schemas.mjs]
  │     └─▶ Zod enums/literal-unions/discriminated-unions + Effect Schema.Literal/TaggedStruct/Data.TaggedEnum
  ├─▶ findOwner() [src/machine.mjs]
  │     └─▶ existing class/module/function/React owners
  │       + Effect service factories (Effect.gen, Effect.fn, Layer.effect/scoped)
  │       + owner.effect.refs (Ref / SubscriptionRef / SynchronizedRef declarations)
  ├─▶ implicitFindings() [src/implicit.mjs]
  │     └─▶ reads plain string writes, Zod enum members (S.enum.x / S.Values.x),
  │         tagged object literals ({ [tag]: 'x', ... }), Data.taggedEnum constructors (S.X()),
  │         Ref.set/update/modify writes, Match.tag/tags/type & $is/$match guards,
  │         yield* steps in Effect.gen for historyOf()
  │     └─▶ emits sm/implicit-machine with detail `phase:<field>` (or `tagged:<field>:<tag>`)
  ├─▶ draftFile() [src/draft.mjs] + configFindings() [src/writes.mjs]
  │     └─▶ writes.mjs narrows K on field.<tag> === 'X', switch (field.<tag>), $is('X'),
  │         $match({ X: ... }), Match.tag('X', ...), Match.tags({ X: ... }), Ref.get aliases,
  │         and treats non-Ref yield* like await (drops K, keeps HOME)
  │     └─▶ drafts .state/machines/<id>.json (with binding.tag when tagged)
  └─▶ factsOf() [src/tla.mjs] ──▶ feeds sm prove (everystate / tla-ts / spock)
```

### Files & Functions to Add or Change
- **[NEW] `src/schemas.mjs`**:
  - `indexSchemas(program)`: single-pass AST scanner returning a `SchemaIndex`:
    - `zod`: detects imports from `'zod'`, `'zod/v3'`, `'zod/v4'`, `'zod/mini'`; indexes `z.enum([...])` (including same-file `as const` tuple refs), `z.union([z.literal(...), ...])`, `z.discriminatedUnion('tag', [z.object({ tag: z.literal(...) }), ...])`, and `z.union([z.object(...), ...])` with a shared literal tag.
    - `effect`: detects imports from `'effect'`, `'effect/*'`, `'@effect/schema*'`; indexes `Schema.Literal(...)`, `Data.TaggedEnum<{ ... }>` + `Data.taggedEnum<T>()` (both namespace `State.Idle()` and destructured `{ Idle, $is, $match }`), `Schema.Union(Schema.TaggedStruct(...), ...)` and `Schema.TaggedClass` / `Data.TaggedClass` members.
    - Cross-file `Data.taggedEnum` heuristic (zero extra I/O): if an imported identifier `NS` is called as `NS.$match(...)` or `NS.$is('Tag')` in the file, treat `NS.<PascalCase>(...)` calls in the same file as tagged constructors with `tag: '_tag'`.
  - `valueTagsOf(node, tag, schemas)`: extracts possible state names from a write RHS — string literal, `S.enum.x` / `S.Values.x`, `{ [tag]: 'x', ... }`, `{ ...prev, [tag]: 'x' }`, `Schema.parse({ [tag]: 'x' })`, `NS.X(...)` / destructured `X(...)`, `new X(...)`, `X.make(...)`, or conditional branches of any of these.
  - `matchArmsOf(callNode, schemas)`: recognizes `Match.value(expr).pipe(...)`, `pipe(Match.value(expr), ...)`, `Match.type<T>().pipe(...)`, `NS.$match(expr, { ... })`, and `pipe(expr, NS.$match({ ... }))`, returning `{ subject, arms: { tags: string[] | null, fn: Node }[] }` (`tags: null` for `Match.orElse` / `Match.orElseAbsurd`).
  - `refOpOf(callNode, refNames)`: recognizes direct and piped `Ref` / `SubscriptionRef` / `SynchronizedRef` calls:
    - reads: `get`
    - sets: `set`, `getAndSet`
    - updaters: `update`, `updateAndGet`, `getAndUpdate`, `updateSome`, `updateEffect`, `updateAndGetEffect`
    - modifiers: `modify`, `modifySome`, `modifyEffect` (extracts returned tuple's index `1` as next state).
- **[MODIFY] `src/machine.mjs`**:
  - Add `'tag'` to `BINDING_KEYS`; validate `tag` requires `field` (not `flags`) in `readTable()`; include `tag: string | null` in `Table` and `Canonical` (canonical hash covers it).
  - Relax state-name regex for `form === 'config'` to `CONFIG_STATE_RE = /^[A-Za-z][A-Za-z0-9_-]*$/` (keep `NAME_RE` for events, flights, and `form === 'file'`).
  - Extend `functionIn()` / `topLevelFunctions()` to unwrap Effect factory wrappers: `Effect.gen(fn)`, `Effect.scoped(Effect.gen(fn))`, `Effect.fn(...)(fn)`, `Layer.effect(_, Effect.gen(fn))`, `Layer.scoped(_, Effect.gen(fn))`.
  - Add `effectFields(node, schemas)` (parallel to `reactFields`) populating `owner.effect = { refs: Map<string, { decl, init, kind }> }` for `Ref.make`, `SubscriptionRef.make`, `SynchronizedRef.make`, `Ref.unsafeMake` (including `const ref = yield* Ref.make(...)` inside `Effect.gen`, class fields, and React `useRef(Ref.unsafeMake(...))` / `useMemo(() => Ref.unsafeMake(...), [])`).
  - Extend `reactFields()` to recognize Effect-in-React read/write hook pairs: `useSubscriptionRef(ref)` / `useEffectValue(ref)` paired with `Ref`/`SubscriptionRef` writes on the same `ref` inside the component, while existing `useAtom`/`useRx` pairs automatically gain Zod/Effect value support through `schemas`.
  - Extend `hasAsync()` to detect non-`Ref` `YieldExpression` inside `Effect.gen` and `Effect.flatMap`/`andThen`/`runPromise`.
- **[MODIFY] `src/implicit.mjs`**:
  - Build `schemas = indexSchemas(parsed.program)` once per file.
  - Extend phase detection in `ownerImplicit()` to handle:
    1. Plain string fields whose values come from Zod enums (`Status.enum.loading`) or `Schema.Literal`.
    2. Tagged-object fields (from `useState`, class field, module `let`, or `owner.effect.refs`) where writes supply a consistent literal discriminant property (`_tag`, `status`, `type`, `kind`, or the tag from a matching `SchemaIndex` entry) and code steers via `field.<tag> === '...'`, `switch (field.<tag>)`, `$is`, `$match`, or `Match.tag`/`Match.tags`.
    3. `Ref.get` local aliases (`const cur = yield* Ref.get(ref)`) treated as reads of `ref` until the next `yield*` or write.
    4. `historyOf()`: treat `Match`/`$match` arms and `$is` checks as `pinnedByTest`, and non-`Ref` `yield*` / `Effect.flatMap` between two state writes as `pinnedByTime` / `pinnedByAnswer`.
  - Attach `r._states` and `r._tag` on the `sm/implicit-machine` finding (detail `phase:<field>` for plain strings, `tagged:<field>:<tag>` for tagged unions).
- **[MODIFY] `src/writes.mjs`**:
  - Support `t.tag` and `owner.effect.refs` in `configFindings()`:
    - `varOf()` recognizes `field.<tag>` (and `cur.<tag>` where `cur` is a `Ref.get(field)` snapshot) when `t.tag` is set.
    - `truth()` handles `NS.$is('X')(field)` and `Status.enum.x` on the RHS of `===`/`!==`.
    - `block()` / `expression()` walks `Match.tag`/`Match.tags`/`$match` arms with `K` narrowed to each arm's tag(s), walks `Ref.update(ref, prev => ...)` / `Ref.modify(ref, prev => [_, next])` with `ctx.prev = { name: prevParam, v: ref }`, records `Ref.get` local aliases, and drops `K` (keeping `HOME`) across non-`Ref` `YieldExpression`s just like `AwaitExpression`.
    - `literals()` delegates to `valueTagsOf(rhs, t.tag, schemas)`.
    - `closed()` also returns `true` when the field's declared Zod/Effect schema in `SchemaIndex` matches the table's state set.
- **[MODIFY] `src/draft.mjs` & `src/sync.mjs`**:
  - `draftFile()` handles `shape === 'tagged'`: extracts `(field, tag)`, emits `binding: { ...binding, field, tag }`, uses `CONFIG_STATE_RE` instead of `NAME` for state values, and runs `phaseTable()` (which now gets exact edges and `lands-late` flights from `writes.mjs`).
  - `sync.mjs`: `likeness()` includes `tag` match (+1) and `answers()` matches `tagged:<field>:<tag>` findings to drafted sidecars.
- **[MODIFY] `src/tla.mjs`**:
  - `factsOf()`: reads `valueTagsOf(rhs, c.tag, schemas)` for sidecar writes, recognizes `Ref.set/update/modify` as sends on `c.field`, and treats non-`Ref` `YieldExpression`s in `Effect.gen` like `AwaitExpression` for `answers` and `unguarded` detection so `sm prove` works end-to-end on drafted Effect/Zod machines.

### Result Mapping (Extraction → `sm` Outputs)
- Undrafted Zod/Effect machine → `sm/implicit-machine` finding (same rule, key format, and fix guidance pointing at `sm draft <file>` or `.state/machines/<id>.json`).
- `sm draft` / `sm sync` → writes standard `.state/machines/<id>.json` with `binding.tag` (when tagged).
- `sm check` → runs `sm/write-state`, `sm/write-initial`, `sm/write-transition`, `sm/source-unknown`, `sm/target-unknown` against the sidecar, plus `sm/stale-answer` / `sm/promise-broken` via any selected prover (`everystate`, `tla-ts`, `spock`).
- `sm prove` → produces the exact same `kept`/`broken`/`error` verdicts, `story`, and `reproduce` scripts.

**Decisions:**
1. Add only `binding.tag` to sidecar `schema: 1`; do not create a separate schema version or separate file format for Zod/Effect.
2. Relax state-name shape in `form === 'config'` sidecars to `/^[A-Za-z][A-Za-z0-9_-]*$/` so PascalCase Effect tags and snake/kebab Zod literals work without mutating user code.
3. Stay single-file AST-only (`oxc-parser`, no `tsc`); use the zero-I/O `$is`/`$match` heuristic for imported `Data.taggedEnum` namespaces.
4. Keep `historyOf` mandatory on Zod/Effect holders to preserve `sm`'s precision bar; bare schemas and arbitrary data unions are never reported.

### Failure Modes
- **False positives on data unions / reducers:** A pure reducer `function reduce(s: State, a: Action)` has no mutable holder and is skipped; a React dropdown `useState<Role>('member')` has no state-dependent transition (`historyOf` rejects it).
- **Dynamic tag construction:** `setState({ ...prev, [key]: val })` or `Ref.set(ref, computeNext())` fails `historyOf`'s all-writes-known check (not falsely reported as a machine) and, on an existing bound sidecar, emits `sm/target-unknown` (advice) rather than a false error.
- **Unresolved cross-file schemas without `$is`/`$match`:** If a file imports `makeLoading()` from another file with no visible `{ _tag: ... }` or `$match`, `sm` conservatively misses it rather than guessing (false negative preferred over false positive).
- **Piped `Effect` chains with deeply nested lambdas:** `Effect.flatMap` / `Match.type` assigned to a separate variable before being passed to `Ref.update(ref, handler)` is followed one local const binding deep inside the same owner; arbitrary higher-order combinators are skipped cleanly.

### Verification & Testing
- **Fixture tests (`test/zod-effect.test.mjs`):**
  - Positive before/after fixtures (must report `sm/implicit-machine`, draft cleanly with exact transitions, pass `sm check`, and run through `sm prove`):
    - Zod `z.enum` with `Status.enum.*` writes in React `useState` and TS class.
    - Zod `z.union([z.literal(...)])` phase field.
    - Zod `z.discriminatedUnion('status', [...])` in React `useState` with `switch (state.status)` and async fetch.
    - Effect `Schema.Literal` in `Ref` inside `Effect.gen`.
    - Effect `Data.TaggedEnum` + `Data.taggedEnum()` with `SubscriptionRef`, `Match.value`/`Match.tag`, `Match.type`, `$is`, and `$match`.
    - Effect `Schema.Union(Schema.TaggedStruct(...))` with `SynchronizedRef.updateEffect`.
    - Effect `SubscriptionRef` consumed in React via `useState` + `useEffect` / `useSubscriptionRef` hook.
  - Negative fixtures (must emit 0 `sm/implicit-machine` findings):
    - Bare `z.enum`, `z.discriminatedUnion`, `Data.TaggedEnum`, `Schema.Union` declarations with no holder.
    - Zod enum in a tab/role/theme selector (`setRole(newRole)` or unguarded switching).
    - Pure `Match.tag` mapper/formatter on a function parameter.
    - `Effect.fail(new TaggedError(...))` error handling.
- **Real open-source precision & timing benchmark (hand-labelled, target >= 0.85 real precision, matching `bench/precision`):**
  - **Effect repos:** `Effect-TS/effect` (`packages/effect`, `packages/platform`, `packages/cluster`, `packages/rpc`), `tim-smart/effect-atom` (Effect + React hooks), `livestorejs/livestore` (Effect + React).
  - **Zod repos:** `calcom/cal.com` and `twentyhq/twenty` (already in `bench/precision`, so regressions are measured directly), plus `documenso/documenso` and `formbricks/formbricks` (Next.js + React + Zod).
  - Regression check: re-run existing 12-codebase benchmark and `npm test` to confirm zero precision drop and negligible parse-time impact.

### Deliberately Left Out
- Bug rules (`sm/stuck-wait`, `sm/late-answer`, `sm/stale-closure`) inside `Effect.gen` / `Ref` pipelines: separate follow-up after machine extraction precision is proven on real Effect repos (Effect's `Effect.ensuring` / `Fiber.interrupt` / `SynchronizedRef` have different error/concurrency semantics from JS `try/finally`).
- Cross-file schema import resolution via `facts.mjs` (beyond the zero-I/O `$is`/`$match` heuristic): add only if real-repo recall data shows a meaningful miss rate.
- Non-string discriminants (boolean/numeric `_tag` values) and nested discriminated unions (`state.inner._tag`).
- Zod schema runtime validation errors or Effect type-level service/layer dependency checking (out of `sm`'s scope).

---

## Build Order and Why

1. **Piece A (`src/prover/` seam + `tla-ts`) first.**
   - Establishes the `Prover` interface, breaks the circular `tla.mjs ↔ model.mjs` import, makes `checkModel` async, isolates model cache keys by `<prover>@<version>`, and wires `--prover` and `config.prover`.
   - Reuses `buildModel()` unchanged and has immediate ground truth in React Plumber's 61 live models (`docs/.tla-compare.json`), validating the entire pluggable-prover architecture with minimal surface area.

2. **Piece B (`spock` backend) second.**
   - Drops straight into `src/prover/` and the cache/CLI plumbing built in step 1 with zero changes to `bin.mjs`, `check.mjs`, or `tla.mjs`.
   - Verified immediately via 3-way parity (`everystate` vs `tla-ts` vs `spock`) across `test/tla.test.mjs`, `test/promises.test.mjs`, and React Plumber's 61 live models before touching AST extraction.

3. **Piece C (Zod and Effect machine extraction) third.**
   - Orthogonal to the prover backends, and benefits from having all three provers ready so drafted PascalCase/tagged sidecars (`Idle`/`Loading`/`Failed`) can be verified end-to-end on `everystate`, `tla-ts`, and `spock`.
   - Carries the highest empirical tuning cost (requires running and hand-labelling findings across real Zod and Effect repositories to hold `sm`'s precision bar), so isolating it last avoids blocking A and B.
