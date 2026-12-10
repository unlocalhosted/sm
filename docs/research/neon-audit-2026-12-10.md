SUCCESS 49522.157922 None
Scope note: shell commands (`git log`, `git diff`, tests) were denied in this session, so commit messages and commit-by-commit diffs were not read. Everything below was audited against the current working-tree files (including your uncommitted fixes), [CHANGELOG.md](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md), [README.md](file:///Users/vijaysingh/unlocalhosted/sm/README.md), [package.json](file:///Users/vijaysingh/unlocalhosted/sm/package.json), and [provers-and-schemas.md](file:///Users/vijaysingh/unlocalhosted/sm/docs/lld/provers-and-schemas.md).

---

## 1. Bugs (ranked by impact)

1. **`sm sync` and `sm init` never draft or rebind tagged machines.**
   - **Input:** Any file with a tagged union or Effect tagged-enum machine (`sm/implicit-machine` detail `tagged:<field>:<tag>`), followed by `sm sync` or `sm init`.
   - **What happens:** [answers()](file:///Users/vijaysingh/unlocalhosted/sm/src/sync.mjs#L166-L176) only matches `shape === 'phase'`, `'flags'`, or `'latch'`. It returns `false` for `'tagged'`. `fresh` stays empty, so `sm sync` writes nothing, `sm init` drafts no table and baselines the finding, `sm check --hook` fails to sync new tagged machines, and moving a tagged machine removes or orphans its sidecar.
   - **What should happen:** Match `shape === 'tagged'` against `b.field` and `b.tag` (and include `tag` in [sameBinding()](file:///Users/vijaysingh/unlocalhosted/sm/src/sync.mjs#L179-L183)).
   - **Checked:** Verified end to end ([implicit.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L317), [draft.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/draft.mjs#L427-L440), [sync.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/sync.mjs#L104), [bin.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/bin.mjs#L464)).

2. **Effect `Ref` machines in classes and parameterized `Effect.gen` functions are skipped or lose guards.**
   - **Input A:** A class holding `state = Ref.unsafeMake(State.Idle())` with `open() { return Effect.gen(this, function* () { const now = yield* Ref.get(this.state); if (now._tag === 'Idle') yield* Ref.set(this.state, State.Opening()); }); }`.
   - **What happens A:** [rebinds()](file:///Users/vijaysingh/unlocalhosted/sm/src/lint.mjs#L86-L92) returns `true` for any `FunctionExpression` whose parent is not a `MethodDefinition`, so [implicit.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L169) and [writes.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L75) skip the `Effect.gen` body completely. A class property `open = Effect.gen(...)` is also stored in `fields` instead of `methods` ([machine.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/machine.mjs#L938-L940)).
   - **Input B:** A class with `cancel() { return Ref.update(this.state, s => s._tag === 'Open' ? State.Closed() : s); }` or a `Ref.get` snapshot `now`.
   - **What happens B:** [varOf()](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L138-L149) returns early on line 141 when `ctx.isClass` is true, never checking `ctx.prev` or `ctx.snaps`. Every guard on `s` or `now` yields empty knowledge.
   - **Input C:** A module function `export function open(id) { return Effect.gen(function* () { yield* req(); yield* Ref.set(state, State.Done()); }); }` or `export const open = (id) => Effect.gen(...)`.
   - **What happens C:** [tla.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/tla.mjs#L112-L114) and [tla.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/tla.mjs#L164-L165) skip inner `FunctionExpression`s (`n.type !== 'ArrowFunctionExpression'`), so `factsOf()` sees zero sends, waits, answers, or senders in `sm prove`.
   - **What should happen:** Allow `effectBody()` generators through `rebinds()` and `tla.mjs`, check `ctx.prev`/`ctx.snaps` before `ctx.isClass` in `varOf()`, and unwrap class `PropertyDefinition` Effect calls like [namedFunctions()](file:///Users/vijaysingh/unlocalhosted/sm/src/machine.mjs#L727-L731).
   - **Checked:** Verified end to end.

3. **`switch` statements in function bodies ignore `binding.tag` and Zod enum cases.**
   - **Input:** `switch (state.status) { case 'idle': setState({ status: 'loading' }); break; }` or `switch (stage) { case Stage.enum.draft: setStage(Stage.enum.review); break; }`.
   - **What happens:** [SwitchStatement in writes.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L657-L674) calls `varOf(ctx, s.discriminant)` instead of `readOf()` (returning `null` for `state.status` / `now._tag`) and `isStringLiteral(unwrap(c.test))` instead of `plainValues(c.test, ctx.S)` (setting `known = false` and wiping `kc` on `Stage.enum.draft`). Only React render guards ([caseKnowledge()](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L552-L567)) were updated. `sm check` emits false `sm/source-unknown` advice and misses illegal transitions; `sm draft` widens every case edge from every state.
   - **What should happen:** Use `readOf(ctx, s.discriminant)` and `plainValues(c.test, ctx.S)` in `statement`'s `SwitchStatement` branch.
   - **Checked:** Verified end to end.

4. **`sm draft` produces invalid sidecar event names for hyphenated or underscored state names.**
   - **Input:** A state machine with states `'unverified-email'` and `'verified-email'` (or `'in_progress'` and `'not_started'`) where one function writes both states.
   - **What happens:** [nameEdges()](file:///Users/vijaysingh/unlocalhosted/sm/src/draft.mjs#L121-L125) forms `e.event + cap(e.to)`, producing `'submitUnverified-email'` or `'submitIn_progress'`. [readTable()](file:///Users/vijaysingh/unlocalhosted/sm/src/machine.mjs#L390) still validates events with [NAME_RE](file:///Users/vijaysingh/unlocalhosted/sm/src/machine.mjs#L13) (`/^[a-z][a-zA-Z0-9]*$/`), so the drafted table fails `sm check` with `sm/machine-name-shape` and `readSidecar()` inside [draftFile()](file:///Users/vijaysingh/unlocalhosted/sm/src/draft.mjs#L467) silently skips graph checks.
   - **What should happen:** Camel-case `e.suffix ?? e.to` (stripping `-` and `_`) before appending it to `e.event`.
   - **Checked:** Verified end to end.

5. **Synchronous machines steered by `$match`, `Match.tag`, or ts-pattern `.with(…)` fail `historyOf()` and are missed by `sm check`.**
   - **Input:** A 3-state machine with no `await`/`yield*` wait whose transitions live in `Ref.update(state, s => State.$match(s, ...))`, `Match.value(now).pipe(Match.tag('Idle', () => Ref.set(state, Open())), ...)`, or `match(step).with({ status: 'pick' }, () => setStep({ status: 'review' }))`.
   - **What happens:** [guardedBy()](file:///Users/vijaysingh/unlocalhosted/sm/src/pins.mjs#L119-L146) only checks `if`, `?:`, `&&`/`||`, `switch`, and early return/throw; [pinnedByTest()](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L481-L502) only adds expression-body `ConditionalExpression` inside an updater. Every write returns `pinnedByTest = false`, `timed = false`, and `historyOf()` drops the machine.
   - **What should happen:** Recognize `matchArm()` in `guardedBy()` and `matchWrite()` in `pinnedByTest()`.
   - **Checked:** Verified end to end.

6. **`sm conform` silently ignores `--prover` / `config.prover` and reports the wrong prover in JSON.**
   - **Input:** `sm conform runs.jsonl --prover spock` (or `"prover": "tla-ts"` in `.state/config.json`, or even `--prover invalid`).
   - **What happens:** [bin.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/bin.mjs#L786-L799) calls [conform()](file:///Users/vijaysingh/unlocalhosted/sm/src/conform.mjs#L145), which always spawns `everystate`, and then prints `"prover": "spock"` (or `"tla-ts"` / `"invalid"`) in stdout JSON without checking whether the prover is installed or supported.
   - **What should happen:** Throw `UsageError` (exit 2) when `sm conform` is asked for a prover other than `everystate` (as specified in [provers-and-schemas.md](file:///Users/vijaysingh/unlocalhosted/sm/docs/lld/provers-and-schemas.md#L131)).
   - **Checked:** Verified end to end.

7. **Spock `constraints` vs TLC `CONSTRAINT` can diverge on `then`-linked systems.**
   - **Input:** A system with two tokened machines A and B linked by `A.go -> B.go`, where `B.go` bumps `run_B` past `BOUND + 2` while `run_A <= BOUND + 1`.
   - **What happens:** [spock-model.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/prover/spock-model.mjs#L83) only `require`s `r0 <= BOUND + 1`, not `r1..rk <= BOUND + 2`. Line 173 relies on `constraints = [State::bounded]`, which (as the comment on [line 49](file:///Users/vijaysingh/unlocalhosted/sm/src/prover/spock-model.mjs#L49) notes) checks invariants on and counts a state past the bound before pruning its successors. TLA+ `CONSTRAINT Bounded` ([model.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/model.mjs#L178)) discards out-of-bounds states before checking invariants or counting them.
   - **What should happen:** Emit `require r${k} <= BOUND + 2;` for every linked machine in `move()` (or `r0 <= BOUND + 2` and all `r_k <= BOUND + 2`) so out-of-bound transitions are never generated.
   - **Checked:** Code paths verified end to end; Spock's check-before-prune `constraints` semantics come from [spock-model.mjs:49](file:///Users/vijaysingh/unlocalhosted/sm/src/prover/spock-model.mjs#L49) and [provers-and-schemas.md:192](file:///Users/vijaysingh/unlocalhosted/sm/docs/lld/provers-and-schemas.md#L192) (not executed in this session).

8. **`isWait()` misclassifies `Match.exhaustive`, `Match.tags`, `Ref.make`, and piped `Ref` calls as waits.**
   - **Input:** `yield* Match.value(now).pipe(Match.tag('Idle', () => Ref.set(state, Open())), Match.exhaustive)` or `yield* Ref.make(Idle())` or `yield* pipe(state, Ref.set(Open()))`.
   - **What happens:** In [isWait()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L264-L278), `Match.exhaustive` is a `MemberExpression` (not a `CallExpression`), `Match.tags({...})` takes an object (not a function), and `refCall()` does not match `make` or piped calls. `isWait()` returns `true`, causing `writes.mjs` to wipe `K` and set `stale = true`, `tla.mjs` to mark following writes as late answers, `machine.mjs` to flag `hasAsync = true`, and `draft.mjs` to invent flights on synchronous steps.
   - **What should happen:** Allow `Match.exhaustive` and `Match.tags` (checking each arm value) in `isWait()`, and return `false` for `refMade()` and piped `Ref` reads/writes.
   - **Checked:** Verified end to end.

9. **`waiterOf()` returns `null` for writes inside `Match.tag` or ts-pattern `.with(…)` arms after a wait.**
   - **Input:** `const res = yield* fetchItem(); yield* Match.value(res).pipe(Match.tag('Ok', () => Ref.set(state, Done())));` (or `await fetchItem(); match(res).with({ status: 'ok' }, () => setState({ status: 'done' }))`).
   - **What happens:** Neither `tag` nor `with` is in [NOW](file:///Users/vijaysingh/unlocalhosted/sm/src/pins.mjs#L26), so [waiterOf()](file:///Users/vijaysingh/unlocalhosted/sm/src/pins.mjs#L192-L206) stops at the arm arrow function, sees `handedOn === true`, and returns `null`. `draft.mjs` ([line 212](file:///Users/vijaysingh/unlocalhosted/sm/src/draft.mjs#L212)) drafts the write as a timer (no `flight`), and `tla.mjs` ([line 215](file:///Users/vijaysingh/unlocalhosted/sm/src/tla.mjs#L215)) skips checking it as an unguarded stale answer.
   - **What should happen:** Climb past `matchArm()` callbacks in `waiterOf()` just like `runsNow()`.
   - **Checked:** Verified end to end.

10. **`Ref.modify` drops its updater parameter `prev` and fails on conditional tuple returns.**
    - **Input A:** `Ref.modify(state, s => [true, s._tag === 'Idle' ? Loading() : s])`.
    - **Input B:** `Ref.modify(state, s => s._tag === 'Idle' ? [true, Loading()] : [false, s])`.
    - **What happens:** [refCall()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L139-L143) returns `body.elements[1]` directly instead of keeping the updater parameter, so [refWrite()](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L162-L172), [implicit.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L195-L197), and [historyOf()](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L484-L491) see `prev = null` on Input A (losing `s` as guard and self-return → `sm/target-unknown`). Input B has a `ConditionalExpression` body (not `ArrayExpression`), so `refCall()` returns `value: null`, which also forces `unreadable = true` in [tla.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/tla.mjs#L96) and disables unguarded-answer proving for the whole machine.
    - **What should happen:** Have `refCall()` return the updater parameter name alongside the extracted state expression, and recurse through `ConditionalExpression` branches to extract tuple index `1`.
    - **Checked:** Verified end to end.

11. **Owner-wide `aliases` / `snaps` maps collide across sibling functions.**
    - **Input A (two refs):** `fn1` has `const s = yield* Ref.get(refA); if (s._tag === 'Idle') yield* Ref.set(refA, Open());` and `fn2` has `const s = yield* Ref.get(refB);`.
    - **What happens A:** [implicit.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L147) stores a single flat `aliases` map per owner. `fn2` overwrites `aliases.get('s')` to `'refB'` before `historyOf()` runs on line 277, so `guardedBy()` thinks `fn1`'s guard tests `refB`, and `refA` fails `historyOf()`.
    - **Input B (unrelated local):** `fn1` has `const cur = yield* Ref.get(state);` and `fn2` has `const cur = getPacket(); if (cur._tag === 'Idle') yield* Ref.set(state, Done());`.
    - **What happens B:** [writes.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L65-L72) records `ctx.snaps.set('cur', 'state')` owner-wide. Local `cur` is not in `ownerNames(owner)` ([lint.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/lint.mjs#L130-L132)), so `!ctx.shadowed.has(n)` is always true. `fn2`'s guard on `getPacket()` is falsely treated as a guard on `state`.
    - **What should happen:** Scope `snaps`/`aliases` per enclosing function (or block) rather than per owner.
    - **Checked:** Verified end to end.

12. **`taggedValues()` stops at the first matching key in `TAGS`, hiding the actual discriminant on multi-tag objects.**
    - **Input:** `{ type: 'upload', status: 'loading' }` or `{ kind: 'http', _tag: 'Pending' }` when the machine steers on `status` or `_tag`.
    - **What happens:** [taggedValues()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L100-L108) returns on the first property matching `TAGS` (`[['type', 'upload']]` / `[['kind', 'http']]`). Callers filter by `k === tag` and get `[]`.
    - **What should happen:** Collect and return all `[k, val[0]]` pairs from the object literal.
    - **Checked:** Verified end to end.

13. **`--no-cache` is ignored by `sm prove` and `sm check`'s model cache.**
    - **Input:** `sm prove --no-cache` or `sm check --no-cache`.
    - **What happens:** [bin.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/bin.mjs#L726) and [check.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/check.mjs#L95) never pass `env.cache.on` to `prove()`, and [cached()](file:///Users/vijaysingh/unlocalhosted/sm/src/model.mjs#L323-L330) unconditionally reads from and writes to `.state/cache/models/`.
    - **What should happen:** Thread `useCache: env.cache.on` into `prove()` and `checkModel()` and bypass reading/writing when false.
    - **Checked:** Verified end to end.

14. **`sm check` blames `everystate` and gives wrong fix text when Spock or `tla-ts` reports an error.**
    - **Input:** A machine with a valid `tla` promise run through `sm check --prover spock`.
    - **What happens:** [check.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/check.mjs#L103-L104) hardcodes ``everystate could not check `${ch.name}`...`` and `Fix: Fix the TLA+ expression (spec 16.4 lists the names it can use).` even though Spock ran and the TLA+ expression is valid.
    - **What should happen:** Use the active prover's name in the message and tailor the fix when Spock rejects a `tla` promise (suggest `--prover everystate` or `--prover tla-ts`).
    - **Checked:** Verified end to end.

15. **Multi-target `$match` writes break `closed()`, `meanwhile()`, and `thrownFrom()` in `writes.mjs`.**
    - **Input:** `Ref.update(state, s => State.$match(s, { Idle: () => State.Loading(), Loading: () => State.Done(), Done: x => x }))` plus a negated guard `if (!$is('Idle')(state)) return;`.
    - **What happens:** [literals()](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L374-L384) calls `oneValue()`, which requires `xs.length === 1`, and has no `matchWrite` case. It returns `null`, so `closed(ctx)` returns `false` (disabling all negated-guard narrowing), `meanwhile()` returns `null` (dropping `HOME` after waits), and `thrownFrom()` drops `HOME` in `catch`.
    - **What should happen:** Handle `matchWrite()` in `literals()`, recursing over non-keeping arms.
    - **Checked:** Verified end to end.

16. **Destructured renamed `Data.taggedEnum` constructors record the local alias as the tag name.**
    - **Input:** `const { Loading: mkLoading, Idle: mkIdle, $is } = Data.taggedEnum<State>()`.
    - **What happens:** [indexSchemas()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L56-L61) adds `local` (`mkLoading`) to `s.ctors`, and [taggedValues()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L118) emits `['_tag', 'mkLoading']` instead of `['_tag', 'Loading']`.
    - **What should happen:** Map `local -> k` in `s.ctors`.
    - **Checked:** Verified end to end.

17. **`writes.mjs` mishandles curried 1-arm `$match`, inline `yield* Ref.get` in `Match`/`$match`, and `keepsTag` spread order.**
    - **Input A:** `if ($match({ Idle: () => ready })(state))`. [truth()](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L286-L298) mistakes any 1-tag curried `tagTest` call for `$is`, falsely assuming `state` is not `Idle` in the `else` branch.
    - **Input B:** `yield* Ref.set(state, State.$match(yield* Ref.get(state), ...))` or `Match.value(yield* Ref.get(state)).pipe(Match.tag('Idle', ...))`. [targets()](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L870) and [expression()](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L720) call `varOf()` directly instead of unwrapping `YieldExpression` / `Ref.get`, so arm narrowing fails.
    - **Input C:** `{ data: x, ...s }`. [keepsTag()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L186-L190) only checks `u.properties[0]?.type === 'SpreadElement'`, missing trailing spreads.
    - **Checked:** Verified end to end.

18. **Zod `z.enum` edge gaps in `implicit.mjs` and `draft.mjs`, plus `Effect.fn` / `Effect.gen(this, …)` event naming.**
    - **Input A:** `useState(Stage.enum.draft)` in a 2-state timed machine where `'draft'` is never written again, or `byCompare` with `Stage.enum.draft` as init. [implicit.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L284) and [line 290](file:///Users/vijaysingh/unlocalhosted/sm/src/implicit.mjs#L290) check `isStringLiteral(f.init)` instead of `stringsOf(f.init)`, missing the machine.
    - **Input B:** `useState<Stage | null>(null)` with `setStage(Stage.enum.draft)` drafted by `sm draft`. [draft.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/draft.mjs#L417-L420) falls back to `valuesOf()`, which only reads `isStringLiteral`, skipping the machine as `"Its values are numbers"`.
    - **Input C:** `const connect = Effect.fn('connect')(function* () { ... })` or `const connect = Effect.gen(this, function* () { ... })`. [eventParts()](file:///Users/vijaysingh/unlocalhosted/sm/src/draft.mjs#L76-L84) requires `arguments[0] === p` and does not unwrap a curried `CallExpression` callee, so drafted events fall back to `render`.
    - **Checked:** Verified end to end.

19. **Prover loading & Spock edge bugs (`src/prover/*.mjs`).**
    - **Input A (multi-call process / tests):** Call `loadProver('spock', root)` when `SM_SPOCK` is broken, fix `SM_SPOCK`, call again. [loadProver()](file:///Users/vijaysingh/unlocalhosted/sm/src/prover/index.mjs#L23-L27) caches rejected Promises forever and omits `process.env.SM_SPOCK` from its cache key.
    - **Input B:** A machine or system declares a promise named `noLateMove` (allowed by [promises.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/promises.mjs#L55)). [spock-model.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/prover/spock-model.mjs#L147) emits duplicate `model check_noLateMove`, breaking the entire `.spock` file so sibling checks all error.
    - **Input C:** `spock check` prints a non-JSON error to stdout or fails with `r.error` (empty stderr). [runSpock()](file:///Users/vijaysingh/unlocalhosted/sm/src/prover/spock.mjs#L39-L47) discards non-JSON stdout and `r.error`, reporting only `'Spock gave no answer'`.
    - **Input D:** `SynchronizedRef.*Effect` methods (`updateEffect`, `modifyEffect`, etc.) are missing from [schemas.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L16-L19), even though `SynchronizedRef` is in `REF`.
    - **Input E:** [reach.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/reach.mjs#L216-L225) and [trace.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/trace.mjs#L110-L130) were not updated for `binding.tag`, Zod enums, or `Ref`, so `sm reach` marks tagged/Zod states unreachable and `instrument()` records whole objects instead of tags.
    - **Checked:** Verified end to end.

---

## 2. Ethos breaks (ranked by impact)

1. **Silent fallback + dishonest prover field in `sm conform` ([bin.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/bin.mjs#L795-L798), [conform.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/conform.mjs#L145)).**
   - Passing `--prover spock` / `--prover tla-ts` (or setting it in `.state/config.json`) silently runs `everystate` even when the named prover is missing or invalid, and outputs the unrun prover's name in JSON.
   - **Checked:** Verified end to end.

2. **Silent fallback in `sm baseline write --prover <name>` ([bin.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/bin.mjs#L296)).**
   - `baseline()` drops `flags.prover` when calling `check()`, silently falling back to `env.config.prover` (default `everystate`).
   - **Checked:** Verified end to end.

3. **Unvalidated `--prover` in `sm check` when no checked file has flights or promises ([check.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/check.mjs#L94-L95)).**
   - `sm check --prover nonexistent` or `sm check --prover spock` (without Spock installed) exits 0 silently whenever `ids.length === 0`, instead of failing on the bad/missing prover.
   - **Checked:** Verified end to end.

4. **Read-only / `.state/`-only / optional-checker pillars hold.**
   - No new code edits user source files or writes outside `.state/`. `spock.mjs` passes `--no-cache` to Spock. `tla` and `spock-cli` are optional peer dependencies in [package.json](file:///Users/vijaysingh/unlocalhosted/sm/package.json#L41-L56) and are dynamically imported only when selected.
   - **Checked:** Verified end to end (Spock's own filesystem behavior under `--no-cache` was not executed in this session).

---

## 3. Unbacked claims in `CHANGELOG.md` and `README.md` (ranked by impact)

*(Commit messages could not be read without `git log`.)*

1. **[CHANGELOG.md:12](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md#L12) & [README.md:29](file:///Users/vijaysingh/unlocalhosted/sm/README.md#L29):**
   > *"or in an Effect `Ref` or `SubscriptionRef` held by a module or a class"* / *"a value kept in an Effect `Ref` that a module or a class holds"*
   - **Why unbacked:** In a class, `Effect.gen(this, function* () { … })` and `Effect.gen(function* () { … })` are skipped completely by `rebinds()` in `implicit.mjs` and `writes.mjs` and by `tla.mjs`; and even non-generator `Ref.update` / `Ref.get` guards fail in `writes.mjs` because `varOf()` returns early for `ctx.isClass`.
   - **Checked:** Verified end to end.

2. **[CHANGELOG.md:12-13](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md#L12-L13):**
   > *"It reads tag tests in `if`, `switch`, `$is`, `$match`, Effect's `Match.tag` and ts-pattern's `match(…).with(…)`"*
   - **Why unbacked:** Function-body `switch` tag tests are NOT read in `writes.mjs` ([line 659](file:///Users/vijaysingh/unlocalhosted/sm/src/writes.mjs#L659) uses `varOf`, not `readOf`), so `sm check` and `sm draft` miss them. And `$match`, `Match.tag`, and ts-pattern `.with(…)` are NOT recognized by `guardedBy()` ([pins.mjs](file:///Users/vijaysingh/unlocalhosted/sm/src/pins.mjs#L119-L146)), so synchronous machines steered by them fail `historyOf()` in `sm check`.
   - **Checked:** Verified end to end.

3. **[CHANGELOG.md:11-12](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md#L11-L12):**
   > *"as a `z.enum` or `z.union` of literals (`Stage.enum.review`), as an Effect `Schema.Literal`"*
   - **Why unbacked:** [indexSchemas()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L48-L52) puts `z.union` and `Schema.Literal` into `s.enums`, which is only ever read by [enumMember()](file:///Users/vijaysingh/unlocalhosted/sm/src/schemas.mjs#L83-L90) for `.enum.x` / `.Values.x` / `.Enum.x`. Neither Zod's `z.union([z.literal(...)])` nor Effect's `Schema.Literal(...)` has `.enum`/`.Values`/`.Enum` properties in those libraries, so those two branches do nothing on real code (plain string writes already worked before).
   - **Checked:** Verified end to end in `src/schemas.mjs` (and callers across `src/`); Zod `z.union` and Effect `Schema.Literal` API shapes are from library knowledge, not executed here.

4. **[README.md:27](file:///Users/vijaysingh/unlocalhosted/sm/README.md#L27):**
   > *"All three give the same verdicts on the same tables."*
   - **Why unbacked:** Raw `tla` promises always return `status: 'error'` under Spock ([spock-model.mjs:151](file:///Users/vijaysingh/unlocalhosted/sm/src/prover/spock-model.mjs#L151)), unlike `everystate` and `tla-ts` (CHANGELOG notes this, README omits it). Also, linked systems can diverge at the `BOUND + 2` boundary (Bug 7).
   - **Checked:** Verified end to end for `tla` promises and code structure; React Plumber's 61-check parity claim in [CHANGELOG.md:8](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md#L8) could not be re-run without command execution.

5. **[CHANGELOG.md:7-8](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md#L7-L8):**
   > *"If the one you name is missing, sm says so and stops; it never falls back to another."*
   - **Why unbacked:** False for `sm conform` (silently runs `everystate`), `sm baseline write --prover <x>` (silently drops the flag), and `sm check --prover <missing>` when no file in scope has flights or promises (exits 0).
   - **Checked:** Verified end to end.

6. **[CHANGELOG.md:14-15](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md#L14-L15):**
   > *"treats a `yield*` inside `Effect.gen` as a wait unless it only reads or writes a ref"*
   - **Why unbacked:** `yield* Match.value(s).pipe(Match.tag(..., () => Ref.set(...)), Match.exhaustive)` and `yield* Ref.make(...)` are falsely treated as waits (Bug 8), while `Effect.gen` inside a class method or parameterized function is skipped completely by `tla.mjs` (Bug 2).
   - **Checked:** Verified end to end.

7. **[CHANGELOG.md:17](file:///Users/vijaysingh/unlocalhosted/sm/CHANGELOG.md#L17):**
   > *"State names in sidecars can be spelled as the code spells them (`Opening`, `unverified-email`)."*
   - **Why partially unbacked:** Hand-written sidecars accept `unverified-email`, but `sm draft` turns `unverified-email` into invalid event names (`<fn>Unverified-email`) whenever one function writes two states (Bug 4).
   - **Checked:** Verified end to end.

8. **[README.md:38](file:///Users/vijaysingh/unlocalhosted/sm/README.md#L38) & [README.md:67](file:///Users/vijaysingh/unlocalhosted/sm/README.md#L67) combined with [README.md:29](file:///Users/vijaysingh/unlocalhosted/sm/README.md#L29):**
   > *"`init` finds your source folders and writes a table for each machine it detects under `.state/machines/`."* / *"`sm sync` bring the tables in `.state/machines/` up to date with the code"*
   - **Why unbacked for new tagged machines:** Neither `init` nor `sync` writes tables for any tagged machine because `sync.mjs`'s `answers()` rejects `shape === 'tagged'` (Bug 1).
   - **Checked:** Verified end to end.

